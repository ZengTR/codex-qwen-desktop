import { invoke } from "@tauri-apps/api/core";
import { hashThreadId } from "./sessionPath";
import type { ToolExecutionCheckpoint, ToolStateFile } from "./types";

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `tool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function loadToolState(threadId: string): Promise<ToolStateFile> {
  const sessionKey = await hashThreadId(threadId);
  const raw = await invoke<ToolStateFile | null>("runtime_read_state", {
    sessionKey,
    name: "tool",
  });
  return raw ?? { checkpoints: [], openCallIds: [] };
}

async function saveToolState(
  threadId: string,
  state: ToolStateFile,
): Promise<void> {
  const sessionKey = await hashThreadId(threadId);
  await invoke("runtime_write_state", {
    sessionKey,
    name: "tool",
    value: state,
  });
}

export async function recordBeforeTool(opts: {
  threadId: string;
  agentType: string;
  instanceId: string;
  turnId?: string;
  toolName: string;
  callId: string;
  intent?: { files?: string[]; summary?: string };
  cwd?: string | null;
}): Promise<ToolExecutionCheckpoint> {
  const snap = await invoke<{
    hash: string;
    gitHead?: string | null;
  }>("runtime_workspace_snapshot", { cwd: opts.cwd ?? null });

  const cp: ToolExecutionCheckpoint = {
    id: newId(),
    agentType: opts.agentType,
    instanceId: opts.instanceId,
    threadId: opts.threadId,
    turnId: opts.turnId,
    at: new Date().toISOString(),
    kind: "beforeTool",
    tool: { name: opts.toolName, callId: opts.callId },
    intent: opts.intent,
    workspaceSnapshot: {
      beforeHash: snap.hash,
      gitHead: snap.gitHead ?? undefined,
    },
  };

  const state = await loadToolState(opts.threadId);
  state.checkpoints.push(cp);
  if (!state.openCallIds.includes(opts.callId)) {
    state.openCallIds.push(opts.callId);
  }
  // Cap memory
  if (state.checkpoints.length > 200) {
    state.checkpoints = state.checkpoints.slice(-160);
  }
  await saveToolState(opts.threadId, state);
  return cp;
}

export async function recordAfterTool(opts: {
  threadId: string;
  agentType: string;
  instanceId: string;
  turnId?: string;
  toolName: string;
  callId: string;
  ok: boolean;
  exitCode?: number;
  patchApplied?: "full" | "none" | "unknown";
  touchedPaths?: string[];
  cwd?: string | null;
}): Promise<ToolExecutionCheckpoint> {
  const state = await loadToolState(opts.threadId);
  const before = [...state.checkpoints]
    .reverse()
    .find(
      (c) => c.kind === "beforeTool" && c.tool.callId === opts.callId,
    );
  const snap = await invoke<{
    hash: string;
    gitHead?: string | null;
  }>("runtime_workspace_snapshot", { cwd: opts.cwd ?? null });

  const cp: ToolExecutionCheckpoint = {
    id: newId(),
    agentType: opts.agentType,
    instanceId: opts.instanceId,
    threadId: opts.threadId,
    turnId: opts.turnId,
    at: new Date().toISOString(),
    kind: "afterTool",
    tool: { name: opts.toolName, callId: opts.callId },
    intent: before?.intent,
    result: {
      ok: opts.ok,
      exitCode: opts.exitCode,
      patchApplied: opts.patchApplied,
      touchedPaths: opts.touchedPaths,
    },
    workspaceSnapshot: {
      beforeHash: before?.workspaceSnapshot?.beforeHash ?? snap.hash,
      afterHash: snap.hash,
      gitHead: snap.gitHead ?? undefined,
    },
  };

  state.checkpoints.push(cp);
  state.openCallIds = state.openCallIds.filter((id) => id !== opts.callId);
  if (state.checkpoints.length > 200) {
    state.checkpoints = state.checkpoints.slice(-160);
  }
  await saveToolState(opts.threadId, state);
  return cp;
}

export function listOpenToolCallIds(state: ToolStateFile): string[] {
  return [...state.openCallIds];
}

export function hashUnchangedAfterWrite(cp: ToolExecutionCheckpoint): boolean {
  const ws = cp.workspaceSnapshot;
  if (!ws?.afterHash || !ws.beforeHash) return false;
  if (ws.beforeHash !== ws.afterHash) return false;
  const claimedWrite =
    (cp.result?.touchedPaths?.length ?? 0) > 0 ||
    cp.result?.patchApplied === "full" ||
    /patch|write|edit/i.test(cp.tool.name);
  return Boolean(cp.result?.ok && claimedWrite);
}
