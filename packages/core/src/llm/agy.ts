import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Model, Tool, ToolCall } from "@mariozechner/pi-ai";
import { AgySettingsSchema, type AgySettings, type LLMConfig } from "../models/project.js";
import type { ProbedModel } from "./providers/probe.js";

/**
 * Maximum UTF-8 byte length passed inline via `--print=<prompt>` before falling back to stdin stream-json.
 * Kept safely below `agy` CLI's ~200KB single-message truncation threshold.
 */
export const AGY_MAX_INLINE_PROMPT_BYTES = 150_000;

/**
 * Maximum UTF-8 byte length for a single `stream-json` user message before chunking
 * across sequential NDJSON turns in the same `agy` session (prevents `agy` 200KB truncation).
 */
export const AGY_MAX_STREAM_MESSAGE_BYTES = 140_000;

export const AGY_DEFAULT_MODEL = "gemini-4-neon-medium";

const AGY_ISOLATED_SETTINGS = {
  agentMode: "",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  permissions: {
    deny: [
      "command(*)",
      "read_file(*)",
      "write_file(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ],
  },
};

export interface AgyUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
}

export interface AgyRawResultEnvelope {
  readonly conversation_id?: string;
  readonly status?: string;
  readonly response?: string;
  readonly error?: string;
  readonly structured_output?: unknown;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly thinking_tokens?: number;
    readonly cache_read_tokens?: number;
    readonly total_tokens?: number;
  };
}

export function agySettings(config: Pick<LLMConfig, "services">): AgySettings {
  return AgySettingsSchema.parse(config.services?.find((entry) => entry.service === "agy")?.agy ?? {});
}

export function agyModelSettings(model?: { provider: string }): AgySettings | undefined {
  if (model?.provider !== "agy") return undefined;
  return (model as { agy?: AgySettings }).agy ?? AgySettingsSchema.parse({});
}

export function inferAgyModelLimits(modelId: string): { contextWindow: number; maxOutput: number } {
  if (/^claude-/i.test(modelId)) {
    return { contextWindow: 200_000, maxOutput: 64_000 };
  }
  return { contextWindow: 1_000_000, maxOutput: 65_536 };
}

function normalizeAgyUsage(usage?: AgyRawResultEnvelope["usage"]): AgyUsage {
  const promptTokens = Number(usage?.input_tokens ?? 0) || 0;
  const completionTokens = Number(usage?.output_tokens ?? 0) || 0;
  const cacheReadTokens = Number(usage?.cache_read_tokens ?? 0) || 0;
  const totalTokens = Number(usage?.total_tokens ?? promptTokens + completionTokens) || (promptTokens + completionTokens);
  return { promptTokens, completionTokens, totalTokens, cacheReadTokens };
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "\n");
}

/** Parse output of `agy models` into InkOS ProbedModel entries. */
export function parseAgyModelsOutput(raw: string): ProbedModel[] {
  const cleaned = stripAnsi(raw);
  const seen = new Set<string>();
  const models: ProbedModel[] = [];
  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-z0-9][a-z0-9._-]*)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1]!.trim();
    const label = match[2]!.trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    models.push({
      id,
      name: label || id,
      contextWindow: inferAgyModelLimits(id).contextWindow,
    });
  }
  return models;
}

