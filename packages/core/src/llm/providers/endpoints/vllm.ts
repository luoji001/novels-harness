import type { InkosEndpoint } from "../types.js";

export const VLLM: InkosEndpoint = {
  id: "vllm",
  label: "vLLM (本地)",
  group: "local",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:18081/v1",
  transportDefaults: { apiFormat: "chat", stream: false },
  // Only the deployment knows the names supplied via --served-model-name.
  models: [],
};
