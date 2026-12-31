/** The database login, remembered by a warm Lambda: reading it on every request was over half of all secret reads (2026-12-31). */
import { SecretsManagerClient, GetSecretValueCommand } from "./secret-store.mjs";

const KEEP_MS = 10 * 60_000;
const secrets = new SecretsManagerClient({});
let kept = null;

export async function databaseSecretString(SecretId, { client = secrets, now = Date.now } = {}) {
  if (kept?.SecretId === SecretId && now() - kept.at < KEEP_MS) return kept.value;
  const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId }));
  if (!SecretString) throw new Error("Database secret has no SecretString value");
  kept = { SecretId, value: SecretString, at: now() };
  return SecretString;
}

/** Call when Postgres refuses the login, so a changed password is read again on the next request. */
export function forgetDatabaseSecret(error) {
  if (!error || error.code === "28P01" || error.code === "28000") kept = null;
}
