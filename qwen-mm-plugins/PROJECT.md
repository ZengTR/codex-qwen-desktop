# Qwen-MM-Plugins (vendored)

Live tree for this Codex workspace (same project as `desktop-shell` / `codex-rs`).

| Path | Role |
|------|------|
| `D:\workspace\codex\qwen-mm-plugins` | Canonical source + marketplace |
| `D:\dev\qwen-mm-plugins` | Directory junction → same tree (keeps existing `uvx` / MCP `--from` paths) |
| `%USERPROFILE%\.codex\config.toml` | `[marketplaces.qwen-mm-plugins]` → workspace path; core + api `enabled = true` |

Enabled plugins:

- **qwen-mm-plugins-core** — local read / visualize / crop
- **qwen-mm-plugins-api** — DashScope VL / Omni / ASR tools

Upstream: https://github.com/QwenLM/Qwen-MM-Plugins

After editing MCP entrypoints, sync cache copies under
`%USERPROFILE%\.codex\plugins\cache\qwen-mm-plugins\...\1.0.0\.mcp.json`
(no UTF-8 BOM) and click **重新加载 MCP** in the collab panel.
