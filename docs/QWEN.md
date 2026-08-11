# Codex + 通义千问（Qwen / DashScope）



本仓库是 [openai/codex](https://github.com/openai/codex) 源码克隆，**仅适配了 AI 调用层**：默认走 DashScope 的 OpenAI-compatible **Responses** API（`/v1/responses`），agent 工具循环仍用 Codex 原有实现。



## 主要改动



| 文件 | 改动 |

|------|------|

| `codex-rs/model-provider-info/src/lib.rs` | 内置 `qwen` provider |

| `codex-rs/config/src/config_toml.rs` | `qwen` 列入保留 provider id |

| `codex-rs/core/src/config/mod.rs` | 默认 `model_provider = qwen`，默认模型 `qwen3.8-max` |



## 环境变量



```bat

set DASHSCOPE_API_KEY=sk-你的密钥



REM 可选：国际站用 intl；默认是国内北京

REM set DASHSCOPE_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1

```



若 Rust 工具链装在 D 盘：



```bat

set RUSTUP_HOME=D:\dev\rustup

set CARGO_HOME=D:\dev\cargo

```



可选代理（例如本机 7890）：



```bat

set HTTP_PROXY=http://127.0.0.1:7890

set HTTPS_PROXY=http://127.0.0.1:7890

```



## 配置示例（`%USERPROFILE%\.codex\config.toml`）



也可复制 `docs/config.qwen.example.toml`：



```toml

model = "qwen3.8-max"

model_provider = "qwen"

```



## 已核实的 DashScope 模型 ID（2026）



| 预设标签 | API model id | 来源 |

|---------|--------------|------|

| Qwen 3.8 Max（规划默认） | `qwen3.8-max` | [QwenCloud text models](https://docs.qwencloud.com/developer-guides/getting-started/text-generation-models) / [Responses API](https://docs.qwencloud.com/api-reference/chat/openai-responses) — **无** `qwen3.8-plus`；3.8 仅有 Max |

| Qwen 3.7 Plus | `qwen3.7-plus` | 同上 |

| Kimi 2.7 Code | `kimi/kimi-k2.7-code` | [百炼 Kimi](https://help.aliyun.com/zh/model-studio/kimi-api-by-moonshot-ai)（QwenCloud 部署也可见无前缀 `kimi-k2.7-code`） |

| Kimi 3 | `kimi/kimi-k3` | 同上 |

| GLM 5.2 | `glm-5.2` | [百炼 GLM](https://help.aliyun.com/zh/model-studio/glm)（智谱供货路径另有 `ZHIPU/GLM-5.2`） |

| GLM 5.1 | `glm-5.1` | 同上 |



桌面壳预设均走内置 `qwen` / DashScope Responses。Kimi / GLM 也是百炼托管 ID，不是 Moonshot / 智谱原生站。



多厂商说明（Phase 6：原生路径为何延期、环境变量表）见 [`PROVIDERS.md`](PROVIDERS.md)。



## 图形壳（Tauri）Phase 2



仓库内 [`desktop-shell/`](../desktop-shell/) 是 Codex-like 桌面窗（Tauri 2 + React），通过 stdio 连接本机 `codex.exe app-server`。



**规划后执行（默认开启）**：普通发送先用 `qwen3.8-max` 产出结构化执行计划（文件 / 步骤 / 预期 / 验证），UI 展示计划卡片，用户 **Confirm / Edit / Cancel / Retry** 后，再用当前选中模型发起执行 turn。`/review` 跳过规划。



```bat

set DASHSCOPE_API_KEY=sk-你的密钥

set HTTP_PROXY=http://127.0.0.1:7890

set HTTPS_PROXY=http://127.0.0.1:7890

cd /d D:\workspace\codex\desktop-shell

start-desktop.bat

```



详见 [`desktop-shell/README.md`](../desktop-shell/README.md)。



## 编译与运行



需要 Rust + Visual Studio Build Tools（MSVC `link.exe`）：



```bat

cd D:\workspace\codex\codex-rs

cargo build --release -p codex-cli

target\release\codex.exe

```



## 说明



- Codex 已移除 Chat Completions `wire_api = "chat"`，必须用 DashScope **Responses** 兼容接口。

- 未改 VS Code；本分支是独立 Codex CLI 源码适配。

- Phase 2–6 桌面壳编排一般不需要为 UI alone 重编 `codex.exe`；仅当改了 Rust `model_info` / provider 默认值时才需要 release 重建。Phase 6 未注册原生 Moonshot/Zhipu 内置 provider（无可用 Responses 端点）。