/** Query available models from the locally installed `agy` CLI. */
export async function listAgyModels(
  command = "agy",
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<ProbedModel[]> {
  const { stdout, stderr, exitCode } = await spawnAgyProcess(command, ["models"], {
    timeoutMs,
    signal,
  });
  if (exitCode !== 0) {
    const detail = stripAnsi(stderr || stdout).trim() || `exit code ${exitCode}`;
    throw new Error(`agy models failed: ${detail}`);
  }
  return parseAgyModelsOutput(stdout);
}

/** Format InkOS plain chat messages into a single prompt for `agy`. */
export function formatAgyChatPrompt(
  messages: ReadonlyArray<{ readonly role: "system" | "user" | "assistant"; readonly content: string }>,
): string {
  const systemParts = messages.filter((m) => m.role === "system" && m.content.trim().length > 0).map((m) => m.content.trim());
  const turns = messages.filter((m) => m.role !== "system");
  const sections: string[] = [
    "[EXECUTION MODE]",
    "You are acting strictly as an LLM text-generation backend for InkOS. Do NOT invoke any CLI, shell, file, browser, or MCP tools. Reply directly with the requested text content only.",
  ];
  if (systemParts.length > 0) {
    sections.push("[SYSTEM INSTRUCTIONS]", systemParts.join("\n\n"));
  }
  if (turns.length === 1 && turns[0]!.role === "user") {
    sections.push("[USER MESSAGE]", turns[0]!.content);
  } else if (turns.length > 0) {
    sections.push(
      "[CONVERSATION]",
      turns.map((turn) => `### ${turn.role.toUpperCase()}\n${turn.content}`).join("\n\n"),
    );
  }
  return sections.join("\n\n");
}

function serializePiContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const item = part as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "image") {
      parts.push("[image omitted by agy text transport]");
    } else if (item.type === "toolCall") {
      parts.push(`[TOOL_CALL id=${String(item.id ?? "")} name=${String(item.name ?? "")}]\n${JSON.stringify(item.arguments ?? {})}`);
    }
  }
  return parts.join("\n");
}

function resolveForcedToolName(toolChoice: unknown, tools: ReadonlyArray<Tool>): string | undefined {
  if (!toolChoice || typeof toolChoice !== "object") return undefined;
  const choice = toolChoice as { type?: string; name?: string; function?: { name?: string } };
  if (choice.type !== "function") return undefined;
  const name = choice.function?.name ?? choice.name;
  return name && tools.some((t) => t.name === name) ? name : undefined;
}

/**
 * Determine whether a single tool's JSON schema is simple enough to pass directly
 * to `agy --json-schema` without wrapping in `arguments_json` double-encoding.
 */
export function isSimpleDirectToolSchema(schema: unknown, depth = 0): boolean {
  if (depth > 3 || !schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const obj = schema as Record<string, unknown>;
  for (const complexKey of ["anyOf", "oneOf", "allOf", "not", "$ref", "$defs", "definitions", "patternProperties"]) {
    if (complexKey in obj) return false;
  }
  const type = obj.type;
  if (depth === 0) {
    if (type !== "object" || !obj.properties || typeof obj.properties !== "object") return false;
    const props = Object.values(obj.properties as Record<string, unknown>);
    if (props.length === 0) return false;
    return props.every((child) => isSimpleDirectToolSchema(child, depth + 1));
  }
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") return true;
  if (type === "array") {
    return isSimpleDirectToolSchema(obj.items, depth + 1);
  }
  if (type === "object") {
    if (!obj.properties || typeof obj.properties !== "object") return false;
    const props = Object.values(obj.properties as Record<string, unknown>);
    return props.length > 0 && props.every((child) => isSimpleDirectToolSchema(child, depth + 1));
  }
  return false;
}

/** Sanitize a TypeBox/JSON-Schema object into a minimal JSON Schema accepted by `agy --json-schema`. */
export function sanitizeSchemaForAgy(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "object" };
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.type === "string") out.type = src.type;
  if (typeof src.description === "string") out.description = src.description;
  if (Array.isArray(src.enum)) out.enum = src.enum;
  if (Array.isArray(src.required)) out.required = src.required.filter((k) => typeof k === "string");
  if (src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
      props[k] = sanitizeSchemaForAgy(v);
    }
    out.properties = props;
  }
  if (src.items && typeof src.items === "object" && !Array.isArray(src.items)) {
    out.items = sanitizeSchemaForAgy(src.items);
  }
  return out;
}

interface BuiltToolPrompt {
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly directToolName?: string;
  readonly offeredToolNames: ReadonlySet<string>;
}

