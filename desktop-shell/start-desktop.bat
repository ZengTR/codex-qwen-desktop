@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

if not defined DASHSCOPE_API_KEY (
  echo DASHSCOPE_API_KEY is not set.
  echo Set a User environment variable, then reopen this shortcut:
  echo   setx DASHSCOPE_API_KEY sk-your-key
  echo Optional native keys ^(detection only; Responses path still DashScope^):
  echo   MOONSHOT_API_KEY / ZHIPU_API_KEY / ZHIPUAI_API_KEY / BIGMODEL_API_KEY
  pause
  exit /b 1
)

if not defined RUSTUP_HOME set RUSTUP_HOME=D:\dev\rustup
if not defined CARGO_HOME set CARGO_HOME=D:\dev\cargo
REM uv/uvx required by qwen-mm-plugins MCP servers (command = "uvx")
if exist "D:\dev\uv\uvx.exe" set "PATH=D:\dev\uv;%PATH%"
set PATH=%CARGO_HOME%\bin;%RUSTUP_HOME%\toolchains\1.95.0-x86_64-pc-windows-msvc\bin;%PATH%
where uvx >nul 2>&1 && echo uvx=OK || echo WARN: uvx not on PATH — qwen-mm-plugins MCP will not start

if not defined CODEX_BIN (
  if exist "%~dp0..\codex-rs\target\release\codex.exe" (
    set CODEX_BIN=%~dp0..\codex-rs\target\release\codex.exe
  )
)

echo CODEX_BIN=%CODEX_BIN%

REM Default: route through local VPN proxy (Clash/V2Ray etc. on 7890) so
REM foreign / international endpoints stay fast. Opt out when VPN is off:
REM   set CODEX_NO_PROXY=1
REM Note: Windows env names are case-insensitive - do NOT also set http_proxy=
REM after HTTP_PROXY= or an empty lowercase assignment clears the same var.
if /I "!CODEX_NO_PROXY!"=="1" (
  set "HTTP_PROXY="
  set "HTTPS_PROXY="
  set "ALL_PROXY="
  echo Proxy env cleared for this launch ^(CODEX_NO_PROXY=1^).
) else (
  if "!HTTP_PROXY!"=="" set "HTTP_PROXY=http://127.0.0.1:7890"
  if "!HTTPS_PROXY!"=="" set "HTTPS_PROXY=http://127.0.0.1:7890"
  if "!ALL_PROXY!"=="" set "ALL_PROXY=http://127.0.0.1:7890"
  echo HTTP_PROXY=!HTTP_PROXY!
  echo HTTPS_PROXY=!HTTPS_PROXY!
  echo ALL_PROXY=!ALL_PROXY!
)

call npm run tauri dev
endlocal
