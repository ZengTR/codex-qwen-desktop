# Codex (Qwen) Desktop Shell



Tauri 2 + Vite + React UI that talks to the local Qwen-adapted Codex binary via `codex app-server` (stdio JSON-RPC).



## Prerequisites



1. Release Codex CLI (already built if present):



```bat

cd /d D:\workspace\codex\codex-rs

set RUSTUP_HOME=D:\dev\rustup

set CARGO_HOME=D:\dev\cargo

cargo build --release -p codex-cli

```



2. Environment:



```bat

set DASHSCOPE_API_KEY=sk-your-key

REM optional override:

REM set CODEX_BIN=D:\workspace\codex\codex-rs\target\release\codex.exe

REM Proxy: start-desktop.bat defaults HTTP(S)_PROXY to http://127.0.0.1:7890

REM (local VPN). Override the URL if needed, or disable when VPN is off:

REM set CODEX_NO_PROXY=1

REM set HTTP_PROXY=http://127.0.0.1:7890

REM set HTTPS_PROXY=http://127.0.0.1:7890

```



3. Node 20+ / Rust / WebView2 / VS Build Tools (MSVC).



## Dev



```bat

cd /d D:\workspace\codex\desktop-shell

npm install

npm run tauri dev

```



Or use [`start-desktop.bat`](start-desktop.bat).



## Features



- Session list (`thread/list`, resume, new thread)

- **Chat history persistence** via Codex app-server rollouts: resume restores `thread.turns`; last session is restored on startup

- Streaming chat (`turn/start` + `item/agentMessage/delta`)

- **Edit & resend user messages**: click a `user` bubble (when idle) to edit inline → **重新发送** truncates the UI transcript after that message and reuses the normal send / plan-then-execute / `/review` path. **取消** or `Esc` exits without changes. Disabled while a turn or plan run is busy.

- **Phase 2 — plan then execute** (default on): planner model `qwen3.8-max` emits a structured JSON plan; UI Confirm / Edit / Cancel / Retry. Toggle **规划后执行** in the composer. `/review` skips planning.

- **Phase 3 — step-by-step execution**: after Confirm, each plan step runs as its own `turn/start`. On completion, file/diff paths and outcome are recorded into the next step’s prompt. Failures pause with **Retry step / Skip / Replan / Abort**; optional `git checkout` rollback is suggested only (copy command — never auto-run). Progress shows on the plan card (e.g. Step 2/5). With **规划后执行** off, sends stay a single direct turn.

- **Phase 4 — self-review before advancing**: after each step turn completes, a dedicated review `turn/start` asks for JSON `{ ok, issues[{severity: hard|soft, …}], summary }` (no file edits). **Pass** auto-continues; **soft** pauses with **Continue / Fix / Abort**; **hard** (or parse failure) pauses with **Fix / Override / Abort**. Fix re-runs the step with review feedback in the prompt. Step prompts also ask for a best-effort mid-turn self-check. Manual `/review` → `review/start` remains available when idle.

- **Phase 5 — toolchain / sandbox UX** (orchestration only; reuses Codex tools + `approvalPolicy: on-request`):

  - Stronger plan/step/review prompts: path + incremental diff output, build/test/lint/git guidance, dangerous-command blocklist hints (`toolchain.ts`).

  - Workspace probe (`probe_workspace`) detects `package.json` / `Cargo.toml` / etc. and suggests verify commands (npm/pnpm/yarn, cargo, pytest, go, mvn…).

  - After step pause or plan done: **验证建议** panel with Copy buttons and **Ask agent to run verify** (small verify turn; report feeds Fix/Retry context).

  - Approval modal: red warning + required checkbox for high-danger patterns (`rm -rf`, `curl|sh`, `git push --force`, hard reset, etc.). Never auto force-push or silent checkout.

  - Diff cards slightly more visible; rollback remains copy-only.

- Model presets (DashScope / `qwen` provider), verified IDs:

  - `qwen3.8-max` (planner default; there is no official `qwen3.8-plus`)

  - `qwen3.7-plus`

  - `kimi/kimi-k2.7-code`, `kimi/kimi-k3` (DashScope-hosted)

  - `glm-5.2`, `glm-5.1` (DashScope-hosted)

