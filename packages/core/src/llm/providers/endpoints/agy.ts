import type { InkosEndpoint } from "../types.js";

/**
 * Antigravity CLI (`agy`) 本地订阅模型渠道。
 *
 * 通过调用本机已登录的 `agy` CLI 非交互模式（`--input-format stream-json` /
 * `--output-format json --json-schema`）执行对话与结构化工具调用，使用账号
 * 自身的 Antigravity 订阅配额（无需单独配置 Gemini Developer API Key）。
 */
export const AGY: InkosEndpoint = {
  id: "agy",
  label: "Antigravity CLI (agy)",
  group: "local",
  api: "openai-completions",
  // 逻辑本地占位地址；实际请求走本机 agy 子进程，不发起 HTTP 连接。
  baseUrl: "http://127.0.0.1/agy-cli",
  transportDefaults: { apiFormat: "chat", stream: false },
  models: [
    { id: "gemini-4-neon-xhigh", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-neon-high", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-neon-medium", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-neon-low", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-carbon-high", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-carbon-medium", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-carbon-low", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-hydrogen-xhigh", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-hydrogen-high", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-hydrogen-medium", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-4-hydrogen-low", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-helium-xhigh", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-helium-high", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-helium-medium", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-helium-low", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-pro-orchestrator-neon", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "gemini-pro-orchestrator", maxOutput: 65536, contextWindowTokens: 1_000_000, enabled: true },
    { id: "claude-opus-5-5-high", maxOutput: 64000, contextWindowTokens: 200_000, enabled: true },
    { id: "claude-opus-5-5-medium", maxOutput: 64000, contextWindowTokens: 200_000, enabled: true },
    { id: "claude-opus-5-5-low", maxOutput: 64000, contextWindowTokens: 200_000, enabled: true },
    { id: "claude-sonnet-5-5-high", maxOutput: 64000, contextWindowTokens: 200_000, enabled: true },
    { id: "claude-sonnet-5-5-medium", maxOutput: 64000, contextWindowTokens: 200_000, enabled: true },
    { id: "claude-sonnet-5-5-low", maxOutput: 64000, contextWindowTokens: 200_000, enabled: true },
  ],
};
