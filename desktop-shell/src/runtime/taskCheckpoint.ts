import { invoke } from "@tauri-apps/api/core";
import { hashThreadId } from "./sessionPath";
import type {
  AgentType,
  TaskProgressCheckpoint,
  TaskProgressStatus,
  TaskRisk,
  TaskStateFile,
} from "./types";

const COMPLETERS: AgentType[] = [
  "reviewer",
  "validator",
  "userGate",
  "orchestrator",
];

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function loadTaskState(threadId: string): Promise<TaskStateFile> {
  const sessionKey = await hashThreadId(threadId);
  const raw = await invoke<TaskStateFile | null>("runtime_read_state", {
    sessionKey,
    name: "task",
  });
  return raw ?? { steps: [], currentStepId: null };
}

async function saveTaskState(
  threadId: string,
  state: TaskStateFile,
): Promise<void> {
  const sessionKey = await hashThreadId(threadId);
  await invoke("runtime_write_state", {
    sessionKey,
    name: "task",
    value: state,
  });
}

/** Planner / Orchestrator creates steps with criteria + risk. */
export async function createTaskStep(opts: {
  threadId: string;
  agentType: "planner" | "orchestrator";
  instanceId: string;
  stepId: string;
  stepIndex?: number;
  title?: string;
  acceptanceCriteria: string[];
  risk: TaskRisk;
}): Promise<TaskProgressCheckpoint> {
  const state = await loadTaskState(opts.threadId);
  const existing = state.steps.find((s) => s.stepId === opts.stepId);
  if (existing) {
    existing.acceptanceCriteria = opts.acceptanceCriteria;
    existing.risk = opts.risk;
    existing.title = opts.title ?? existing.title;
    existing.stepIndex = opts.stepIndex ?? existing.stepIndex;
    existing.at = new Date().toISOString();
    await saveTaskState(opts.threadId, state);
    return existing;
  }
  const cp: TaskProgressCheckpoint = {
    id: newId(),
    agentType: opts.agentType,
    instanceId: opts.instanceId,
    threadId: opts.threadId,
    stepId: opts.stepId,
    stepIndex: opts.stepIndex,
    title: opts.title,
    status: "started",
    at: new Date().toISOString(),
    acceptanceCriteria: opts.acceptanceCriteria,
    risk: opts.risk,
    evidence: { files: [] },
  };
  state.steps.push(cp);
  state.currentStepId = opts.stepId;
  await saveTaskState(opts.threadId, state);
  return cp;
}

/**
 * Coder may set started/partial only — never completed.
 */
export async function updateTaskProgressByCoder(opts: {
  threadId: string;
  instanceId: string;
  stepId: string;
  status: "started" | "partial";
  evidenceFiles?: string[];
  toolCheckpointIds?: string[];
}): Promise<TaskProgressCheckpoint | null> {
  const state = await loadTaskState(opts.threadId);
  const step = state.steps.find((s) => s.stepId === opts.stepId);
  if (!step) return null;
  if (step.status === "completed") return step;
  step.status = opts.status;
  step.agentType = "coder";
  step.instanceId = opts.instanceId;
  step.at = new Date().toISOString();
  if (opts.evidenceFiles?.length) {
    const set = new Set([...(step.evidence.files ?? []), ...opts.evidenceFiles]);
    step.evidence.files = [...set];
  }
  if (opts.toolCheckpointIds?.length) {
    const set = new Set([
      ...(step.evidence.toolCheckpointIds ?? []),
      ...opts.toolCheckpointIds,
    ]);
    step.evidence.toolCheckpointIds = [...set];
  }
  state.currentStepId = opts.stepId;
  await saveTaskState(opts.threadId, state);
  return step;
}

/**
 * Only Reviewer / Validator / UserGate / Orchestrator may mark completed.
 */
export function assertCanComplete(agentType: string): void {
  if (!COMPLETERS.includes(agentType as AgentType)) {
    throw new Error(
      `TaskProgressCheckpoint.completed cannot be written by agentType=${agentType}`,
    );
  }
}

export async function markTaskCompleted(opts: {
  threadId: string;
  agentType: "reviewer" | "validator" | "userGate" | "orchestrator";
  instanceId: string;
  stepId: string;
  evidenceFiles?: string[];
}): Promise<TaskProgressCheckpoint> {
  assertCanComplete(opts.agentType);
  const state = await loadTaskState(opts.threadId);
  const step = state.steps.find((s) => s.stepId === opts.stepId);
  if (!step) {
    throw new Error(`unknown stepId=${opts.stepId}`);
  }
  if (
    !step.acceptanceCriteria.length &&
    opts.agentType !== "userGate"
  ) {
    // Still allow userGate; others should have criteria for auto paths.
  }
  step.status = "completed";
  step.agentType = opts.agentType;
  step.instanceId = opts.instanceId;
  step.at = new Date().toISOString();
  if (opts.evidenceFiles?.length) {
    const set = new Set([...(step.evidence.files ?? []), ...opts.evidenceFiles]);
    step.evidence.files = [...set];
  }
  await saveTaskState(opts.threadId, state);
  return step;
}

export function currentTaskStep(
  state: TaskStateFile,
): TaskProgressCheckpoint | undefined {
  if (!state.currentStepId) return state.steps[state.steps.length - 1];
  return state.steps.find((s) => s.stepId === state.currentStepId);
}

/** Invariant helper for tests. */
export function coderTriedComplete(
  agentType: string,
  status: TaskProgressStatus,
): boolean {
  return agentType === "coder" && status === "completed";
}
