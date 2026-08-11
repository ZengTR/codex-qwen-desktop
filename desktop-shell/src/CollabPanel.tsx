import { memo, useState } from "react";
import {
  COLLAB_ROLES,
  WORKFLOW_NODES,
  phaseLabelZh,
  workflowNodeIndex,
  type CollabRoleId,
  type OrchestratorPipeline,
} from "./orchestratorTypes";
import { mcpStatusLine, type McpInventory } from "./mcpStatus";

const COLLAPSED_KEY = "codex-desktop-collab-panel-collapsed";

type Props = {
  mcp: McpInventory;
  pipeline: OrchestratorPipeline | null;
  onRefreshMcp: () => void;
  mcpRefreshing?: boolean;
  onOpenMcpConfig?: () => void;
  selectedRole?: CollabRoleId | null;
  onSelectRole?: (role: CollabRoleId) => void;
  onStubRetry?: () => void;
};

function roleStatusClass(status: string, selected: boolean): string {
  return `collab-role status-${status}${selected ? " is-selected" : ""}`;
}

function loadCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function saveCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* ignore quota / private mode */
  }
}

export const CollabPanel = memo(function CollabPanel({
  mcp,
  pipeline,
  onRefreshMcp,
  mcpRefreshing,
  onOpenMcpConfig,
  selectedRole,
  onSelectRole,
  onStubRetry,
}: Props) {
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const phase = pipeline?.phase ?? "idle";
  const activeIdx = workflowNodeIndex(phase);
  const statusNote =
    pipeline?.statusNote ??
    "本地 Orchestrator 待命。执行层仍为 Codex CLI；协作层负责任务编排。";
  const recent = (pipeline?.messages ?? []).slice(-3);
  const canStubRetry =
    Boolean(onStubRetry) &&
    (phase === "done" || phase === "error" || phase === "rework");

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      saveCollapsed(next);
      return next;
    });
  };

  return (
    <div
      className={`collab-panel${collapsed ? " is-collapsed" : ""}`}
      aria-label="多模型协作编排"
    >
      {!collapsed && (
        <div id="collab-panel-body" className="collab-panel-content">
          <div className="collab-panel-head">
            <div className="collab-panel-title">
              <span className="collab-kicker">Orchestrator</span>
              <strong>协作分配</strong>
            </div>
            <div className="collab-panel-actions">
              {canStubRetry && (
                <button
                  type="button"
                  className="collab-stub-retry"
                  onClick={onStubRetry}
                  title="脚手架：标记返工并回到实现节点（不会撤销文件改动）"
                >
                  返工/重试
                </button>
              )}
              <div
                className={`collab-mcp ${mcp.state}`}
                title={mcp.error ?? mcp.detail}
              >
                <span className="collab-mcp-dot" aria-hidden="true" />
                <span className="collab-mcp-line">{mcpStatusLine(mcp)}</span>
                <button
                  type="button"
                  className="collab-mcp-refresh"
                  onClick={onRefreshMcp}
                  disabled={mcpRefreshing}
                  title="重新检查 MCP"
                >
                  {mcpRefreshing ? "…" : "刷新"}
                </button>
              </div>
            </div>
          </div>

          <div className="collab-panel-body">
            {mcp.state === "ok" && mcp.detail && (
              <div className="collab-mcp-detail">{mcp.detail}</div>
            )}
            {(mcp.state === "empty" || mcp.state === "error") && (
              <div className="collab-mcp-help warn">
                <div className="collab-mcp-detail warn">
                  {mcp.detail}
                  {mcp.error ? `（${mcp.error}）` : ""}
                </div>
                {mcp.setupHelp && (
                  <pre className="collab-mcp-setup">{mcp.setupHelp}</pre>
                )}
                <div className="collab-mcp-help-actions">
                  {onOpenMcpConfig && (
                    <button
                      type="button"
                      className="collab-mcp-open-config"
                      onClick={onOpenMcpConfig}
                    >
                      打开 config.toml
                    </button>
                  )}
                  <button
                    type="button"
                    className="collab-mcp-refresh"
                    onClick={onRefreshMcp}
                    disabled={mcpRefreshing}
                  >
                    {mcpRefreshing ? "重新加载中…" : "重新加载 MCP"}
                  </button>
                </div>
              </div>
            )}

            <ol className="collab-workflow" aria-label="工作流状态机">
              {WORKFLOW_NODES.filter((n) => n.id !== "rework").map((node, i) => {
                const state =
                  activeIdx < 0
                    ? "idle"
                    : i < activeIdx
                      ? "done"
                      : i === activeIdx
                        ? "active"
                        : "pending";
                return (
                  <li key={node.id} className={`collab-wf-node ${state}`}>
                    <span className="collab-wf-dot" aria-hidden="true" />
                    <span className="collab-wf-label">{node.labelZh}</span>
                  </li>
                );
              })}
            </ol>

            <div className="collab-status-strip" data-phase={phase}>
              <span className="collab-phase">
                状态 · {phaseLabelZh(phase)}
                <code className="collab-phase-code">{phase}</code>
                {pipeline && pipeline.retryCount > 0 && (
                  <span className="collab-retry">重试 {pipeline.retryCount}</span>
                )}
              </span>
              <span className="collab-status-note">{statusNote}</span>
            </div>

            <div className="collab-roles" role="list">
              {(pipeline?.roles ??
                COLLAB_ROLES.map((r) => ({
                  role: r.id,
                  labelZh: r.labelZh,
                  labelEn: r.labelEn,
                  modelId: "—",
                  modelLabel: "待分配",
                  reason: r.blurb,
                  executesViaCli: r.id === "coder",
                  status: "pending" as const,
                }))).map((r) => {
                const selected = selectedRole === r.role;
                return (
                  <button
                    key={r.role}
                    type="button"
                    className={roleStatusClass(r.status, selected)}
                    role="listitem"
                    title={r.reason}
                    onClick={() => onSelectRole?.(r.role)}
                  >
                    <div className="collab-role-name">
                      <span className="collab-role-zh">{r.labelZh}</span>
                      <span className="collab-role-en">{r.labelEn}</span>
                    </div>
                    <div className="collab-role-model">{r.modelLabel}</div>
                    <div className="collab-role-meta">
                      {r.executesViaCli ? (
                        <span className="tag cli">Codex CLI</span>
                      ) : (
                        <span className="tag scaffold">脚手架</span>
                      )}
                      <span className={`tag st-${r.status}`}>
                        {r.status === "active"
                          ? "进行中"
                          : r.status === "done"
                            ? "完成"
                            : r.status === "scaffold"
                              ? "本地编排"
                              : "待命"}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {recent.length > 0 && (
              <ul className="collab-msg-log" aria-label="编排消息">
                {recent.map((m) => (
                  <li key={m.id}>
                    <span className="collab-msg-from">{m.from}</span>
                    <span className="collab-msg-body">{m.body}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <button
        type="button"
        className="collab-collapse-toggle"
        onClick={toggleCollapsed}
        aria-expanded={!collapsed}
        aria-controls="collab-panel-body"
        title={collapsed ? "展开协作分配" : "折叠协作分配"}
      >
        <span className="collab-collapse-label">
          {collapsed ? "展开" : "折叠"}
        </span>
        {collapsed && (
          <span className="collab-collapsed-phase">{phaseLabelZh(phase)}</span>
        )}
        <span className="collab-collapse-chevron" aria-hidden="true">
          {collapsed ? "▾" : "▴"}
        </span>
      </button>
    </div>
  );
});
