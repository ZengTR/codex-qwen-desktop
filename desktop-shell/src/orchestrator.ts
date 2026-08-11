/**
 * Local Orchestrator scaffold: dynamic model pick per role, planned pipeline,
 * quality-loop placeholders. Execution stays on Codex CLI (Coder path for stage 1).
 */

import { pickAutoModel, scoreDifficulty, type AutoPick } from "./autoModel";
import { MODEL_PRESETS } from "./providers";
import type { WorkspaceProbe } from "./toolchain";
import {
  COLLAB_ROLES,
  type AgentMessage,
  type CollabRoleId,
  type OrchestratorPhase,
  type OrchestratorPipeline,
  type RoleAssignment,
} from "./orchestratorTypes";

function presetLabel(id: string): string {
  return MODEL_PRESETS.find((p) => p.id === id)?.label ?? id;
}

function msg(
  from: AgentMessage["from"],
  to: AgentMessage["to"],
  kind: AgentMessage["kind"],
  body: string,
  phase: OrchestratorPhase,
): AgentMessage {
  return {
    id: `am-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    from,
    to,
    kind,
    body,
    phase,
    ts: Date.now(),
  };
}

/** Prefer stronger models for architecture/review; keep coder on Auto pick. */
function pickForRole(
  role: CollabRoleId,
  coderPick: AutoPick,
  userText: string,
  probe?: WorkspaceProbe | null,
): { modelId: string; modelLabel: string; reason: string } {
  const hard = pickAutoModel(userText, probe);
  const plannerId =
    MODEL_PRESETS.find((p) => p.role === "planner")?.id ?? hard.modelId;

  switch (role) {
    case "planner":
      return {
        modelId: plannerId,
        modelLabel: presetLabel(plannerId),
        reason: "规划角色优先强推理模型",
      };
    case "architect":
      return {
        modelId: hard.difficulty === "easy" ? coderPick.modelId : plannerId,
        modelLabel: presetLabel(
          hard.difficulty === "easy" ? coderPick.modelId : plannerId,
        ),
        reason:
          hard.difficulty === "easy"
            ? "任务较轻，架构与编码共用模型"
            : "架构角色使用强模型",
      };
    case "coder":
      return {
        modelId: coderPick.modelId,
        modelLabel: coderPick.label,
        reason: `编码执行：${coderPick.reason}`,
      };
    case "reviewer":
      return {
        modelId: plannerId,
        modelLabel: presetLabel(plannerId),
        reason: "审查角色偏好独立强模型（脚手架）",
      };
    case "tester":
      return {
        modelId: coderPick.modelId,
        modelLabel: coderPick.label,
        reason: "测试建议与编码模型对齐（脚手架）",
      };
  }
}

function mapRolesForPhase(
  roles: RoleAssignment[],
  phase: OrchestratorPhase,
): RoleAssignment[] {
  return roles.map((r) => {
    if (phase === "analyzing" || phase === "planning") {
      if (r.role === "planner" || r.role === "architect") {
        return {
          ...r,
          status: (r.executesViaCli ? "pending" : "active") as RoleAssignment["status"],
        };
      }
      if (r.role === "coder") return { ...r, status: "pending" as const };
      return { ...r, status: "scaffold" as const };
    }
    if (phase === "coding") {
      if (r.role === "planner" || r.role === "architect") {
        return { ...r, status: "done" as const };
      }
      if (r.role === "coder") return { ...r, status: "active" as const };
      return { ...r, status: "scaffold" as const };
    }
    if (phase === "reviewing") {
      if (r.role === "coder") return { ...r, status: "done" as const };
      if (r.role === "reviewer") return { ...r, status: "active" as const };
      if (r.role === "planner" || r.role === "architect") {
        return { ...r, status: "done" as const };
      }
      return { ...r, status: "scaffold" as const };
    }
    if (phase === "testing") {
      if (r.role === "tester") return { ...r, status: "active" as const };
      if (r.role === "reviewer" || r.role === "coder") {
        return { ...r, status: "done" as const };
      }
      if (r.role === "planner" || r.role === "architect") {
        return { ...r, status: "done" as const };
      }
      return { ...r, status: "scaffold" as const };
    }
    if (phase === "done") {
      return {
        ...r,
        status: (r.executesViaCli ? "done" : "scaffold") as RoleAssignment["status"],
      };
    }
    if (phase === "rework" || phase === "error") {
      if (r.status === "active") return { ...r, status: "pending" as const };
      return r;
    }
    return { ...r, status: "pending" as const };
  });
}

function defaultNote(phase: OrchestratorPhase): string {
  switch (phase) {
    case "analyzing":
      return "本地 Orchestrator 正在分析任务难度与上下文…";
    case "planning":
      return "本地 Orchestrator 正在分配角色与模型…";
    case "coding":
      return "正在以「编码」角色启动 Codex CLI 回合…";
    case "reviewing":
      return "编码回合结束；审查角色为脚手架（未单独发起回合）";
    case "testing":
      return "测试角色为脚手架（未单独发起回合）";
    case "done":
      return "本轮协作流水线结束（审查/测试仍为脚手架）";
    case "rework":
      return "进入返工节点（脚手架：可重试编码回合）";
    case "error":
      return "协作执行出错";
    case "idle":
      return "等待任务";
  }
}

/** Build a planned multi-role pipeline for a user task (no framework deps). */
export function planCollabPipeline(
  task: string,
  probe?: WorkspaceProbe | null,
): OrchestratorPipeline {
  const { difficulty, score } = scoreDifficulty(task, probe);
  const coderPick = pickAutoModel(task, probe);
  const difficultyLabel =
    difficulty === "hard" ? "高" : difficulty === "medium" ? "中" : "低";

  const roles: RoleAssignment[] = COLLAB_ROLES.map((meta) => {
    const pick = pickForRole(meta.id, coderPick, task, probe);
    const executesViaCli = meta.id === "coder";
    return {
      role: meta.id,
      labelZh: meta.labelZh,
      labelEn: meta.labelEn,
      modelId: pick.modelId,
      modelLabel: pick.modelLabel,
      reason: pick.reason,
      executesViaCli,
      status: executesViaCli ? "pending" : "scaffold",
    };
  });

  return {
    task,
    difficulty,
    difficultyReason: `难度${difficultyLabel}（分 ${score}）`,
    roles,
    phase: "idle",
    statusNote:
      "协作层已规划流水线。执行仍走 Codex CLI；阶段 1 仅启动「编码」回合。",
    createdAt: Date.now(),
    messages: [
      msg(
        "orchestrator",
        "broadcast",
        "status",
        `已规划五角色流水线 · ${difficultyLabel}难度`,
        "idle",
      ),
    ],
    retryCount: 0,
  };
}

export function withOrchestratorPhase(
  pipeline: OrchestratorPipeline,
  phase: OrchestratorPhase,
  statusNote?: string,
): OrchestratorPipeline {
  const note = statusNote ?? defaultNote(phase);
  const nextMsg = msg("orchestrator", "broadcast", "status", note, phase);
  return {
    ...pipeline,
    phase,
    roles: mapRolesForPhase(pipeline.roles, phase),
    statusNote: note,
    messages: [...(pipeline.messages ?? []), nextMsg].slice(-24),
  };
}

/** Stub: mark rework then jump back toward coding (UI-only until caller restarts turn). */
export function stubRollbackToCoding(
  pipeline: OrchestratorPipeline,
): OrchestratorPipeline {
  const rolled = withOrchestratorPhase(
    pipeline,
    "rework",
    "返工：回滚到实现节点（脚手架，未撤销文件改动）",
  );
  return withOrchestratorPhase(
    {
      ...rolled,
      retryCount: pipeline.retryCount + 1,
    },
    "coding",
    `重试 #${pipeline.retryCount + 1}：准备再次启动编码回合（需重新发送任务）`,
  );
}

/** Stub retry hook — increments counter and sets rework→coding reflection. */
export function stubRetryPipeline(
  pipeline: OrchestratorPipeline,
): OrchestratorPipeline {
  return stubRollbackToCoding(pipeline);
}

/** Prompt prefix so the CLI turn is clearly labeled as Coder path. */
export function coderTurnPrompt(task: string, pipeline: OrchestratorPipeline): string {
  const coder = pipeline.roles.find((r) => r.role === "coder");
  const lines = [
    "【协作模式 · 编码角色】",
    "你是多角色协作流水线中的 Coder。执行层为 Codex CLI；规划/架构/审查/测试由本地 Orchestrator 编排（部分步骤为脚手架）。",
    `任务难度：${pipeline.difficultyReason}`,
    coder
      ? `本角色模型：${coder.modelLabel}（${coder.modelId}）`
      : "",
    "请直接完成下列用户任务：",
    "",
    task,
  ];
  return lines.filter(Boolean).join("\n");
}
