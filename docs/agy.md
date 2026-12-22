# Antigravity CLI (`agy`) 渠道接入说明

InkOS 已内置独立的 `agy` 服务渠道，直接通过官方非交互命令行（`agy --input-format stream-json --output-format stream-json` / `agy --output-format json --json-schema`）调用你本机已登录的 Antigravity 账号配额（如 Google AI Pro 的 **Gemini 4 Neon**、**Gemini 4 Carbon**、**Gemini 4 Hydrogen**、Claude 等模型），无需配置单独的 API Key。

## 工作原理与安全隔离

- **纯模型后端隔离**：每次调用都会在独立临时空目录中运行，通过临时 `--settings` 禁止 `agy` 执行任何命令、读写文件、访问网页或调用 MCP 工具，同时启用 `--disable-slash-commands --no-server`，不会修改工作区文件，也不会干扰当前交互终端会话。
- **双路径适配**：
  - 普通对话与超长上下文走 `stdin` NDJSON（`--input-format stream-json --output-format stream-json`），无命令行长度限制并支持实时进度流。
  - 写作、大纲、审稿、状态结算等结构化工具调用自动通过 `--output-format json --json-schema` 返回严格校验的结构化参数，再桥接回 InkOS 原生 Pi 工具循环。
- **角色模型独立存储**：`agy` 的角色路由存放在 `novels/inkos.json` 的 `services[service="agy"].agy.modelOverrides` 中，与 `google` / `vllm` 完全隔离，互相切换不会串模型名。

## 前置条件

1. 本机已安装 `agy` CLI 且在 `PATH` 中。
2. 已完成登录：`agy login --status` 返回成功，且 `agy models` 可列出可用模型。

## 常用命令

以下命令在 `/Users/pengzhan/information-novle-harness/novels` 目录下执行：

```bash
# 1. 三步检测（模型列表 -> 真实对话 -> 结构化工具调用）
node ../packages/cli/dist/index.js config test-agy

# 2. 查看 agy 实时可用模型
node ../packages/cli/dist/index.js config list-models agy

# 3. 切换默认服务为 agy（可附带默认模型 slug）
node ../packages/cli/dist/index.js config use-service agy gemini-4-neon-medium

# 4. 为单个角色调整 agy 模型（自动写入 agy 独立角色表）
node ../packages/cli/dist/index.js config set-model writer gemini-4-neon-high
node ../packages/cli/dist/index.js config set-model auditor gemini-4-hydrogen-medium
node ../packages/cli/dist/index.js config show-models

# 5. 一键切回 Google API 或本地 vLLM
node ../packages/cli/dist/index.js config use-service google gemini-3-flash-preview
node ../packages/cli/dist/index.js config use-service vllm local-8b
```

## 默认角色分工（`novels/inkos.json`）

| 角色 | 默认模型 |
|---|---|
| `architect` | `gemini-4-neon-xhigh` |
| `planner` | `gemini-4-neon-high` |
| `writer` / `reviser` | `gemini-4-neon-medium` |
| `composer` / `auditor` / `state-validator` / `radar` | `gemini-4-hydrogen-medium` |

> 注意：`agy` 渠道会消耗你本机 Antigravity 账号的订阅配额（个人 Google AI Pro 为 5 小时 / 每周刷新，可用 `agy usage` 查看余量）。
