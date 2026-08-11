/** Path helpers for the user Codex home config (MCP / sandbox keys). */

export const MCP_CONFIG_EXAMPLE = `[mcp_servers.filesystem]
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
startup_timeout_sec = 45`;

export async function resolveCodexConfigPath(
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<string> {
  try {
    return await invoke<string>("codex_config_path");
  } catch {
    // Fallback for older shells / unit environments.
    return "%USERPROFILE%\\.codex\\config.toml";
  }
}
