# InkOS 本地 vLLM：8B 模型

`novels/inkos.json` 中的 `vllm` 是待部署的独立服务。保存配置不会下载模型、启动推理、切换默认服务或发布作品。以下命令使用本仓库编译的 CLI，避免误用全局安装的版本。

## 1. 对齐服务端

预设地址为 `http://127.0.0.1:18081/v1`，服务名 `vllm`，模型 ID `local-8b`。使用非流式 Chat Completions。模型必须能返回原生 `tool_calls`，只会输出 JSON 文本不能完成写作工具提交。

若在已安装 vLLM 的推理机上部署，可参考以下模板。先按实际模型和 vLLM 版本替换两个占位符，确认权重、显存、上下文长度和聊天模板支持工具调用。解析器由模型家族和模板决定，不能只看参数量选择。

```bash
vllm serve <本地模型路径> \
  --host 127.0.0.1 --port 18081 \
  --served-model-name local-8b --max-model-len 32768 \
  --enable-auto-tool-choice --tool-call-parser <匹配模型的解析器>
```

若服务跑在另一台机器，`127.0.0.1` 指的是 **InkOS 进程所在机器**。可以在本机使用已授权的端口转发，或显式关闭 `localOnly` 后填写受信任的服务地址。InkOS 只能约束自己的请求；本机端口后面是否转发到付费服务由部署方控制。

## 2. 先检测，不切换

从仓库根目录进入小说项目。若是新检出的源码，请先安装依赖并在仓库根目录执行 `pnpm build`。

```bash
cd novels
node ../packages/cli/dist/index.js --service vllm config show-models --json
node ../packages/cli/dist/index.js config list-models vllm --json
node ../packages/cli/dist/index.js config test-vllm
```

第一条只读配置。第二条请求模型目录。第三条按顺序验证模型 ID、服务返回的 `max_model_len`（若提供）、短对话和一次无副作用的 `inkos_probe(value=42)` 工具调用。检测禁用重试和备用模型；失败退出码为 1。总超时为 60 秒。可在 `config test-vllm` 前加 `--model <实际ID>` 单独测试其他角色模型。

| 现象 | 处理 |
| --- | --- |
| `models: ECONNREFUSED` | 检查服务是否启动、地址和端口是否正确。 |
| `not found in /models` | 使用模型目录中的精确 ID，或让服务端提供 `local-8b` 别名。 |
| `contextWindow ... > server max_model_len` | 下调项目上下文和最大输出预算，再测。 |
| `chat: true`，`tools: false` | 检查模型的聊天模板、自动工具选择和工具调用解析器。不要开始自动写章。 |

`ok: true` 只证明接口和最小工具协议可用，不代表长章质量、连续性或稳定性达标。正式连写前应在独立测试作品里检查单章生成、审稿和修订，不开启发布。

## 3. 切换与角色配置

```bash
# 检测通过后才执行：修改项目默认服务，不发模型请求
node ../packages/cli/dist/index.js config use-service vllm
node ../packages/cli/dist/index.js config show-models --json

# 需要恢复云端时单独执行；先确认 Google 凭据和费用
node ../packages/cli/dist/index.js config use-service google gemini-2.5-pro
```

也可以在项目仍用 Google 时，只在某次 CLI 调用前加 `--service vllm`；`scripts/auto-shuangwen.mjs` 同样接受该参数。已启动的守护进程持有启动时的配置，修改后需在安全时机手动重启。Studio 在「模型配置 → 本地 → vLLM」保存地址、模型目录、限额等，点击「测试对话与工具」验证；在「项目设置」同时填写默认服务 `vllm` 和模型 `local-8b`。已有会话可能保存了旧模型，请检查选择器。

vLLM 不加载顶层 Gemini 角色表。默认所有角色跟随本地模型；只有服务端实际提供多个模型时才需要单独配置。下例使用假设已部署并验证的 `review-8b`。配置写入 `llm.services` 中 `service: "vllm"` 的 `vllm.modelOverrides`，不影响 Google。

```bash
node ../packages/cli/dist/index.js --service vllm config set-model auditor review-8b
node ../packages/cli/dist/index.js --service vllm config remove-model auditor
```

## 4. 限额与隔离

- `contextWindow: 32768` 为输入与输出总窗口，`maxOutputTokens: 8192` 为每次请求的输出上限，应小于总窗口。两者是预设，按服务实际能力调整。超过估算窗口会拒绝请求，不会直接截掉正文。
- `maxRetries: 2` 表示瞬时故障最多再试两次，范围 `0–5`。这和写作工具结果校验、章节返工次数不同。
- `localOnly: true` 只允许回环地址，不走环境代理、不跟随重定向、不回退云端。当前服务为纯本地时，须明确切换项目服务才能恢复云端。短篇自动封面会跳过，独立图片生成会被拒绝。该限制针对推理和图片模型，不是整机断网；检索、通知、发布另行管理。
- 默认没有备用模型。仅在 `localOnly: false` 时可指定 `fallbackModel`；主模型最后一次请求仍返回 HTTP 429、502、503、504 时，在**同一端点**尝试该 ID 一次。不读取其他服务密钥，不重放已交付的工具操作。
- 本地免密时 API Key 留空。需要鉴权时，Studio 在 vLLM 服务页单独保存到项目 `.inkos/secrets.json`；CLI / daemon 可使用 `VLLM_API_KEY` 或该服务密钥。不要将实际密钥写入 `inkos.json`。通用 `INKOS_LLM_API_KEY`、请求头、代理与 Gemini 模型名不会自动带入 vLLM。
