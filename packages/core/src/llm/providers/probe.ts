import { fetchWithProxy } from "../../utils/proxy-fetch.js";
import { VllmSettingsSchema, type VllmSettings } from "../../models/project.js";
import { fetchVllm } from "../vllm.js";

/**
 * 通用 OpenAI 兼容 /models 探针。
 * 任何失败（网络错、超时、非 JSON、非 2xx）一律返回空数组，不抛异常。
 */

export interface ProbedModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
}

export async function probeModelsFromUpstream(
  baseUrl: string,
  apiKey: string,
  timeoutMs = 10_000,
  vllm?: VllmSettings | true,
): Promise<ReadonlyArray<ProbedModel>> {
  if (!baseUrl) return [];
  try {
    const modelsUrl = baseUrl.replace(/\/$/, "") + "/models";
    const init: RequestInit = {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    };
    const res = vllm
      ? await fetchVllm(modelsUrl, init, vllm === true ? VllmSettingsSchema.parse({}) : vllm)
      : await fetchWithProxy(modelsUrl, init);
    if (!res.ok) return [];
    return parseModelList(await res.json());
  } catch {
    return [];
  }
}

export function parseModelList(json: unknown): ProbedModel[] {
  if (!json || typeof json !== "object" || !("data" in json) || !Array.isArray(json.data)) return [];
  return json.data
    .filter(m => typeof m?.id === "string" && m.id.length > 0)
    .map(m => ({ id: m.id, name: m.id, contextWindow: Number.isSafeInteger(m.max_model_len) && m.max_model_len > 0 ? m.max_model_len : 0 }));
}
