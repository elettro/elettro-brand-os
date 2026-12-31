import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand, CreateSecretCommand, ListSecretsCommand,
  parameterName, groupOf, modeOf, CONFIG_PARAMETER
} from "../services/shared/secret-store.mjs";
import { handle } from "../services/secret-store-lambda/index.mjs";
import { databaseSecretString, forgetDatabaseSecret } from "../services/dev-api-lambda/db-secret.mjs";
import { COPIES } from "../scripts/sync-secret-store.mjs";

const P = "elettro-brand-os-dev/";
const named = (name) => Object.assign(new Error(name), { name });

function world(config, { sm = {}, ps = {}, now } = {}) {
  const manager = new Map(Object.entries(sm)), params = new Map(Object.entries(ps));
  if (config) params.set(CONFIG_PARAMETER, JSON.stringify(config));
  const w = { manager, params, smCalls: [], fail: {} };
  const fakeManager = { async send(c) {
    w.smCalls.push(c.constructor.name);
    const name = c.input.SecretId || c.input.Name;
    if (c instanceof ListSecretsCommand) return { SecretList: [...manager.keys()].map((Name) => ({ Name })) };
    if (w.fail.sm) throw named(w.fail.sm);
    if (c instanceof CreateSecretCommand) { manager.set(name, c.input.SecretString); return {}; }
    if (!manager.has(name)) throw named("ResourceNotFoundException");
    if (c instanceof PutSecretValueCommand) { manager.set(name, c.input.SecretString); return {}; }
    return { SecretString: manager.get(name) };
  } };
  w.store = {
    async get(p) { if (w.fail.ps || (w.fail.config && p === CONFIG_PARAMETER)) throw named("Throttled"); return params.get(p) ?? null; },
    async put(p, v) { if (w.fail.ps) throw named("Throttled"); params.set(p, v); },
    async list(path) { return [...params.keys()].filter((k) => k.startsWith(path)); }
  };
  w.client = new SecretsManagerClient({}, { manager: fakeManager, store: w.store, now });
  w.get = async (n) => (await w.client.send(new GetSecretValueCommand({ SecretId: P + n }))).SecretString;
  w.put = (n, v) => w.client.send(new PutSecretValueCommand({ SecretId: P + n, SecretString: v }));
  w.list = async (g) => (await w.client.send(new ListSecretsCommand({ Filters: [{ Key: "name", Values: [`${P}${g}/`] }] }))).SecretList.map((s) => s.Name.slice(P.length));
  return w;
}

test("names: Mastodon's @ is replaced, networks group their app key and logins", () => {
  assert.equal(parameterName(`${P}mastodon/12@mastodon.social`), "/elettro-brand-os-dev/mastodon/12_at_mastodon.social");
  for (const [name, group] of [["x-oauth", "x"], ["linkedin-pages-oauth", "linkedin"], ["linkedin/org-1", "linkedin"], ["google-oauth", "google"],
    ["pinterest-oauth-sandbox", "pinterest"], ["dropbox", "dropbox"], ["rds", "rds"]]) assert.equal(groupOf(P + name), group);
  assert.throws(() => modeOf({ x: "both " }, `${P}x/1`), /Unknown secret store mode/);
});

test("without a switch everything stays in Secrets Manager", async () => {
  const w = world(null, { sm: { [`${P}x/1`]: "old" } });
  assert.equal(await w.get("x/1"), "old");
  await w.put("x/1", "new");
  assert.equal(w.manager.get(`${P}x/1`), "new");
  assert.equal(w.params.size, 0);
  assert.deepEqual(await w.list("x"), ["x/1"]);
});

test("both: reads Parameter Store, writes both, and a failed backup copy does not fail the refresh", async () => {
  const w = world({ x: "both" }, { sm: { [`${P}x/1`]: "a" }, ps: { "/elettro-brand-os-dev/x/1": "b" } });
  assert.equal(await w.get("x/1"), "b");
  await w.put("x/1", "c");
  assert.deepEqual([w.manager.get(`${P}x/1`), w.params.get("/elettro-brand-os-dev/x/1")], ["c", "c"]);
  w.fail.sm = "InvalidRequestException";
  await w.put("x/1", "d");
  assert.equal(w.params.get("/elettro-brand-os-dev/x/1"), "d");
});

test("both: a new login is created in both places; if Parameter Store refuses, the new token is still kept and the error shows", async () => {
  const w = world({ x: "both" });
  await w.put("x/9", "v");
  assert.equal(w.manager.get(`${P}x/9`), "v");
  w.fail.ps = true;
  await assert.rejects(w.put("x/9", "w"), /Throttled/);
  assert.equal(w.manager.get(`${P}x/9`), "w");
});

test("a login never falls back to an old copy, an app key does", async () => {
  const w = world({ x: "both" }, { sm: { [`${P}x/1`]: "stale", [`${P}x-oauth`]: "app" } });
  await assert.rejects(w.get("x/1"), { name: "ResourceNotFoundException" });
  assert.equal(await w.get("x-oauth"), "app");
  const only = world({ x: "ps" }, { sm: { [`${P}x-oauth`]: "app" } });
  await assert.rejects(only.get("x-oauth"), { name: "ResourceNotFoundException" });
});

