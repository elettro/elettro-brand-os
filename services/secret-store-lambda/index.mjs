/**
 * Lets the dev-api reach Parameter Store. The dev-api runs in the VPC, which has no route there, so it calls this small
 * Lambda (outside the VPC) through the Lambda endpoint it already uses. IAM only: no URL, no HTTP route.
 * It can touch only names under /elettro-brand-os-dev/ and never logs a value.
 */
import { ssmStore, CONFIG_PARAMETER } from "./secret-store.mjs";

const NAME = /^\/elettro-brand-os-dev\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/;
const LOGIN = /^\/elettro-brand-os-dev\/[a-z]+\/[A-Za-z0-9_.-]+$/;
const PATH = /^\/elettro-brand-os-dev\/[a-z]+\/$/;

export async function handle(event = {}, store = ssmStore()) {
  if (event.requestContext || event.rawPath) return { ok: false, error: "IAM only" };
  const { action, parameter = "", path = "", value } = event;
  try {
    if (action === "get" && NAME.test(parameter)) return { ok: true, value: await store.get(parameter) };
    if (action === "put" && LOGIN.test(parameter) && parameter !== CONFIG_PARAMETER && typeof value === "string" && value) {
      await store.put(parameter, value);
      return { ok: true };
    }
    if (action === "list" && PATH.test(path)) return { ok: true, names: await store.list(path) };
    return { ok: false, error: "Unknown action or name" };
  } catch (error) {
    console.error("secret-store", action, parameter || path, error?.name, error?.message);
    return { ok: false, error: error?.name || "failed" };
  }
}

export const handler = (event) => handle(event);
