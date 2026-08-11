# Multi-vendor providers (Phase 6)



Codex in this fork speaks **Responses only** (`wire_api = "responses"`). Chat Completions (`wire_api = "chat"`) was removed upstream.



## Live path (shipped)



| Backend | Codex provider id | Env key | Base URL (default) | Models in desktop-shell |
|---------|-------------------|---------|--------------------|-------------------------|
| DashScope (Alibaba Model Studio) | `qwen` | `DASHSCOPE_API_KEY` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | Qwen, Kimi, GLM presets |



Optional: `DASHSCOPE_BASE_URL` for intl / regional endpoints.



Kimi and GLM presets use **DashScope-hosted** model IDs (e.g. `kimi/kimi-k3`, `glm-5.2`) on the same `qwen` provider — not Moonshot or Zhipu native endpoints.



## Native vendors (deferred)



Research (2026): official Moonshot / Kimi and Zhipu / BigModel / Z.AI docs expose **OpenAI-compatible Chat Completions** (and Zhipu also Anthropic Messages). They do **not** document a Responses (`/v1/responses`) endpoint that Codex can call.



| Vendor | Typical env keys | Typical base URL | Wire Codex needs | Status |
|--------|------------------|------------------|------------------|--------|
| Moonshot / Kimi | `MOONSHOT_API_KEY` | `https://api.moonshot.cn/v1` or `https://api.moonshot.ai/v1` | Responses | **Deferred** — Chat Completions only |
| Zhipu / BigModel / Z.AI | `ZHIPU_API_KEY` / `ZHIPUAI_API_KEY` / `BIGMODEL_API_KEY` | `https://open.bigmodel.cn/api/paas/v4` or `https://api.z.ai/api/paas/v4` | Responses | **Deferred** — Chat Completions only |



**Not done (on purpose):** a Chat Completions bridge inside `codex-core`. That would be a large rewrite. Prefer waiting for vendor Responses support, or keep using DashScope-hosted IDs.



### Future config stubs (do not enable yet)



If a vendor later exposes Responses-compatible `/v1/responses`, you could add a custom provider (non-reserved id) in `~/.codex/config.toml`:



```toml
# EXAMPLE ONLY — will fail today (no /v1/responses on these hosts).
# Prefer DashScope-hosted kimi/* and glm-* via model_provider = "qwen".

# [model_providers.moonshot_custom]
# name = "Moonshot (experimental)"
# base_url = "https://api.moonshot.cn/v1"
# env_key = "MOONSHOT_API_KEY"
# wire_api = "responses"

# [model_providers.zhipu_custom]
# name = "Zhipu (experimental)"
# base_url = "https://open.bigmodel.cn/api/paas/v4"
# env_key = "ZHIPU_API_KEY"
# wire_api = "responses"
```



Built-in reserved provider ids remain: `openai`, `qwen`, `amazon-bedrock`, `ollama`, `lmstudio`. Native Moonshot/Zhipu are **not** registered as built-ins until a working Responses path exists.



## Desktop-shell UX



- Presets show **backend: DashScope** (or a backend selector for Kimi/GLM with native options **disabled** + tooltip).
- `provider_key_status` reports `dashscope` / `moonshot` / `zhipu` key presence.
- If a native key is set but the model is Kimi/GLM, an info banner explains native is deferred and DashScope is used.
- Child `codex app-server` receives DashScope + native env vars when present (native unused by presets).



See also [`QWEN.md`](QWEN.md) and [`../desktop-shell/README.md`](../desktop-shell/README.md).
