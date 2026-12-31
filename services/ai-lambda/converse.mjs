// Claude relay for the dev-api (2026-11-07), through Bedrock or, for a bare `claude-…` model id, the Claude API (claude-api.mjs). The dev-api runs inside the VPC, which has no route to
// Bedrock (no NAT, no bedrock-runtime endpoint), so it hands its model calls to this Lambda, which runs
// outside the VPC. IAM-only: no HTTP route, no Function URL. Actions: `converse-v1` (text in, text out) and
// `radio-catalog-v1` (2026-12-02): the dev-api cannot reach the public Stashbox Radio song list either, so this Lambda
// fetches it for the planner (song link posts and the radio sectors need each song's key and artwork).

export const DEFAULT_ALLOWED_MODELS = ["claude-haiku-5-5", "us.anthropic.claude-haiku-5-5", "global.anthropic.claude-haiku-5-5"];
/** Bare ids (`claude-haiku-5-5`) are the Claude API, billed to Dean's Claude Console credits; Bedrock ids carry a prefix. */
export const isClaudeApiModel = (modelId) => String(modelId).startsWith("claude-");
export const LIMITS = { systemChars: 400_000, userChars: 800_000, maxTokens: 8000, timeoutMs: 50_000 };

export function allowedModels(env = process.env) {
  const list = String(env.AI_ALLOWED_MODEL_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return new Set(list.length ? list : DEFAULT_ALLOWED_MODELS);
}

/** Validate a converse-v1 request. Returns { ok:true, request } or { ok:false, error }. */
export function parseRequest(event, env = process.env) {
  if (!event || event.action !== "converse-v1") return { ok: false, error: "Unknown action" };
  const { modelId, system, user } = event;
  if (typeof modelId !== "string" || !allowedModels(env).has(modelId)) return { ok: false, error: "Model not allowed" };
  if (typeof system !== "string" || system.length > LIMITS.systemChars) return { ok: false, error: "Invalid system prompt" };
  if (typeof user !== "string" || !user.trim() || user.length > LIMITS.userChars) return { ok: false, error: "Invalid user prompt" };
  const maxTokens = event.maxTokens === undefined ? 4000 : event.maxTokens;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > LIMITS.maxTokens) return { ok: false, error: "Invalid maxTokens" };
  const temperature = event.temperature === undefined ? 0.3 : event.temperature;
  if (typeof temperature !== "number" || temperature < 0 || temperature > 1) return { ok: false, error: "Invalid temperature" };
  return { ok: true, request: { modelId, system, user, maxTokens, temperature } };
}

export async function converse(request, send) {
  const result = await send({
    modelId: request.modelId,
    system: request.system ? [{ text: request.system }] : undefined,
    messages: [{ role: "user", content: [{ text: request.user }] }],
    inferenceConfig: { maxTokens: request.maxTokens, temperature: request.temperature }
  });
  const text = result.output?.message?.content?.flatMap((p) => (p.text ? [p.text] : [])).join("\n") || "";
  return { text, stopReason: result.stopReason || null, usage: result.usage || null };
}

// Only the Stashbox Radio song list may be fetched, so the relay is not a general web proxy.
export const DEFAULT_CATALOG_HOSTS = ["fmexmp5o52.execute-api.us-east-1.amazonaws.com"];
export const CATALOG_LIMITS = { timeoutMs: 15_000, maxBytes: 4_000_000 };

export function catalogUrlAllowed(url, env = process.env) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  const hosts = String(env.AI_CATALOG_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return u.protocol === "https:" && !u.username && !u.password && (hosts.length ? hosts : DEFAULT_CATALOG_HOSTS).includes(u.hostname)
    && /\/radio\/songs\/?$/.test(u.pathname);
}

/** Fetch the radio song list. Never throws. */
export async function radioCatalog(event, fetchImpl = fetch, env = process.env) {
  if (!catalogUrlAllowed(event?.url, env)) return { ok: false, error: "URL not allowed" };
  try {
    const response = await fetchImpl(event.url, { cache: "no-store", signal: AbortSignal.timeout(CATALOG_LIMITS.timeoutMs) });
    if (!response.ok) return { ok: false, error: `Radio catalog request failed: ${response.status}` };
    const text = await response.text();
    if (text.length > CATALOG_LIMITS.maxBytes) return { ok: false, error: "Radio catalog too large" };
    const data = JSON.parse(text);
    if (!Array.isArray(data?.songs)) return { ok: false, error: "Radio catalog response has no songs array" };
    return { ok: true, songs: data.songs };
  } catch (error) {
    return { ok: false, error: `${error?.name || "Error"}: ${error?.message || "Radio catalog fetch failed"}` };
  }
}

/** Never throws: errors come back as { ok:false, error } so the caller can fall back to rules-only. */
export async function handleEvent(event, send, env = process.env, fetchImpl = fetch, sendClaudeApi = null) {
  if (event?.action === "radio-catalog-v1") return radioCatalog(event, fetchImpl, env);
  const parsed = parseRequest(event, env);
  if (!parsed.ok) return parsed;
  const started = Date.now();
  try {
    const viaClaudeApi = isClaudeApiModel(parsed.request.modelId);
    if (viaClaudeApi && !sendClaudeApi) throw new Error("The Claude API is not set up");
    const out = viaClaudeApi ? await sendClaudeApi(parsed.request) : await converse(parsed.request, send);
    console.info("[ai] converse ok", JSON.stringify({ modelId: parsed.request.modelId, ms: Date.now() - started, usage: out.usage, stopReason: out.stopReason }));
    return { ok: true, ...out };
  } catch (error) {
    console.error("[ai] converse failed", parsed.request.modelId, error?.name, error?.message);
    return { ok: false, error: `${error?.name || "Error"}: ${error?.message || "Model call failed"}` };
  }
}
