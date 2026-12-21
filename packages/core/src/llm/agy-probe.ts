import { Type } from "@sinclair/typebox";
import { guardedPiNonStreaming } from "../agent/pi-stream.js";
import { AgySettingsSchema, LLMConfigSchema, type AgySettings } from "../models/project.js";
import { AGY_DEFAULT_MODEL, listAgyModels } from "./agy.js";
import { chatCompletion, createLLMClient } from "./provider.js";
import { AGY } from "./providers/endpoints/agy.js";
import type { ProbedModel } from "./providers/probe.js";

export interface AgyProbeResult {
  ok: boolean;
  models: ProbedModel[];
  selectedModel?: string;
  chat: boolean;
  tools: boolean;
  error?: string;
}

/**
 * Three-stage verification for the local `agy` CLI channel:
 * 1. `agy models` succeeds and lists the requested model slug.
 * 2. Minimal plain chat completion returns non-empty text.
 * 3. Structured tool call (`inkos_probe(value=42)`) returns a valid `toolCall`.
 */
export async function probeAgy(input?: {
  model?: string;
  settings?: AgySettings;
  timeoutMs?: number;
}): Promise<AgyProbeResult> {
  const result: AgyProbeResult = { ok: false, models: [], chat: false, tools: false };
  let stage = "models";
  try {
    const settings = AgySettingsSchema.parse({
      ...(input?.settings ?? {}),
      maxRetries: 0,
      ...(input?.timeoutMs ? { timeoutMs: Math.max(10_000, input.timeoutMs) } : {}),
    });
    const signal = AbortSignal.timeout(input?.timeoutMs ?? 90_000);
    result.models = await listAgyModels(settings.command, Math.min(30_000, settings.timeoutMs), signal);
    if (result.models.length === 0) {
      throw new Error("`agy models` returned no models — run `agy login` to verify authentication");
    }
    const model = input?.model?.trim() || result.models[0]?.id || AGY_DEFAULT_MODEL;
    const found = result.models.find((m) => m.id === model);
    if (!found) {
      throw new Error(`Model "${model}" not found in \`agy models\` (${result.models.slice(0, 6).map((m) => m.id).join(", ")})`);
    }
    result.selectedModel = model;

    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "agy",
      model,
      baseUrl: AGY.baseUrl,
      apiKey: "",
      stream: false,
      services: [{ service: "agy", agy: settings }],
    }));

    stage = "chat";
    const chat = await chatCompletion(
      client,
      model,
      [{ role: "user", content: "Reply only OK." }],
      { signal, retry: false, maxTokens: 128, temperature: 0 },
    );
    if (!chat.content.trim()) throw new Error("Empty assistant message");
    result.chat = true;

    stage = "tools";
    const name = "inkos_probe";
    const reply = await guardedPiNonStreaming(client._piModel!, {
      messages: [{ role: "user", content: "Call inkos_probe exactly once with value 42. Do not reply in text.", timestamp: Date.now() }],
      tools: [{ name, description: "Return the requested integer", parameters: Type.Object({ value: Type.Integer() }) }],
    }, { signal, apiKey: "", maxTokens: 256, temperature: 0, toolChoice: "required" }, undefined, 0).result();
    const calls = reply.content.filter((part) => part.type === "toolCall");
    if (reply.stopReason !== "toolUse" || calls.length !== 1 || calls[0]?.name !== name || calls[0].arguments.value !== 42) {
      throw new Error(reply.errorMessage || "Expected inkos_probe(value=42) in structured tool output");
    }
    result.tools = true;
    result.ok = true;
  } catch (error) {
    result.error = `agy ${stage}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return result;
}
