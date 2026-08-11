/**
 * Lightweight collaboration-layer types (inspired by CrewAI roles + LangGraph states).
 * Custom protocol — no AutoGen / CrewAI / LangGraph / A2A SDKs.
 */

import type { Difficulty } from "./autoModel";

/** Collaboration roles (CrewAI-inspired display + routing). */
export type CollabRoleId =
  | "planner"
  | "architect"
  | "coder"
  | "reviewer"
  | "tester";

/**
 * LangGraph-inspired workflow nodes for the local Orchestrator state machine.
 * UI timeline: 分析 → 规划 → 实现 → 审查 → 测试 → 完成 / 返工
 */
export type OrchestratorPhase =
  | "idle"
  | "analyzing"
  | "planning"
  | "coding"
  | "reviewing"
  | "testing"
  | "done"
  | "rework"
  | "error";

/** A2A-inspired light message shape (custom, not the A2A SDK). */
export type AgentMessage = {
  id: string;
  from: CollabRoleId | "orchestrator" | "user";
  to: CollabRoleId | "orchestrator" | "broadcast";
  kind: "task" | "status" | "result" | "handoff" | "error";
  body: string;
  phase: OrchestratorPhase;
  ts: number;
};

export type RoleAssignment = {
  role: CollabRoleId;
  labelZh: string;
  labelEn: string;
  modelId: string;
  modelLabel: string;
  reason: string;
  /** Whether this step runs a real Codex turn in stage 1 */
  executesViaCli: boolean;
  status: "pending" | "active" | "done" | "skipped" | "scaffold";
};

export type OrchestratorPipeline = {
  task: string;
  difficulty: Difficulty;
  difficultyReason: string;
  roles: RoleAssignment[];
  phase: OrchestratorPhase;
  statusNote: string;
  createdAt: number;
  /** Recent orchestrator / role messages (local log). */
  messages: AgentMessage[];
  retryCount: number;
};

/** Timeline nodes shown in the collab UI (order matters). */
export const WORKFLOW_NODES: {
  id: OrchestratorPhase;
  labelZh: string;
}[] = [
  { id: "analyzing", labelZh: "分析" },
  { id: "planning", labelZh: "规划" },
  { id: "coding", labelZh: "实现" },
  { id: "reviewing", labelZh: "审查" },
  { id: "testing", labelZh: "测试" },
  { id: "done", labelZh: "完成" },
  { id: "rework", labelZh: "返工" },
];

export const COLLAB_ROLES: {
  id: CollabRoleId;
  labelZh: string;
  labelEn: string;
  blurb: string;
}[] = [
  {
    id: "planner",
    labelZh: "规划",
    labelEn: "Planner",
    blurb: "拆解目标与约束",
  },
  {
    id: "architect",
    labelZh: "架构",
    labelEn: "Architect",
    blurb: "接口与模块边界",
  },
  {
    id: "coder",
    labelZh: "编码",
    labelEn: "Coder",
    blurb: "经 Codex CLI 执行",
  },
  {
    id: "reviewer",
    labelZh: "审查",
    labelEn: "Reviewer",
    blurb: "质量与风险门禁",
  },
  {
    id: "tester",
    labelZh: "测试",
    labelEn: "Tester",
    blurb: "验证与回归建议",
  },
];

export function phaseLabelZh(phase: OrchestratorPhase): string {
  switch (phase) {
    case "idle":
      return "空闲";
    case "analyzing":
      return "分析中";
    case "planning":
      return "规划中";
    case "coding":
      return "编码中";
    case "reviewing":
      return "审查中";
    case "testing":
      return "测试中";
    case "done":
      return "完成";
    case "rework":
      return "返工";
    case "error":
      return "出错";
  }
}

/** Index in WORKFLOW_NODES for highlighting; idle/error map specially. */
export function workflowNodeIndex(phase: OrchestratorPhase): number {
  if (phase === "idle") return -1;
  if (phase === "error") return WORKFLOW_NODES.findIndex((n) => n.id === "rework");
  return WORKFLOW_NODES.findIndex((n) => n.id === phase);
}
