import { Type } from "@sinclair/typebox";
import { guardedPiNonStreaming } from "../agent/pi-stream.js";
import { LLMConfigSchema, VllmSettingsSchema, type VllmSettings } from "../models/project.js";
import { isApiKeyOptionalForEndpoint } from "../utils/llm-endpoint-auth.js";
import { chatCompletion, createLLMClient } from "./provider.js";
import { parseModelList, type ProbedModel } from "./providers/probe.js";
import { fetchVllm, vllmBaseUrl } from "./vllm.js";

export interface VllmProbeResult {
  ok: boolean;
  models: ProbedModel[];
  selectedModel?: string;
  chat: boolean;
  tools: boolean;
  error?: string;
}

/** No retry or fallback: a successful probe must identify the model that answered. */
export async function probeVllm(input: {
  baseUrl: string;
  apiKey: string;
  model?: string;
  settings?: VllmSettings;
  timeoutMs?: number;
}): Promise<VllmProbeResult> {
  const result: VllmProbeResult = { ok: false, models: [], chat: false, tools: false };
  let stage = "models";
  try {
    const settings = VllmSettingsSchema.parse({ ...input.settings, maxRetries: 0, fallbackModel: undefined });
    const baseUrl = vllmBaseUrl(input.baseUrl, settings.localOnly);
    const apiKey = input.apiKey.trim();
    if (!apiKey && !isApiKeyOptionalForEndpoint({ baseUrl })) throw new Error("API key required");
    const signal = AbortSignal.timeout(input.timeoutMs ?? 60_000);
    const res = await fetchVllm(`${baseUrl}/models`, {
      signal, headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    }, settings);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    result.models = parseModelList(await res.json());
    const model = input.model || result.models[0]?.id;
    const card = result.models.find(m => m.id === model);
    if (!model || !card) throw new Error(`${model ?? "No model"} not found in /models`);
    result.selectedModel = model;
    if (card.contextWindow && card.contextWindow < settings.contextWindow) {
      throw new Error(`contextWindow ${settings.contextWindow} > server max_model_len ${card.contextWindow}`);
    }
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai", service: "vllm", model, baseUrl, apiKey, stream: false,
      services: [{ service: "vllm", vllm: settings }],
    }));
    stage = "chat";
    const chat = await chatCompletion(client, model, [{ role: "user", content: "Reply only OK." }],
      { signal, retry: false, maxTokens: 128, temperature: 0 });
    if (!chat.content.trim()) throw new Error("Empty assistant message");
    result.chat = true;
    stage = "tools";
    // Same serializer, default tool selection and strict parser used by writing
    // workers. No actual tool is registered with a side effect.
    const name = "inkos_probe";
    const reply = await guardedPiNonStreaming(client._piModel!, {
      messages: [{ role: "user", content: "Call inkos_probe exactly once with value 42. Do not reply in text.", timestamp: Date.now() }],
      tools: [{ name, description: "Return the requested integer", parameters: Type.Object({ value: Type.Integer() }) }],
    }, { signal, apiKey, maxTokens: 256, temperature: 0, toolChoice: "required" }, undefined, 0).result();
    const calls = reply.content.filter(part => part.type === "toolCall");
    if (reply.stopReason !== "toolUse" || calls.length !== 1 || calls[0]?.name !== name || calls[0].arguments.value !== 42) {
      throw new Error(reply.errorMessage || "Expected inkos_probe(value=42) in tool_calls; check the chat template and tool-call parser");
    }
    result.tools = true;
    result.ok = true;
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    const detail = code === "ECONNREFUSED"
      ? `ECONNREFUSED ${new URL(input.baseUrl).origin} — 请确认 vLLM 已启动且端口正确`
      : error instanceof Error ? error.message : String(error);
    result.error = `vLLM ${stage}: ${input.apiKey.trim() ? detail.replaceAll(input.apiKey.trim(), "***") : detail}`;
  }
  return result;
}