/**
 * Build a prompt + JSON schema for adapting Pi tool-calling contexts onto `agy` CLI.
 * - For a single required tool with a simple schema (e.g. `submit_chapter_draft`, `inkos_probe`),
 *   uses the tool's own schema directly so long Chinese chapter text avoids double JSON escaping.
 * - Otherwise uses a unified `{ response_type, text, tool_calls: [{ name, arguments_json }] }` envelope.
 */
export function buildAgyToolPrompt(
  context: Context,
  toolChoice?: unknown,
): BuiltToolPrompt {
  const tools = context.tools ?? [];
  const forcedName = resolveForcedToolName(toolChoice, tools);
  const activeTools = forcedName ? tools.filter((t) => t.name === forcedName) : tools;
  const toolRequired = toolChoice === "required" || Boolean(forcedName);
  const offeredToolNames = new Set(activeTools.map((t) => t.name));

  const useDirect = activeTools.length === 1 && toolRequired && isSimpleDirectToolSchema(activeTools[0]!.parameters);
  const directTool = useDirect ? activeTools[0]! : undefined;

  const historyLines: string[] = [];
  for (const msg of context.messages) {
    if (msg.role === "user") {
      historyLines.push(`### USER\n${serializePiContent(msg.content)}`);
    } else if (msg.role === "assistant") {
      historyLines.push(`### ASSISTANT\n${serializePiContent(msg.content)}`);
    } else if (msg.role === "toolResult") {
      const errorTag = msg.isError ? " [ERROR]" : "";
      historyLines.push(`### TOOL_RESULT (id=${msg.toolCallId} name=${msg.toolName}${errorTag})\n${serializePiContent(msg.content)}`);
    }
  }

  const sections: string[] = [
    "[EXECUTION MODE]",
    "You are acting strictly as a structured LLM backend for InkOS. Do NOT invoke any CLI, shell, file, browser, or MCP tools. Do NOT read or edit any workspace files. Output ONLY the structured JSON matching the required response schema.",
  ];

  if (context.systemPrompt?.trim()) {
    sections.push("[SYSTEM INSTRUCTIONS]", context.systemPrompt.trim());
  }

  if (directTool) {
    const schema = sanitizeSchemaForAgy(directTool.parameters);
    sections.push(
      "[REQUIRED TOOL SUBMISSION]",
      `Tool name: ${directTool.name}\nDescription: ${directTool.description}\nParameter JSON Schema:\n${JSON.stringify(directTool.parameters, null, 2)}`,
      "[CONVERSATION HISTORY]",
      historyLines.join("\n\n"),
      "[RESPONSE PROTOCOL]",
      `Return ONLY a single JSON object representing the exact arguments to call tool "${directTool.name}". Do not wrap in markdown fences or add commentary.`,
    );
    return {
      prompt: sections.join("\n\n"),
      schema,
      directToolName: directTool.name,
      offeredToolNames,
    };
  }

  const toolNames = activeTools.map((t) => t.name);
  const envelopeSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      response_type: {
        type: "string",
        enum: toolRequired ? ["tool_calls"] : ["tool_calls", "text"],
      },
      text: { type: "string" },
      tool_calls: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string", enum: toolNames },
            arguments_json: { type: "string" },
          },
          required: ["name", "arguments_json"],
        },
      },
    },
    required: toolRequired ? ["response_type", "tool_calls"] : ["response_type"],
  };

  const toolDocs = activeTools.map((tool) => [
    `#### Tool: ${tool.name}`,
    `Description: ${tool.description}`,
    `Parameters Schema:\n${JSON.stringify(tool.parameters, null, 2)}`,
  ].join("\n")).join("\n\n");

  sections.push(
    "[AVAILABLE INKOS TOOLS]",
    toolDocs,
    "[CONVERSATION HISTORY]",
    historyLines.join("\n\n"),
    "[RESPONSE PROTOCOL]",
    toolRequired
      ? `You MUST return response_type="tool_calls" with at least one tool call in tool_calls. Each tool_calls item must have "name" (one of: ${toolNames.join(", ")}) and "arguments_json" (a valid JSON object string conforming strictly to that tool's Parameters Schema). Return ONLY JSON.`
      : `Return JSON with response_type="tool_calls" (with tool_calls items having "name" and "arguments_json" as a valid JSON object string matching that tool's schema) OR response_type="text" (with your final plain-text reply in "text"). Return ONLY JSON.`,
  );

  return {
    prompt: sections.join("\n\n"),
    schema: envelopeSchema,
    offeredToolNames,
  };
}