test("an unreadable switch stops logins, but not the database password", async () => {
  const w = world({ x: "both" }, { sm: { [`${P}x/1`]: "stale", [`${P}rds`]: "pw" } });
  w.fail.config = true;
  await assert.rejects(w.get("x/1"), /Throttled/);
  await assert.rejects(w.put("x/1", "n"), /Throttled/);
  assert.equal(w.manager.get(`${P}x/1`), "stale");
  assert.equal(await w.get("rds"), "pw");
});

test("the switch is re-read after a minute, and the last answer is kept when that fails", async () => {
  let t = 0;
  const w = world({ x: "sm" }, { sm: { [`${P}x/1`]: "a" }, ps: { "/elettro-brand-os-dev/x/1": "b" }, now: () => t });
  assert.equal(await w.get("x/1"), "a");
  w.params.set(CONFIG_PARAMETER, '{"x":"both"}');
  t = 59_000; assert.equal(await w.get("x/1"), "a");
  t = 61_000; assert.equal(await w.get("x/1"), "b");
  w.fail.config = true;
  t = 200_000; assert.equal(await w.get("x/1"), "b");
});

test("one login can move alone: lists take it from Parameter Store and the rest from Secrets Manager", async () => {
  const one = "mastodon/1@mastodon.social", two = "mastodon/2@mastodon.social";
  const w = world({ [one]: "both" }, { sm: { [P + one]: "1", [P + two]: "2" }, ps: { [parameterName(P + one)]: "1ps", [parameterName(P + two)]: "2ps" } });
  assert.deepEqual(await w.list("mastodon"), [one, two]);
  assert.deepEqual([await w.get(one), await w.get(two)], ["1ps", "2"]);
  w.params.delete(parameterName(P + one));
  assert.deepEqual(await w.list("mastodon"), [two]);
});

test("other projects' secrets pass straight through", async () => {
  const w = world({ x: "ps" }, { sm: { "other/thing": "z" } });
  assert.equal((await w.client.send(new GetSecretValueCommand({ SecretId: "other/thing" }))).SecretString, "z");
});

test("the helper Lambda only touches Elettro OS names, and can write logins only", async () => {
  const w = world({}, { ps: { "/elettro-brand-os-dev/dropbox": "d" } });
  assert.deepEqual(await handle({ action: "get", parameter: "/elettro-brand-os-dev/dropbox" }, w.store), { ok: true, value: "d" });
  assert.equal((await handle({ action: "get", parameter: "/amplify/secret" }, w.store)).ok, false);
  for (const parameter of ["/elettro-brand-os-dev/rds", CONFIG_PARAMETER, "/amplify/x/y", "/elettro-brand-os-dev/../x"])
    assert.equal((await handle({ action: "put", parameter, value: "v" }, w.store)).ok, false);
  assert.equal((await handle({ action: "put", parameter: "/elettro-brand-os-dev/x/1", value: "v" }, w.store)).ok, true);
  assert.equal((await handle({ requestContext: {}, action: "get", parameter: "/elettro-brand-os-dev/dropbox" }, w.store)).ok, false);
});

test("the database password is remembered for ten minutes and forgotten when Postgres refuses it", async () => {
  let reads = 0, t = 0;
  const deps = { client: { send: async () => ({ SecretString: `pw${++reads}` }) }, now: () => t };
  assert.equal(await databaseSecretString("s", deps), "pw1");
  assert.equal(await databaseSecretString("s", deps), "pw1");
  forgetDatabaseSecret({ code: "ECONNREFUSED" });
  assert.equal(await databaseSecretString("s", deps), "pw1");
  forgetDatabaseSecret({ code: "28P01" });
  assert.equal(await databaseSecretString("s", deps), "pw2");
  t = 11 * 60_000;
  assert.equal(await databaseSecretString("s", deps), "pw3");
});

test("every shipped copy matches services/shared, and nobody bypasses it", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const source = read("services/shared/secret-store.mjs");
  for (const copy of COPIES) assert.equal(read(copy), source, `${copy} differs: run node scripts/sync-secret-store.mjs`);
  for (const dir of readdirSync(new URL("../services/", import.meta.url)).filter((d) => d.endsWith("-lambda"))) {
    for (const file of readdirSync(new URL(`../services/${dir}/`, import.meta.url)).filter((f) => f.endsWith(".mjs") && f !== "secret-store.mjs"))
      assert.ok(!read(`services/${dir}/${file}`).includes("@aws-sdk/client-secrets-manager"), `${dir}/${file} talks to Secrets Manager directly`);
  }
});

test("every worker zip lists secret-store.mjs", () => {
  for (const file of readdirSync(new URL("../.github/workflows/", import.meta.url)).filter((f) => /^build-.*-lambda\.yml$/.test(f))) {
    const name = file.slice(6, -11);
    if (!COPIES.includes(`services/${name}-lambda/secret-store.mjs`)) continue;
    const zip = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8").split("\n").find((l) => /zip -q?r /.test(l)) || "";
    assert.match(zip.slice(zip.lastIndexOf(".zip")), / secret-store\.mjs/, file);
  }
});
