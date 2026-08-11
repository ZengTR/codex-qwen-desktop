/**
 * MCP availability via app-server `mcpServerStatus/list`.
 */

import { MCP_CONFIG_EXAMPLE } from "./codexConfig";

export type McpToolSummary = {
  name: string;
  count: number;
};

export type McpServerSummary = {
  name: string;
  toolCount: number;
  authStatus: string;
  ready: boolean;
};

export type McpInventory = {
  /** ok | empty | error | idle */
  state: "idle" | "loading" | "ok" | "empty" | "error";
  servers: McpServerSummary[];
  serverCount: number;
  toolCount: number;
  detail: string;
  /** Multi-line setup help when empty / error. */
  setupHelp?: string;
  error?: string;
  checkedAt?: number;
};

type RpcFn = <T = unknown>(method: string, params?: unknown) => Promise<T>;

type ListResponse = {
  data?: Array<{
    name?: string;
    tools?: Record<string, unknown> | unknown[];
    authStatus?: string;
    serverInfo?: unknown;
  }>;
  nextCursor?: string | null;
};

/** Auto re-check is skipped while inventory is newer than this. */
export const MCP_INVENTORY_FRESH_MS = 60_000;

export function emptyMcpInventory(): McpInventory {
  return {
    state: "idle",
    servers: [],
    serverCount: 0,
    toolCount: 0,
    detail: "尚未检查 MCP",
  };
}

/** True when a non-loading inventory was checked recently enough to skip auto-fetch. */
export function isMcpInventoryFresh(
  inv: McpInventory,
  now = Date.now(),
): boolean {
  if (inv.state === "idle" || inv.state === "loading") return false;
  if (inv.checkedAt == null) return false;
  return now - inv.checkedAt < MCP_INVENTORY_FRESH_MS;
}

function toolCountOf(tools: unknown): number {
  if (!tools) return 0;
  if (Array.isArray(tools)) return tools.length;
  if (typeof tools === "object") return Object.keys(tools as object).length;
  return 0;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
}

export function mcpSetupHelp(configPath?: string): string {
  const path = configPath?.trim() || "%USERPROFILE%\\.codex\\config.toml";
  return [
    `本机可在 ${path} 预配置 [mcp_servers.*]（filesystem / memory / sequential-thinking）。若仍显示未配置，请确认该文件含对应段后重启 desktop-shell，或点「重新加载 MCP」。`,
    "推荐默认（需已安装 Node/npx；按需调整路径）：",
    MCP_CONFIG_EXAMPLE,
    "说明：Codex 内置读/写/shell 不依赖 MCP；MCP 用于第三方扩展。首次 npx 拉取包可能较慢。",
  ].join("\n");
}

export async function fetchMcpInventory(
  rpc: RpcFn,
  opts?: {
    threadId?: string | null;
    configPath?: string;
    signal?: AbortSignal;
  },
): Promise<McpInventory> {
  const setupHelp = mcpSetupHelp(opts?.configPath);
  const signal = opts?.signal;
  try {
    throwIfAborted(signal);

    // Pick up edits to config.toml without a full app-server restart when possible.
    try {
      await rpc("config/mcpServer/reload", {});
    } catch {
      /* older servers / no-op */
    }

    throwIfAborted(signal);

    const res = await rpc<ListResponse>("mcpServerStatus/list", {
      detail: "toolsAndAuthOnly",
      threadId: opts?.threadId ?? null,
      cursor: null,
      limit: 100,
    });

    throwIfAborted(signal);

    const data = Array.isArray(res?.data) ? res.data : [];
    const servers: McpServerSummary[] = data.map((s) => {
      const tools = toolCountOf(s.tools);
      return {
        name: String(s.name ?? "unnamed"),
        toolCount: tools,
        authStatus: String(s.authStatus ?? "unknown"),
        ready: tools > 0 || s.serverInfo != null,
      };
    });
    const serverCount = servers.length;
    const toolCount = servers.reduce((n, s) => n + s.toolCount, 0);

    if (serverCount === 0) {
      return {
        state: "empty",
        servers: [],
        serverCount: 0,
        toolCount: 0,
        detail: "未配置 MCP 服务器",
        setupHelp,
        checkedAt: Date.now(),
      };
    }

    const names = servers
      .map((s) => `${s.name}（${s.toolCount} 工具）`)
      .join("、");
    const hasMm = servers.some((s) =>
      String(s.name).includes("qwen-mm-plugins"),
    );
    const mmHint = hasMm
      ? ""
      : " · 未看到 qwen-mm-plugins-*（需本机 uvx，见 start-desktop / D:\\dev\\uv）";

    return {
      state: "ok",
      servers,
      serverCount,
      toolCount,
      detail: `${names}${mmHint}`,
      checkedAt: Date.now(),
    };
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof DOMException && err.name === "AbortError")
    ) {
      throw err instanceof DOMException
        ? err
        : new DOMException("Aborted", "AbortError");
    }
    return {
      state: "error",
      servers: [],
      serverCount: 0,
      toolCount: 0,
      detail: "MCP 状态查询失败",
      setupHelp,
      error: String(err),
      checkedAt: Date.now(),
    };
  }
}

/** Compact status line for the collab UI (Chinese). */
export function mcpStatusLine(inv: McpInventory): string {
  switch (inv.state) {
    case "idle":
      return "MCP：未检查";
    case "loading":
      return "MCP：检查中";
    case "ok":
      return `MCP：已连接（${inv.serverCount} 服务 · ${inv.toolCount} 工具）`;
    case "empty":
      return "MCP：未配置";
    case "error":
      return "MCP：检查失败";
  }
}
