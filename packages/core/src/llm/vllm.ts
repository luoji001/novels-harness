import { Agent } from "undici";
import { AsyncLocalStorage } from "node:async_hooks";
import { VllmSettingsSchema, type LLMConfig, type VllmSettings } from "../models/project.js";
import { VLLM } from "./providers/endpoints/vllm.js";

export function vllmSettings(config: Pick<LLMConfig, "services">): VllmSettings {
  return VllmSettingsSchema.parse(config.services?.find(entry => entry.service === "vllm")?.vllm ?? {});
}

export function isLocalOnly(config: Pick<LLMConfig, "service" | "services">): boolean {
  return (config.service ?? config.services?.[0]?.service) === "vllm" && vllmSettings(config).localOnly;
}

export function vllmBaseUrl(baseUrl = VLLM.baseUrl, localOnly = true): string {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("vLLM requires an HTTP(S) base URL without credentials, query or fragment");
  }
  if (localOnly && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("vLLM localOnly requires a loopback address (127.0.0.1, localhost or [::1])");
  }
  return url.href.replace(/\/+$/, "");
}

// Retain the policy on the Pi model as well: the coordinator and structured
// workers receive a model, not the originating project configuration.
export function vllmModelSettings(model?: { provider: string }): VllmSettings | undefined {
  if (model?.provider !== "vllm") return undefined;
  return (model as { vllm?: VllmSettings }).vllm ?? VllmSettingsSchema.parse({});
}

// A temporary local selection (CLI or Studio session) may differ from the
// persisted project. Keep that restriction across nested tools, per request.
const localRun = new AsyncLocalStorage<boolean>();
export function withModelPolicy<T>(model: { provider: string }, action: () => T): T {
  return vllmModelSettings(model)?.localOnly ? localRun.run(true, action) : action();
}

export function isLocalModelRun(): boolean {
  return localRun.getStore() === true;
}

export function assertModelPolicy(model?: { provider: string }): void {
  if (isLocalModelRun() && !vllmModelSettings(model)?.localOnly) {
    throw new Error("vLLM localOnly: nested calls must use the isolated local service");
  }
}

// An explicit dispatcher also bypasses Node's global environment proxy agent.
const direct = new Agent();
export function fetchVllm(url: string, init: RequestInit, settings: VllmSettings): Promise<Response> {
  vllmBaseUrl(url, settings.localOnly);
  // Node's bundled undici and the browser DOM expose different dispatcher types.
  const request = { ...init, redirect: "error" as const, dispatcher: direct };
  return fetch(url, request as unknown as RequestInit);
}

/** Only replay an unaccepted HTTP request, never a completed message or tool. */
export async function postVllm(
  url: string, init: RequestInit & { body: string }, settings: VllmSettings, finalAttempt: boolean,
): Promise<Response> {
  const response = await fetchVllm(url, init, settings);
  const fallback = settings.fallbackModel;
  if (!finalAttempt || settings.localOnly || !fallback || ![429, 502, 503, 504].includes(response.status)) return response;
  const payload = JSON.parse(init.body);
  if (fallback === payload.model) return response;
  await response.body?.cancel();
  return fetchVllm(url, { ...init, body: JSON.stringify({ ...payload, model: fallback }) }, settings);
}
