import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import {
  buildAgyToolPrompt,
  extractJsonObjectFromText,
  isSimpleDirectToolSchema,
  listAgyModels,
  parseAgyModelsOutput,
  splitAgyPromptChunks,
} from "../llm/agy.js";
import { probeAgy } from "../llm/agy-probe.js";
import { chatCompletion, createLLMClient } from "../llm/provider.js";
import { AGY } from "../llm/providers/endpoints/agy.js";
import { LLMConfigSchema } from "../models/project.js";
import { resolveEffectiveLLMConfig } from "../utils/effective-llm-config.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFakeAgyBinary(dir: string, logPath: string): Promise<string> {
  const scriptPath = join(dir, "fake-agy.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};

function argValue(flag) {
  const eqPrefix = flag + "=";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(eqPrefix)) return args[i].slice(eqPrefix.length);
  }
  return undefined;
}

if (args[0] === "models") {
  process.stdout.write("\\r\\x1b[2K⠋ Fetching available models...\\rgemini-4-neon-medium          Gemini Neon (Medium)\\ngemini-4-hydrogen-medium      Gemini Hydrogen (Medium)\\nclaude-sonnet-5-5-medium      Claude Sonnet 5.5 (Medium)\\n");
  process.exit(0);
}

const settingsPath = argValue("--settings");
const schemaPath = argValue("--json-schema");
const inputFormat = argValue("--input-format");
const outputFormat = argValue("--output-format");
const model = argValue("--model");
const printArg = argValue("--print");

const settings = settingsPath ? JSON.parse(readFileSync(settingsPath, "utf8")) : null;
const schema = schemaPath ? JSON.parse(readFileSync(schemaPath, "utf8")) : null;

let prompt = printArg ?? "";
if (inputFormat === "stream-json") {
  const stdinRaw = readFileSync(0, "utf8").trim();
  const parsed = JSON.parse(stdinRaw);
  prompt = parsed.message?.content ?? "";
}

appendFileSync(logPath, JSON.stringify({
  cwd: process.cwd(),
  model,
  inputFormat,
  outputFormat,
  hasDisableSlash: args.includes("--disable-slash-commands"),
  hasNoServer: args.includes("--no-server"),
  settings,
  hasSchema: Boolean(schema),
  promptLength: prompt.length,
}) + "\\n");

if (outputFormat === "stream-json") {
  const isFallbackEnvelope = prompt.includes("[RESPONSE PROTOCOL]") && prompt.includes("submit_huge");
  const responseText = isFallbackEnvelope
    ? "\`\`\`json\\n{\\"summary\\":\\"huge_ok\\"}\\n\`\`\`"
    : "OK from fake agy";
  process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model, cwd: process.cwd() } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: responseText.slice(0, 6) } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", text_delta: responseText.slice(6) } }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-1",
      status: "SUCCESS",
      response: responseText,
      usage: { input_tokens: 120, output_tokens: 12, cache_read_tokens: 40, total_tokens: 132 },
    },
  }) + "\\n");
  process.exit(0);
}

let structured = {};
if (prompt.includes("inkos_probe")) {
  structured = { value: 42 };
} else if (prompt.includes("submit_chapter_draft")) {
  structured = { title: "第一章 风起长安", content: "长安夜雨，灯火如豆。" };
} else if (prompt.includes("lookup_fact") && !prompt.includes("### TOOL_RESULT")) {
  structured = {
    response_type: "tool_calls",
    tool_calls: [{ name: "lookup_fact", arguments_json: JSON.stringify({ key: "era" }) }],
  };
} else if (prompt.includes("submit_answer")) {
  structured = {
    response_type: "tool_calls",
    tool_calls: [{ name: "submit_answer", arguments_json: JSON.stringify({ answer: "大景天启三年" }) }],
  };
}