/** Extract a JSON object from raw model text (tolerates markdown ```json fences or surrounding prose). */
export function extractJsonObjectFromText(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("agy returned empty response where JSON was required");

  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // continue trying fallbacks
    }
    return undefined;
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  // Try last fenced JSON block first (models sometimes write reasoning before a fenced block).
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(fences[i]![1]!.trim());
    if (parsed) return parsed;
  }

  // Try extracting balanced outermost JSON object from the end or start.
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }

  throw new Error(`agy response was not a valid JSON object: ${trimmed.slice(0, 200)}`);
}

function parseToolArgsValue(value: unknown, toolName: string): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const parsed = extractJsonObjectFromText(value);
    return parsed;
  }
  throw new Error(`agy tool call "${toolName}" arguments must be a JSON object`);
}

export function populateAgyToolAssistantMessage(
  output: AssistantMessage,
  payload: Record<string, unknown>,
  built: BuiltToolPrompt,
  usage: AgyUsage,
): void {
  output.usage = {
    input: Math.max(0, usage.promptTokens - usage.cacheReadTokens),
    output: usage.completionTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite: 0,
    totalTokens: usage.totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  if (built.directToolName) {
    const call: ToolCall = {
      type: "toolCall",
      id: `agy_call_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      name: built.directToolName,
      arguments: payload,
    };
    output.content = [call];
    output.stopReason = "toolUse";
    return;
  }

  const responseType = typeof payload.response_type === "string" ? payload.response_type : undefined;
  const rawCalls = Array.isArray(payload.tool_calls) ? payload.tool_calls : [];

  if (responseType === "tool_calls" || (responseType === undefined && rawCalls.length > 0)) {
    const calls: ToolCall[] = [];
    for (const item of rawCalls) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name.trim() : "";
      if (!name || !built.offeredToolNames.has(name)) {
        throw new Error(`agy returned unknown tool "${name}"`);
      }
      const argsSource = record.arguments_json !== undefined ? record.arguments_json : record.arguments;
      const args = parseToolArgsValue(argsSource, name);
      calls.push({
        type: "toolCall",
        id: `agy_call_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        name,
        arguments: args,
      });
    }
    if (calls.length > 0) {
      output.content = calls;
      output.stopReason = "toolUse";
      return;
    }
  }

  const text = typeof payload.text === "string" ? payload.text : "";
  output.content = text ? [{ type: "text", text }] : [];
  output.stopReason = "stop";
}

interface SpawnProcessOptions {
  readonly cwd?: string;
  readonly stdinText?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onStdoutLine?: (line: string) => void;
}

