import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import Anthropic from "@anthropic-ai/sdk";
import { claudeApi, KEY_PARAMETER } from "./claude-api.mjs";
import { handleEvent, LIMITS } from "./converse.mjs";
import { ssmStore } from "./secret-store.mjs";

const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1", maxAttempts: 2 });
const send = (input) => client.send(new ConverseCommand(input), { abortSignal: AbortSignal.timeout(LIMITS.timeoutMs) });

const sendClaudeApi = claudeApi({ readKey: () => ssmStore().get(KEY_PARAMETER), createClient: (options) => new Anthropic(options) });

export const handler = (event) => handleEvent(event, send, process.env, fetch, sendClaudeApi);
