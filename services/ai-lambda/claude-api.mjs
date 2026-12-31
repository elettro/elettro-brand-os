// The Claude API side of the relay (2026-12-31): the same converse-v1 request, paid from Dean's Claude Console credits.
// The key is one SecureString in Parameter Store. Without it, or when the credits run out, the call fails and the
// dev-api falls back to rules-only picks and template captions, as with any Bedrock error.
import { LIMITS } from "./converse.mjs";

export const KEY_PARAMETER = "/elettro-brand-os-dev/anthropic-key";
const KEY_TTL_MS = 5 * 60_000;
// Thinking counts toward max_tokens on this model, so the answer's own limit gets this much on top.
const THINKING_ROOM = 8000;

export function claudeApi({ readKey, createClient, now = Date.now }) {
  let cached = null;
  const client = async () => {
    if (cached && now() - cached.at < KEY_TTL_MS) return cached.client;
    const apiKey = String((await readKey()) || "").trim();
    if (!apiKey) throw new Error("No Claude API key saved yet");
    cached = { at: now(), client: createClient({ apiKey, maxRetries: 1 }) };
    return cached.client;
  };
  return async ({ modelId, system, user, maxTokens }) => {
    const api = await client();
    let message;
    try {
      // No temperature: the current models refuse it. The guidance repeats from post to post, so it is cached.
      message = await api.messages.create({
        model: modelId,
        max_tokens: maxTokens + THINKING_ROOM,
        output_config: { effort: "low" },
        ...(system ? { system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] } : {}),
        messages: [{ role: "user", content: user }]
      }, { signal: AbortSignal.timeout(LIMITS.timeoutMs) });
    } catch (error) {
      if (error?.status === 401) cached = null; // a replaced key is picked up on the next call
      throw error;
    }
    if (message.stop_reason === "refusal") throw new Error("Claude declined this request");
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    return { text, stopReason: message.stop_reason, usage: message.usage };
  };
}
