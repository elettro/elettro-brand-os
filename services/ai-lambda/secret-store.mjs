/**
 * One door to Elettro OS secrets, so they can move from AWS Secrets Manager ($0.40 each a month) to Parameter Store
 * (free standard SecureStrings) one network at a time. Runbook: docs/admin/secret-store.md.
 *
 * It keeps the Secrets Manager client's shape (`new SecretsManagerClient({}).send(new GetSecretValueCommand(...))`), so the
 * callers did not change. Where a secret lives is decided by one parameter, /elettro-brand-os-dev/_store, holding JSON such as
 * {"mastodon":"both","x":"sm"}: a key is a network (or "dropbox", "rds"), or one whole secret name without the prefix.
 *   sm    Secrets Manager only (the default, also when the parameter does not exist)
 *   both  Parameter Store is read and written first; every write is copied to Secrets Manager, so going back is safe
 *   ps    Parameter Store only (after the old copies are retired)
 *
 * The dev-api has no route to Parameter Store (VPC), so with SECRET_STORE_FUNCTION set it asks services/secret-store-lambda.
 *
 * COPIES: the same file sits in every Lambda folder and in apps/web/lib. Edit services/shared/secret-store.mjs, then run
 * `node scripts/sync-secret-store.mjs` (tests/secret-store.test.mjs fails when a copy differs).
 */
import {
  SecretsManagerClient as RealClient, GetSecretValueCommand, PutSecretValueCommand, CreateSecretCommand, ListSecretsCommand
} from "@aws-sdk/client-secrets-manager";

export { GetSecretValueCommand, PutSecretValueCommand, CreateSecretCommand, ListSecretsCommand };

const PREFIX = "elettro-brand-os-dev/";
export const CONFIG_PARAMETER = "/elettro-brand-os-dev/_store";
const CONFIG_TTL_MS = 60_000;
const MODES = new Set(["sm", "both", "ps"]);

// Parameter Store names start with "/" and cannot hold "@" (Mastodon logins are <id>@<instance>).
export const parameterName = (secretName) => "/" + String(secretName).replace(/@/g, "_at_");
const secretName = (parameter) => {
  const name = parameter.slice(1);
  return name.startsWith(PREFIX + "mastodon/") ? name.replace("_at_", "@") : name;
};

const suffixOf = (name) => String(name).slice(PREFIX.length);
export function groupOf(name) {
  return suffixOf(name).split("/")[0].replace(/(-pages)?-oauth(-sandbox)?$/, "");
}
/** App keys, dropbox and rds never renew themselves, so an old copy is as good as the new one. Logins (with a "/") may not be. */
const neverRenews = (name) => !suffixOf(name).includes("/");

export function modeOf(config, name) {
  const mode = config[suffixOf(name)] ?? config[groupOf(name)] ?? "sm";
  if (!MODES.has(mode)) throw new Error(`Unknown secret store mode "${mode}" for ${groupOf(name)}`);
  return mode;
}

const notFound = (name) => Object.assign(new Error(`Secrets store can't find ${name}`), { name: "ResourceNotFoundException" });

/** Parameter Store itself: get, put and list, always with decrypted text values. */
export function ssmStore(region = process.env.AWS_REGION || "us-east-1") {
  let loaded;
  const ssm = () => (loaded ||= import("@aws-sdk/client-ssm").then((sdk) => ({ sdk, client: new sdk.SSMClient({ region, maxAttempts: 5 }) })));
  return {
    async get(parameter) {
      const { sdk, client } = await ssm();
      try {
        return (await client.send(new sdk.GetParameterCommand({ Name: parameter, WithDecryption: true }))).Parameter.Value;
      } catch (error) {
        if (error?.name === "ParameterNotFound") return null;
        throw error;
      }
    },
    async put(parameter, value) {
      const { sdk, client } = await ssm();
      await client.send(new sdk.PutParameterCommand({ Name: parameter, Value: value, Type: "SecureString", Tier: "Standard", Overwrite: true }));
    },
    async list(path) {
      const { sdk, client } = await ssm();
      const names = [];
      let NextToken;
      // A page can be short or empty while more follow, so only a missing NextToken ends the list.
      do {
        const page = await client.send(new sdk.GetParametersByPathCommand({ Path: path, WithDecryption: false, MaxResults: 10, NextToken }));
        for (const p of page.Parameters || []) names.push(p.Name);
        NextToken = page.NextToken;
      } while (NextToken);
      return names;
    }
  };
}