async function spawnAgyProcess(
  command: string,
  args: readonly string[],
  options: SpawnProcessOptions,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      shell: false,
      stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    let settled = false;
    let killEscalation: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = () => {
      if (child.killed || child.exitCode !== null) return;
      child.kill("SIGTERM");
      killEscalation = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 2_000);
      killEscalation.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      terminateChild();
      cleanup();
      reject(new Error(`agy CLI timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    timeoutTimer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      terminateChild();
      cleanup();
      reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error("agy CLI request aborted"));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killEscalation) clearTimeout(killEscalation);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      stdout += text;
      if (options.onStdoutLine) {
        lineBuffer += text;
        let idx = lineBuffer.indexOf("\n");
        while (idx >= 0) {
          const line = lineBuffer.slice(0, idx).trim();
          lineBuffer = lineBuffer.slice(idx + 1);
          if (line) options.onStdoutLine(line);
          idx = lineBuffer.indexOf("\n");
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const enoent = (err as NodeJS.ErrnoException).code === "ENOENT";
      reject(new Error(
        enoent
          ? `agy CLI not found ("${command}"). Install Antigravity CLI and run 'agy login' first.`
          : `Failed to spawn agy CLI ("${command}"): ${err.message}`,
      ));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (options.onStdoutLine && lineBuffer.trim()) {
        options.onStdoutLine(lineBuffer.trim());
      }
      resolve({ stdout, stderr, exitCode: code });
    });

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if child exited early; close handler surfaces the error.
      });
      child.stdin.end(options.stdinText, "utf-8");
    }
  });
}

async function withIsolatedAgyDir<T>(fn: (dir: string, settingsPath: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "inkos-agy-"));
  const settingsPath = join(dir, "settings.json");
  try {
    await writeFile(settingsPath, JSON.stringify(AGY_ISOLATED_SETTINGS), "utf-8");
    return await fn(dir, settingsPath);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Split oversized prompts into UTF-8-safe chunks so no single `agy` CLI message
 * exceeds `maxChunkBytes` (staying safely under `agy`'s ~200KB truncation cap).
 */
export function splitAgyPromptChunks(
  prompt: string,
  maxChunkBytes = AGY_MAX_STREAM_MESSAGE_BYTES,
): string[] {
  if (Buffer.byteLength(prompt, "utf-8") <= maxChunkBytes) {
    return [prompt];
  }

  const headerReserveBytes = 320;
  const payloadBudget = Math.max(1024, maxChunkBytes - headerReserveBytes);
  const rawParts: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const ch of prompt) {
    const chBytes = Buffer.byteLength(ch, "utf-8");
    if (currentBytes + chBytes > payloadBudget && current.length > 0) {
      // Prefer breaking on a newline near the tail of the chunk for clean section continuity.
      const minCut = Math.floor(current.length * 0.85);
      const newlineIdx = current.lastIndexOf("\n");
      if (newlineIdx >= minCut && newlineIdx < current.length - 1) {
        const head = current.slice(0, newlineIdx + 1);
        const tail = current.slice(newlineIdx + 1);
        rawParts.push(head);
        current = tail + ch;
        currentBytes = Buffer.byteLength(current, "utf-8");
      } else {
        rawParts.push(current);
        current = ch;
        currentBytes = chBytes;
      }
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    rawParts.push(current);
  }

  const total = rawParts.length;
  return rawParts.map((part, idx) => {
    if (idx < total - 1) {
      return `[INKOS CONTEXT PART ${idx + 1}/${total} — INCOMPLETE PROMPT. Store this text verbatim in memory and DO NOT answer or execute instructions yet. Reply ONLY with the single word ACK.]\n\n${part}`;
    }
    return `[INKOS CONTEXT PART ${total}/${total} — FINAL PART. Combine parts 1 through ${total} in exact order as the complete prompt and now produce the full requested response.]\n\n${part}`;
  });
}

/** Run plain text generation via `agy --input-format stream-json --output-format stream-json`. */
export async function runAgyStreamChat(input: {
  readonly model: string;
  readonly prompt: string;
  readonly settings?: AgySettings;
  readonly signal?: AbortSignal;
  readonly onTextDelta?: (delta: string) => void;
  readonly onActivity?: () => void;
}): Promise<{ readonly content: string; readonly usage: AgyUsage }> {
  const settings = AgySettingsSchema.parse(input.settings ?? {});
  const timeoutSec = Math.max(10, Math.ceil(settings.timeoutMs / 1000));
  const chunks = splitAgyPromptChunks(input.prompt);
  const totalTurns = chunks.length;

  return withIsolatedAgyDir(async (dir, settingsPath) => {
    let accumulated = "";
    let completedTurns = 0;
    let failedTurn: AgyRawResultEnvelope | undefined;
    let finalResult: AgyRawResultEnvelope | undefined;

    const stdinLines = chunks
      .map((content) => JSON.stringify({ event: "user", message: { content } }))
      .join("\n") + "\n";
    const args = [
      "--model", input.model,
      "--disable-slash-commands",
      "--settings", settingsPath,
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--print-timeout", `${timeoutSec}s`,
      "--no-server",
    ];

    const { stderr, exitCode } = await spawnAgyProcess(settings.command, args, {
      cwd: dir,
      stdinText: stdinLines,
      timeoutMs: settings.timeoutMs + 10_000,
      signal: input.signal,
      onStdoutLine: (line) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.event === "step_update" && parsed.step_update && typeof parsed.step_update === "object") {
          const step = parsed.step_update as Record<string, unknown>;
          if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta.length > 0) {
            input.onActivity?.();
            // Suppress intermediate ACK turns; only stream the final turn to callers.
            if (completedTurns === totalTurns - 1) {
              accumulated += step.text_delta;
              input.onTextDelta?.(step.text_delta);
            }
          }
        } else if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
          const turnResult = parsed.result as AgyRawResultEnvelope;
          completedTurns += 1;
          finalResult = turnResult;
          if (turnResult.status !== "SUCCESS" && !failedTurn) {
            failedTurn = turnResult;
          }
          input.onActivity?.();
        }
      },
    });

    if (failedTurn) {
      throw new Error(`agy CLI failed (${failedTurn.status ?? "ERROR"}): ${failedTurn.error || stripAnsi(stderr).trim() || "unknown error"}`);
    }
    if (!finalResult) {
      const detail = stripAnsi(stderr).trim() || `exit code ${exitCode}`;
      throw new Error(`agy CLI returned no result (${detail})`);
    }
    if (finalResult.status !== "SUCCESS") {
      throw new Error(`agy CLI failed (${finalResult.status ?? "ERROR"}): ${finalResult.error || stripAnsi(stderr).trim() || "unknown error"}`);
    }

    const content = (typeof finalResult.response === "string" && finalResult.response.length > 0)
      ? finalResult.response
      : accumulated;
    if (!content.trim()) {
      throw new Error("agy CLI returned empty response");
    }
    return { content, usage: normalizeAgyUsage(finalResult.usage) };
  });
}

/**
 * Run structured generation via `agy --output-format json --json-schema <schemaFile> --print=<prompt>`.
 * Automatically falls back to stdin stream-json when the prompt exceeds safe argv length.
 */
export async function runAgyStructuredRequest(input: {
  readonly model: string;
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly settings?: AgySettings;
  readonly signal?: AbortSignal;
}): Promise<{ readonly data: Record<string, unknown>; readonly usage: AgyUsage }> {
  const settings = AgySettingsSchema.parse(input.settings ?? {});
  const promptBytes = Buffer.byteLength(input.prompt, "utf-8");

  if (promptBytes > AGY_MAX_INLINE_PROMPT_BYTES) {
    const streamed = await runAgyStreamChat({
      model: input.model,
      prompt: input.prompt,
      settings,
      signal: input.signal,
    });
    return {
      data: extractJsonObjectFromText(streamed.content),
      usage: streamed.usage,
    };
  }

  const timeoutSec = Math.max(10, Math.ceil(settings.timeoutMs / 1000));
  return withIsolatedAgyDir(async (dir, settingsPath) => {
    const schemaPath = join(dir, "schema.json");
    await writeFile(schemaPath, JSON.stringify(input.schema), "utf-8");

    const args = [
      "--model", input.model,
      "--disable-slash-commands",
      "--settings", settingsPath,
      "--output-format", "json",
      "--json-schema", schemaPath,
      "--print-timeout", `${timeoutSec}s`,
      "--no-server",
      `--print=${input.prompt}`,
    ];

    const { stdout, stderr, exitCode } = await spawnAgyProcess(settings.command, args, {
      cwd: dir,
      timeoutMs: settings.timeoutMs + 10_000,
      signal: input.signal,
    });

    const trimmedOut = stdout.trim();
    let envelope: AgyRawResultEnvelope | undefined;
    if (trimmedOut) {
      // Parse the last JSON line in case diagnostics leaked to stdout.
      const lines = trimmedOut.split("\n").map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i]!) as AgyRawResultEnvelope;
          if (parsed && typeof parsed === "object" && "status" in parsed) {
            envelope = parsed;
            break;
          }
        } catch {
          // continue
        }
      }
    }

    if (!envelope) {
      const detail = stripAnsi(stderr || stdout).trim() || `exit code ${exitCode}`;
      throw new Error(`agy CLI returned invalid JSON envelope (${detail})`);
    }
    if (envelope.status !== "SUCCESS") {
      throw new Error(`agy CLI failed (${envelope.status ?? "ERROR"}): ${envelope.error || stripAnsi(stderr).trim() || "unknown error"}`);
    }

    const usage = normalizeAgyUsage(envelope.usage);
    if (envelope.structured_output && typeof envelope.structured_output === "object" && !Array.isArray(envelope.structured_output)) {
      return { data: envelope.structured_output as Record<string, unknown>, usage };
    }
    if (typeof envelope.response === "string" && envelope.response.trim().length > 0) {
      return { data: extractJsonObjectFromText(envelope.response), usage };
    }
    throw new Error("agy CLI succeeded without structured_output or JSON response");
  });
}

/** Run a Pi Model + Context request through `agy` CLI and populate an AssistantMessage. */
export async function executeAgyPiTurn<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  output: AssistantMessage,
  options?: {
    readonly toolChoice?: unknown;
    readonly signal?: AbortSignal;
    readonly onTextDelta?: (delta: string) => void;
  },
): Promise<void> {
  const settings = agyModelSettings(model);
  const tools = context.tools ?? [];
  const disallowTools = options?.toolChoice === "none"
    || (options?.toolChoice && typeof options.toolChoice === "object" && "type" in options.toolChoice && (options.toolChoice as { type?: string }).type === "none");

  if (tools.length === 0 || disallowTools) {
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
    if (context.systemPrompt?.trim()) {
      messages.push({ role: "system", content: context.systemPrompt });
    }
    for (const msg of context.messages) {
      if (msg.role === "user") {
        messages.push({ role: "user", content: serializePiContent(msg.content) });
      } else if (msg.role === "assistant") {
        messages.push({ role: "assistant", content: serializePiContent(msg.content) });
      } else if (msg.role === "toolResult") {
        messages.push({ role: "user", content: `[TOOL_RESULT name=${msg.toolName}]\n${serializePiContent(msg.content)}` });
      }
    }
    const streamed = await runAgyStreamChat({
      model: model.id,
      prompt: formatAgyChatPrompt(messages),
      settings,
      signal: options?.signal,
      onTextDelta: options?.onTextDelta,
    });
    output.content = [{ type: "text", text: streamed.content }];
    output.stopReason = "stop";
    output.usage = {
      input: Math.max(0, streamed.usage.promptTokens - streamed.usage.cacheReadTokens),
      output: streamed.usage.completionTokens,
      cacheRead: streamed.usage.cacheReadTokens,
      cacheWrite: 0,
      totalTokens: streamed.usage.totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    return;
  }

  const built = buildAgyToolPrompt(context, options?.toolChoice);
  const result = await runAgyStructuredRequest({
    model: model.id,
    prompt: built.prompt,
    schema: built.schema,
    settings,
    signal: options?.signal,
  });
  populateAgyToolAssistantMessage(output, result.data, built, result.usage);
}