process.stdout.write(JSON.stringify({
  conversation_id: "conv-2",
  status: "SUCCESS",
  response: JSON.stringify(structured),
  structured_output: structured,
  usage: { input_tokens: 200, output_tokens: 30, cache_read_tokens: 50, total_tokens: 230 },
}) + "\\n");
`;
  await writeFile(scriptPath, script, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Antigravity CLI (agy) provider", () => {
  it("parses `agy models` output with spinner/ANSI sequences, tabs, and spaces", () => {
    const raw = [
      "\r\x1b[2K⠋ Fetching available models...\r",
      "gemini-4-neon-medium\tGemini Neon (Medium)",
      "claude-sonnet-5-5-medium      Claude Sonnet 5.5 (Medium)",
      "gemini-4-neon-medium          Duplicate Ignored",
    ].join("\n");
    const parsed = parseAgyModelsOutput(raw);
    expect(parsed).toEqual([
      { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)", contextWindow: 1_000_000 },
      { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)", contextWindow: 200_000 },
    ]);
  });

  it("uses direct schema for single simple required tool and envelope schema for multi-tool/complex schemas", () => {
    const simpleSchema = Type.Object({ title: Type.String(), content: Type.String() });
    const complexSchema = Type.Object({
      mode: Type.Union([Type.Literal("a"), Type.Literal("b")]),
    });
    expect(isSimpleDirectToolSchema(simpleSchema)).toBe(true);
    expect(isSimpleDirectToolSchema(complexSchema)).toBe(false);

    const direct = buildAgyToolPrompt({
      systemPrompt: "Write chapter",
      messages: [{ role: "user", content: "Chapter 1", timestamp: 1 }],
      tools: [{ name: "submit_chapter_draft", description: "Submit draft", parameters: simpleSchema }],
    }, "required");
    expect(direct.directToolName).toBe("submit_chapter_draft");
    expect(direct.schema).toEqual({
      type: "object",
      properties: { title: { type: "string" }, content: { type: "string" } },
      required: ["title", "content"],
    });

    const multi = buildAgyToolPrompt({
      systemPrompt: "Review",
      messages: [{ role: "user", content: "Check", timestamp: 1 }],
      tools: [
        { name: "lookup_fact", description: "Lookup", parameters: Type.Object({ key: Type.String() }) },
        { name: "submit_answer", description: "Finish", parameters: complexSchema },
      ],
    }, "required");
    expect(multi.directToolName).toBeUndefined();
    expect((multi.schema.properties as Record<string, any>).response_type.enum).toEqual(["tool_calls"]);
    expect((multi.schema.properties as Record<string, any>).tool_calls.items.properties.name.enum).toEqual(["lookup_fact", "submit_answer"]);
  });

  it("extracts JSON objects from fenced and raw text responses", () => {
    expect(extractJsonObjectFromText("```json\n{\"ok\":true}\n```")).toEqual({ ok: true });
    expect(extractJsonObjectFromText("Here is the result:\n{\"a\":1,\"b\":\"x\"}")).toEqual({ a: 1, b: "x" });
  });

  it("splits oversized UTF-8 prompts into bounded NDJSON chunks without losing characters", () => {
    expect(splitAgyPromptChunks("short prompt", 2048)).toEqual(["short prompt"]);

    const lines = Array.from({ length: 120 }, (_, i) => `第${i + 1}行：高墙与蜂群状态结算数据块\n`).join("");
    const chunks = splitAgyPromptChunks(lines, 2048);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, "utf-8")).toBeLessThanOrEqual(2048);
    }
    expect(chunks[0]).toContain("PART 1/");
    expect(chunks[0]).toContain("Reply ONLY with the single word ACK");
    expect(chunks[chunks.length - 1]).toContain("FINAL PART");

    // Reconstructing stripped chunks must recover the exact original UTF-8 text.
    const reconstructed = chunks.map((chunk) => chunk.replace(/^\[INKOS CONTEXT PART[^\n]+\n\n/, "")).join("");
    expect(reconstructed).toBe(lines);
  });

  it("runs isolated chatCompletion, single-tool worker, multi-turn worker, and 3-stage probe via subprocess", async () => {
    const workDir = await makeTempDir("inkos-agy-test-");
    const logPath = join(workDir, "calls.ndjson");
    const fakeBin = await createFakeAgyBinary(workDir, logPath);
    const agyConfig = { command: fakeBin, timeoutMs: 30_000, maxRetries: 0, modelOverrides: {} };

    // 1. Model list
    const models = await listAgyModels(fakeBin, 15_000);
    expect(models.map((m) => m.id)).toEqual([
      "gemini-4-neon-medium",
      "gemini-4-hydrogen-medium",
      "claude-sonnet-5-5-medium",
    ]);

    // 2. Plain streaming chatCompletion
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "agy",
      baseUrl: AGY.baseUrl,
      apiKey: "",
      model: "gemini-4-neon-medium",
      stream: false,
      services: [{ service: "agy", agy: agyConfig }],
    }));
    const deltas: string[] = [];
    const chat = await chatCompletion(
      client,
      "gemini-4-neon-medium",
      [{ role: "user", content: "Say OK" }],
      { retry: false, onTextDelta: (d) => deltas.push(d) },
    );
    expect(chat.content).toBe("OK from fake agy");
    expect(deltas.join("")).toBe("OK from fake agy");
    expect(chat.usage.totalTokens).toBe(132);

    // 3. Single-tool structured worker (direct schema)
    const draft = await runWorkerAgentTool(
      client,
      "gemini-4-neon-medium",
      [{ role: "user", content: "Write chapter 1 via submit_chapter_draft" }],
      {
        name: "submit_chapter_draft",
        label: "Submit chapter draft",
        description: "Submit chapter title and prose",
        parameters: Type.Object({ title: Type.String(), content: Type.String() }),
      },
    );
    expect(draft).toEqual({ title: "第一章 风起长安", content: "长安夜雨，灯火如豆。" });

    // 4. Multi-turn worker with supporting tool + final result tool (envelope schema)
    let lookupCalls = 0;
    const multiResult = await runWorkerAgentTool(
      client,
      "gemini-4-neon-medium",
      [{ role: "user", content: "First call lookup_fact then submit_answer" }],
      {
        name: "submit_answer",
        label: "Submit answer",
        description: "Submit final answer",
        parameters: Type.Object({ answer: Type.String() }),
        supportingTools: [{
          name: "lookup_fact",
          label: "Lookup fact",
          description: "Lookup era fact",
          parameters: Type.Object({ key: Type.String() }),
          execute: async () => {
            lookupCalls += 1;
            return { content: [{ type: "text", text: "大景天启三年" }], details: {} };
          },
        }],
      },
    );
    expect(lookupCalls).toBe(1);
    expect(multiResult).toEqual({ answer: "大景天启三年" });

    // 5. Three-stage probeAgy
    const probe = await probeAgy({ model: "gemini-4-neon-medium", settings: agyConfig });
    expect(probe.ok).toBe(true);
    expect(probe.chat).toBe(true);
    expect(probe.tools).toBe(true);
    expect(probe.selectedModel).toBe("gemini-4-neon-medium");

    // 6. Verify every subprocess invocation used isolated settings & deny rules
    const records = (await readFile(logPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(records.length).toBeGreaterThanOrEqual(5);
    for (const rec of records) {
      expect(rec.hasDisableSlash).toBe(true);
      expect(rec.hasNoServer).toBe(true);
      expect(rec.cwd).not.toBe(workDir);
      expect(rec.settings.allowNonWorkspaceAccess).toBe(false);
      expect(rec.settings.toolPermission).toBe("request-review");
      expect(rec.settings.permissions.deny).toContain("command(*)");
      expect(rec.settings.permissions.deny).toContain("write_file(*)");
    }
  });

  it("isolates agy config and modelOverrides from cloud services and env secrets", async () => {
    const projectRoot = await makeTempDir("inkos-agy-project-");
    await writeFile(join(projectRoot, "inkos.json"), JSON.stringify({
      name: "test-novel",
      version: "0.1.0",
      language: "zh",
      llm: {
        provider: "openai",
        service: "google",
        configSource: "studio",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-2.5-pro",
        defaultModel: "gemini-2.5-pro",
        services: [
          { service: "google", models: ["gemini-2.5-pro", "gemini-2.5-flash"] },
          {
            service: "agy",
            models: ["gemini-4-neon-medium", "gemini-4-hydrogen-medium"],
            agy: {
              command: "agy",
              timeoutMs: 120_000,
              maxRetries: 1,
              modelOverrides: {
                writer: "gemini-4-neon-medium",
                auditor: "gemini-4-hydrogen-medium",
              },
            },
          },
        ],
      },
      modelOverrides: {
        writer: "gemini-2.5-pro",
        auditor: "gemini-2.5-flash",
      },
    }), "utf8");

    const resolved = await resolveEffectiveLLMConfig({
      consumer: "cli",
      projectRoot,
      envLayers: {
        global: {},
        project: { INKOS_LLM_API_KEY: "secret-cloud-key", INKOS_LLM_PROXY_URL: "http://127.0.0.1:7890" },
        process: {},
      },
      cli: { service: "agy" },
    });

    expect(resolved.llm.service).toBe("agy");
    expect(resolved.llm.model).toBe("gemini-4-neon-medium");
    expect(resolved.llm.apiKey).toBe("");
    expect(resolved.llm.proxyUrl).toBeUndefined();
    expect(resolved.llm.stream).toBe(false);
    expect(resolved.config.modelOverrides).toEqual({
      writer: "gemini-4-neon-medium",
      auditor: "gemini-4-hydrogen-medium",
    });
  });
});