/** The same three calls through the helper Lambda, for the dev-api. */
export function relayStore(FunctionName, region = process.env.AWS_REGION || "us-east-1") {
  let loaded;
  const call = async (payload) => {
    loaded ||= import("@aws-sdk/client-lambda").then((sdk) => ({ sdk, client: new sdk.LambdaClient({ region, maxAttempts: 4 }) }));
    const { sdk, client } = await loaded;
    const response = await client.send(new sdk.InvokeCommand({ FunctionName, Payload: Buffer.from(JSON.stringify(payload)) }),
      { abortSignal: AbortSignal.timeout(10_000) });
    const out = JSON.parse(Buffer.from(response.Payload || []).toString() || "{}");
    if (response.FunctionError || !out.ok) throw new Error(`Secret store helper failed: ${out.error || out.errorMessage || response.FunctionError}`);
    return out;
  };
  return {
    get: async (parameter) => (await call({ action: "get", parameter })).value ?? null,
    put: async (parameter, value) => { await call({ action: "put", parameter, value }); },
    list: async (path) => (await call({ action: "list", path })).names
  };
}

let sharedStore;
const defaultStore = () => (sharedStore ||= process.env.SECRET_STORE_FUNCTION ? relayStore(process.env.SECRET_STORE_FUNCTION) : ssmStore());

let sharedConfig = null;
async function readConfig(store, state, now) {
  if (state.config && now() - state.at < CONFIG_TTL_MS) return state.config;
  try {
    const config = JSON.parse((await store.get(CONFIG_PARAMETER)) || "{}");
    Object.assign(state, { config, at: now() });
  } catch (error) {
    // Keep the last known answer for another minute rather than guess.
    if (!state.config) throw error;
    console.error("Secret store switch unreadable, keeping the last one:", error?.message);
    state.at = now();
  }
  return state.config;
}

export class SecretsManagerClient {
  constructor(options = {}, deps = {}) {
    this.manager = deps.manager || new RealClient(options);
    this.injected = deps.store;
    this.state = deps.store ? {} : (sharedConfig ||= {});
    this.now = deps.now || Date.now;
  }
  get store() { return this.injected || defaultStore(); }

  async send(command) {
    if (command instanceof ListSecretsCommand) return this.listSecrets(command);
    const name = command.input.SecretId || command.input.Name;
    if (!String(name).startsWith(PREFIX)) return this.manager.send(command);
    const reading = command instanceof GetSecretValueCommand;
    let mode;
    try {
      mode = modeOf(await readConfig(this.store, this.state, this.now), name);
    } catch (error) {
      // A login may have renewed itself in the other store, so guessing could kill it. These can't.
      if (!reading || !neverRenews(name)) throw error;
      console.error("Secret store switch unreadable, reading Secrets Manager:", error?.message);
      mode = "sm";
    }
    if (mode === "sm") return this.manager.send(command);
    return reading ? this.read(name, mode, command) : this.write(name, mode, command);
  }

  async read(name, mode, command) {
    let value;
    try {
      value = await this.store.get(parameterName(name));
      if (value === null) throw notFound(name);
    } catch (error) {
      if (mode !== "both" || !neverRenews(name)) throw error;
      console.error(`Parameter Store could not give ${name}, reading the old copy:`, error?.message);
      return this.manager.send(command);
    }
    return { Name: name, SecretString: value };
  }

  async write(name, mode, command) {
    const { SecretString, Description } = command.input;
    let failure;
    try { await this.store.put(parameterName(name), SecretString); } catch (error) { failure = error; }
    if (mode === "both") {
      try {
        await this.manager.send(new PutSecretValueCommand({ SecretId: name, SecretString }));
      } catch (error) {
        // The live copy is already saved, so a failed backup copy must not fail the refresh that produced it.
        try {
          if (error?.name !== "ResourceNotFoundException") throw error;
          await this.manager.send(new CreateSecretCommand({ Name: name, SecretString, Description }));
        } catch (mirror) { console.error(`SECRET_MIRROR_FAILED ${name}:`, mirror?.message); }
      }
    }
    if (failure) throw failure;
    return { Name: name };
  }

  /** Every name under the asked prefix, from whichever store holds it, in one page. */
  async listSecrets(command) {
    const prefix = command.input.Filters?.[0]?.Values?.[0] || "";
    if (!prefix.startsWith(PREFIX) || !prefix.endsWith("/")) return this.manager.send(command);
    const config = await readConfig(this.store, this.state, this.now);
    const group = groupOf(prefix);
    const modes = [config[group] || "sm", ...Object.keys(config).filter((k) => k.startsWith(group + "/")).map((k) => config[k])];
    const names = new Set();
    if (modes.includes("sm")) {
      let NextToken;
      do {
        const page = await this.manager.send(new ListSecretsCommand({ ...command.input, NextToken }));
        for (const s of page.SecretList || []) if (s.Name?.startsWith(prefix) && modeOf(config, s.Name) === "sm") names.add(s.Name);
        NextToken = page.NextToken;
      } while (NextToken);
    }
    if (modes.some((m) => m !== "sm")) {
      for (const parameter of await this.store.list(parameterName(prefix))) {
        const name = secretName(parameter);
        if (modeOf(config, name) !== "sm") names.add(name);
      }
    }
    return { SecretList: [...names].sort().map((Name) => ({ Name })) };
  }
}