- **Phase 6 — multi-vendor UX**: presets expose backend metadata (DashScope vs native Moonshot/Zhipu). Live calls stay on DashScope Responses. Native options are **disabled** with tooltips (vendors are Chat Completions–only). `provider_key_status` detects `DASHSCOPE_API_KEY`, `MOONSHOT_API_KEY`, and `ZHIPU_API_KEY` / `ZHIPUAI_API_KEY` / `BIGMODEL_API_KEY`. See [`docs/PROVIDERS.md`](../docs/PROVIDERS.md).

- Workspace folder picker + recent workspaces

- Approval modal for command / file-change server requests

- `/review` → `review/start` (uncommitted changes or custom instructions)

- File diff cards from `turn/diff/updated` / fileChange items



## Sandbox (file writes)



Desktop-shell starts threads with `sandbox: "workspace-write"` and `approvalPolicy: "on-request"` so the agent can apply patches under the workspace. Resume upgrades legacy `read-only` threads via `thread/settings/update`.



Also set in `%USERPROFILE%\.codex\config.toml`:



```toml

sandbox_mode = "workspace-write"

approval_policy = "on-request"



[windows]

sandbox = "unelevated"

```



On Windows, if `[windows].sandbox` is unset/disabled, Codex forcibly downgrades `workspace-write` to `read-only`. Keep `unelevated` or `elevated`. After changing these keys, **restart desktop-shell** (or start a **new session**). The composer shows a sandbox chip (`可写` / `只读`).



## MCP (collaboration panel)



MCP is **optional** — Codex built-in tools (read/write/shell) work without it. For coding workflows, `~/.codex/config.toml` can preconfigure third-party MCP servers via `[mcp_servers.*]` (requires Node/`npx` on PATH).



Recommended defaults (already written into the local user config for this machine):



```toml

[mcp_servers.filesystem]

command = "npx"

args = [

  "-y",

  "@modelcontextprotocol/server-filesystem",

  "D:/workspace/codex",

  "C:/Users/Administrator/Desktop",

  "C:/Users/Administrator/Documents",

]

startup_timeout_sec = 45



[mcp_servers.memory]

command = "npx"

args = ["-y", "@modelcontextprotocol/server-memory"]

env = { MEMORY_FILE_PATH = "C:/Users/Administrator/.codex/memory.jsonl" }

startup_timeout_sec = 45

[mcp_servers.sequential-thinking]

command = "npx"

args = ["-y", "@modelcontextprotocol/server-sequential-thinking"]

startup_timeout_sec = 45

```



After editing `config.toml`, restart desktop-shell **or** in the collab panel click **重新加载 MCP** (calls `config/mcpServer/reload` + `mcpServerStatus/list`). Success looks like `MCP：已连接（N 服务 · M 工具）`. If the panel still shows `MCP：未配置`, open config and confirm the `[mcp_servers.*]` tables exist, then reload again.



## Notes



- This is **not** the Microsoft Store Codex app; it uses your local Qwen fork.

- API keys stay in process env only (`DASHSCOPE_API_KEY` required; native keys optional for detection / future use).

- Codex only speaks the OpenAI **Responses** wire API. Presets assume DashScope hosts the listed model IDs on `/compatible-mode/v1/responses`.

- Phase 2–6 are UI orchestration only over app-server RPC (plus `probe_workspace` / `provider_key_status` Tauri helpers); no `codex.exe` rebuild required for Phase 6 (no new Rust built-in providers).

- **Limitation (Phase 4):** Codex often applies patches (`apply_patch`) during the step turn, so this is a **post-step gate before the next step**, not a true pre-write hold. Mid-turn “propose but wait” instructions are unreliable; the durable gate is the review turn + Fix loop.

- **Limitation (Phase 5):** No second sandbox runtime and no Rust shell whitelist. Dangerous-command detection is heuristic UI on approval requests; the agent may still propose risky commands. Verify suggestions are heuristics from workspace markers — they are not guaranteed to match every monorepo script name. Build/test errors are captured when the agent (or verify turn) runs them via Codex shell, not by a separate desktop executor.

- **Limitation (edit & resend):** App-server has no edit-message / truncate-history RPC. The desktop UI truncates its local transcript and starts a new `turn/start` (or plan / `review/start`) on the **same thread**. Server-side rollout history may still contain the old turns, so the model can still see prior assistant/tool context unless you start a fresh session.


