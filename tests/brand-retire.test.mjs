import test from "node:test";
import assert from "node:assert/strict";
import { retireBrand } from "../services/dev-api-lambda/brand-create.mjs";

const json = (status, body) => ({ status, body });
function db({ brand = { id: "b1", slug: "google-review", name: "Google Review", status: "active" } } = {}) {
  const log = [];
  const client = {
    async query(sql, params) {
      const s = sql.trim();
      log.push(s.split(/\s+/).slice(0, 2).join(" "));
      if (s.startsWith('SELECT "id","slug"')) return { rows: brand ? [brand] : [] };
      if (s.startsWith('SELECT "id","destination"')) return { rows: [{ id: "sa1", destination: "youtube", accountName: "@reggaelandmusic", externalAccountId: "UC1" }] };
      if (s.startsWith("SELECT COUNT")) return { rows: [{ n: 2 }] };
      if (s.startsWith('UPDATE "ScheduledPost"')) return { rowCount: 2, rows: [] };
      if (s.startsWith('UPDATE "SocialAccount"')) return { rowCount: 1, rows: [] };
      return { rows: [], rowCount: 1 };
    },
    async end() {}
  };
  return { log, connect: async () => client };
}

test("refuses HTTP invocation, a bad slug and an unknown brand", async () => {
  assert.equal((await retireBrand({ requestContext: {}, slug: "google-review" }, db().connect, json)).status, 403);
  assert.equal((await retireBrand({ slug: "Bad Slug" }, db().connect, json)).status, 400);
  assert.equal((await retireBrand({ slug: "nope" }, db({ brand: null }).connect, json)).status, 404);
});

test("dry run reports linked accounts and unsent posts and writes nothing", async () => {
  const d = db();
  const r = await retireBrand({ slug: "google-review" }, d.connect, json);
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, "dry-run");
  assert.equal(r.body.linkedAccounts.length, 1);
  assert.equal(r.body.unsentPosts, 2);
  assert.ok(!d.log.some((l) => l.startsWith("UPDATE")));
});

test("apply skips unsent posts, unlinks accounts and retires the brand in one transaction, never deletes", async () => {
  const d = db();
  const r = await retireBrand({ slug: "google-review", mode: "apply" }, d.connect, json);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.unlinked, r.body.postsSkipped], [1, 2]);
  assert.deepEqual(d.log.filter((l) => !l.startsWith("SELECT")), ["BEGIN", 'UPDATE "ScheduledPost"', 'UPDATE "SocialAccount"', 'UPDATE "Brand"', "COMMIT"]);
  assert.ok(!d.log.some((l) => l.startsWith("DELETE")));
});
