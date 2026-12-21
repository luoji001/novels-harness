import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import { chatCompletion, createLLMClient, withLLMModel } from "../llm/provider.js";
import { resolveServiceModel } from "../llm/service-resolver.js";
import { probeVllm } from "../llm/vllm-probe.js";
import { isLocalOnly, vllmBaseUrl, withModelPolicy } from "../llm/vllm.js";
import { resolveCoverGenerationRequest } from "../pipeline/short-fiction-runner.js";
import { LLMConfigSchema, VllmSettingsSchema } from "../models/project.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { resolveEffectiveLLMConfig } from "../utils/effective-llm-config.js";

describe("vLLM dedicated service", () => {
  let server: Server, root: string, baseUrl: string;
  const requests: { path: string; auth?: string; body: Record<string, any> }[] = [];
  const settings = VllmSettingsSchema.parse({
    contextWindow: 4096, maxOutputTokens: 512, maxRetries: 0, modelOverrides: { auditor: "review", "state-validator": "review" },
  });
  const envLayers = {
    project: {}, global: { INKOS_LLM_API_KEY: "cloud-only", INKOS_LLM_MODEL: "gemini-2.5-pro",
      INKOS_LLM_BASE_URL: "https://cloud.invalid/v1", INKOS_LLM_SERVICE: "google", INKOS_LLM_STREAM: "true" },
    process: {},
  };
  const prompt = [{ role: "user", content: "test" }] as const;
  const entry = () => ({ service: "vllm", models: ["local-8b", "review"], baseUrl, vllm: settings });
  const config = (overrides = {}) => LLMConfigSchema.parse({
    provider: "openai", service: "vllm", model: "local-8b", baseUrl,
    services: [{ ...entry(), vllm: { ...settings, ...overrides } }],
  });
  let status: number, mode: "normal" | "no-tools" | "redirect" | "bad-args";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "inkos-vllm-"));
    requests.length = 0;
    status = 200;
    mode = "normal";
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:1");
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1");
    vi.stubEnv("INKOS_LLM_HEADERS", '{"Authorization":"Bearer cloud-only"}');
    server = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text || "{}");
      requests.push({ path: req.url!, auth: req.headers.authorization, body });
      if (mode === "redirect") return res.writeHead(307, { location: "/unexpected" }).end();
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "local-8b", max_model_len: 4096 }] }));
      if (status !== 200 && body.model !== "backup") {
        res.statusCode = status;
        return res.end(JSON.stringify({ error: { message: "upstream failure" } }));
      }
      const name = mode !== "no-tools" && body.tools?.[0]?.function.name;
      const message = name ? { role: "assistant", content: null, tool_calls: [{
        id: "probe", type: "function", function: { name, arguments: mode === "bad-args" ? '{"value":41}' : '{"value":42}' },
      }] } : { role: "assistant", content: "OK" };
      res.end(JSON.stringify({ choices: [{ message, finish_reason: name ? "tool_calls" : "stop" }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No local fixture");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it.each(["cli", "daemon", "studio", "deploy"] as const)("isolates active local config for %s", async consumer => {
    await writeFile(join(root, "inkos.json"), JSON.stringify({
      name: "novels", version: "0.1.0",
      llm: { service: "vllm", configSource: "studio", services: [{ service: "google" }, entry()],
        headers: { Authorization: "cloud" }, proxyUrl: "http://proxy.invalid", extra: { user: "cloud" } },
      modelOverrides: { writer: "gemini-2.5-pro" },
    }));
    const { config } = await resolveEffectiveLLMConfig({ consumer, projectRoot: root, envLayers });
    expect(isLocalOnly(config.llm)).toBe(true);
    expect(config.llm).toMatchObject({ baseUrl, apiKey: "", model: "local-8b", stream: false });
    expect(config.modelOverrides).toEqual(settings.modelOverrides);
    const pipeline = new PipelineRunner({
      projectRoot: root, model: config.llm.model, client: createLLMClient(config.llm),
      modelOverrides: config.modelOverrides, defaultLLMConfig: config.llm,
    });
    expect(pipeline.createAgentContext("writer").model).toBe("local-8b");
    for (const role of ["auditor", "stateValidator", "state-validator"]) {
      expect(pipeline.createAgentContext(role).client._piModel).toMatchObject({
        id: "review", baseUrl, contextWindow: 4096, maxTokens: 512,
      });
    }
    if (consumer === "cli") {
      await expect(resolveEffectiveLLMConfig({ consumer, projectRoot: root, envLayers, cli: { service: "google" } }))
        .rejects.toThrow("localOnly");
    }
  });

  it("uses the selected deployment for both chat and structured workers, with hard token ceilings and no inherited keys", async () => {
    const client = createLLMClient(config());
    const model = await resolveServiceModel("vllm", "local-8b", root, baseUrl, "chat", entry());
    expect(model.model).toMatchObject({ contextWindow: 4096, maxTokens: 512, provider: "vllm", baseUrl });
    expect(withLLMModel(client, "review").defaults.maxTokens).toBe(512);
    await chatCompletion(client, "local-8b", prompt, { maxTokens: 10000 });
    const value = await runWorkerAgentTool(client, "review", prompt, {
      name: "submit_chapter_draft", label: "Submit", description: "test",
      parameters: Type.Object({ value: Type.Integer() }),
    }, { maxTokens: 20000 });
    expect(value).toEqual({ value: 42 });
    expect(requests.map(r => r.body.model)).toEqual(["local-8b", "review"]);
    for (const req of requests) {
      expect(req.path).toBe("/v1/chat/completions");
      expect(req.auth).toBeUndefined();
      expect(req.body).toMatchObject({ stream: false, max_tokens: 512 });
    }
    await expect(chatCompletion(client, "review", [{ role: "user", content: "很".repeat(18000) }])).rejects.toThrow(/context window/i);
    expect(requests).toHaveLength(2);
  });

  it("requires a matching model, context window, text and the exact tool arguments", async () => {
    const input = { baseUrl, apiKey: "local-secret", model: "local-8b", settings };
    expect(await probeVllm(input)).toMatchObject({ ok: true, chat: true, tools: true, models: [{ contextWindow: 4096 }] });
    expect(requests).toHaveLength(3);
    expect(requests.every(r => r.auth === "Bearer local-secret")).toBe(true);
    expect((await probeVllm({ ...input, model: "other" })).error).toContain("not found");
    expect((await probeVllm({ ...input, settings: undefined })).error).toContain("max_model_len");
    expect(requests).toHaveLength(5);
    for (mode of ["no-tools", "bad-args"] as const) {
      expect(await probeVllm(input)).toMatchObject({ ok: false, chat: true, tools: false });
    }
  });

  it("rejects external destinations, redirects, invalid budgets and local-only fallback", async () => {
    for (const url of ["https://cloud.invalid/v1", "http://127.0.0.1.evil.invalid/v1", "http://x@localhost/v1"]) {
      expect(() => vllmBaseUrl(url)).toThrow();
    }
    expect(() => config({ maxOutputTokens: 4096 })).toThrow();
    expect(() => config({ maxRetries: -1 })).toThrow();
    expect(() => config({ fallbackModel: "backup" })).toThrow();
    mode = "redirect";
    expect((await probeVllm({ baseUrl, apiKey: "", settings })).ok).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("blocks cover providers in local sessions and persistent local projects, even with an image override", async () => {
    vi.stubEnv("INKOS_COVER_BASE_URL", "https://cloud.invalid/v1");
    vi.stubEnv("INKOS_COVER_API_KEY", "fixture");
    const resolve = () => resolveCoverGenerationRequest({ root });
    await expect(withModelPolicy(createLLMClient(config())._piModel!, resolve)).rejects.toThrow("localOnly");
    await expect(resolve()).resolves.toMatchObject({ baseUrl: "https://cloud.invalid/v1" });
    await writeFile(join(root, "inkos.json"), JSON.stringify({ llm: config() }));
    await expect(resolve()).rejects.toThrow("localOnly");
  });

  it("rejects nested clients that would bypass local-only without making any HTTP request", async () => {
    const other = createLLMClient(config({ localOnly: false }));
    const run = () => chatCompletion(other, "review", prompt);
    await expect(withModelPolicy(createLLMClient(config())._piModel!, run)).rejects.toThrow("localOnly");
    expect(requests).toHaveLength(0);
    await expect(run()).resolves.toMatchObject({ content: "OK" });
  });

  it("retries only transient failures, then optionally uses a same-endpoint fallback", async () => {
    status = 503;
    const client = createLLMClient(config({ localOnly: false, fallbackModel: "backup", maxRetries: 1 }));
    await chatCompletion(client, "local-8b", prompt);
    expect(requests.map(r => r.body.model)).toEqual(["local-8b", "local-8b", "backup"]);
    status = 401;
    await expect(chatCompletion(client, "local-8b", prompt)).rejects.toThrow();
    expect(requests).toHaveLength(4);
    status = 503;
    await expect(chatCompletion(createLLMClient(config()), "local-8b", prompt)).rejects.toThrow();
    expect(requests).toHaveLength(5);
  });
});
