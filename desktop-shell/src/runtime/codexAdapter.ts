/**
 * Codex Adapter — bridges notifications into journal/checkpoints.
 * Process death: detect only (no self-healing restart in P0).
 */

import { appendJournalEvent, ensureSession } from "./eventJournal";
import {
  recordAfterTool,
  recordBeforeTool,
} from "./toolCheckpoint";
import {
  createTaskStep,
  currentTaskStep,
  loadTaskState,
  markTaskCompleted,
  updateTaskProgressByCoder,
} from "./taskCheckpoint";
import type { TaskRisk } from "./types";

export type AdapterContext = {
  threadId: string | null;
  cwd: string | null;
  instanceId: string;
  turnId?: string;
};

function toolNameFromItem(item: any): string {
  return String(
    item?.name ?? item?.tool ?? item?.type ?? item?.command ?? "unknown_tool",
  );
}

function callIdFromItem(item: any, params: any): string {
  return String(
    item?.callId ??
      item?.call_id ??
      params?.callId ??
      item?.id ??
      params?.itemId ??
      `call_${Date.now()}`,
  );
}

export async function adapterOnSession(
  ctx: AdapterContext,
): Promise<void> {
  if (!ctx.threadId) return;
  await ensureSession(ctx.threadId, ctx.cwd);
  await appendJournalEvent(ctx.threadId, {
    source: "desktop-shell",
    agentType: "orchestrator",
    instanceId: ctx.instanceId,
    type: "sessionStarted",
    payload: { cwd: ctx.cwd },
  });
}

export async function adapterSeedPlanSteps(opts: {
  threadId: string;
  instanceId: string;
  steps: Array<{
    id: string;
    title: string;
    index: number;
    acceptanceCriteria: string[];
    risk: TaskRisk;
  }>;
}): Promise<void> {
  for (const s of opts.steps) {
    await createTaskStep({
      threadId: opts.threadId,
      agentType: "orchestrator",
      instanceId: opts.instanceId,
      stepId: s.id,
      stepIndex: s.index,
      title: s.title,
      acceptanceCriteria: s.acceptanceCriteria,
      risk: s.risk,
    });
  }
  await appendJournalEvent(opts.threadId, {
    source: "desktop-shell",
    agentType: "orchestrator",
    instanceId: opts.instanceId,
    type: "planCheckpoint",
    payload: { stepCount: opts.steps.length },
  });
}

export async function adapterOnNotification(
  ctx: AdapterContext,
  method: string,
  params: any,
  seq?: number,
): Promise<void> {
  if (!ctx.threadId) return;
  const threadId = ctx.threadId;

  await appendJournalEvent(threadId, {
    source: "app-server",
    seq,
    agentType: "coder",
    instanceId: ctx.instanceId,
    type: method,
    payload: { keys: params ? Object.keys(params) : [] },
  });

  if (method === "item/started") {
    const item = params?.item;
    const t = String(item?.type ?? "");
    if (
      t === "commandExecution" ||
      t === "command_execution" ||
      t === "fileChange" ||
      t === "file_change" ||
      t === "mcpToolCall" ||
      t === "mcp_tool_call"
    ) {
      const callId = callIdFromItem(item, params);
      const name = toolNameFromItem(item);
      const files =
        Array.isArray(item?.changes)
          ? item.changes.map((c: any) => String(c.path ?? c.file ?? "")).filter(Boolean)
          : undefined;
      await recordBeforeTool({
        threadId,
        agentType: "coder",
        instanceId: ctx.instanceId,
        turnId: ctx.turnId,
        toolName: name,
        callId,
        intent: files?.length ? { files } : undefined,
        cwd: ctx.cwd,
      });
    }
  }

  if (method === "item/completed") {
    const item = params?.item;
    const t = String(item?.type ?? "");
    if (
      t === "commandExecution" ||
      t === "command_execution" ||
      t === "fileChange" ||
      t === "file_change" ||
      t === "mcpToolCall" ||
      t === "mcp_tool_call"
    ) {
      const callId = callIdFromItem(item, params);
      const name = toolNameFromItem(item);
      const status = String(item?.status ?? params?.status ?? "").toLowerCase();
      const ok = !status.includes("fail") && status !== "error";
      const touched =
        Array.isArray(item?.changes)
          ? item.changes.map((c: any) => String(c.path ?? "")).filter(Boolean)
          : undefined;
      const patchApplied =
        t === "fileChange" || t === "file_change"
          ? ok
            ? "full"
            : "none"
          : undefined;
      const after = await recordAfterTool({
        threadId,
        agentType: "coder",
        instanceId: ctx.instanceId,
        turnId: ctx.turnId,
        toolName: name,
        callId,
        ok,
        patchApplied,
        touchedPaths: touched,
        cwd: ctx.cwd,
      });
      if (touched?.length) {
        const taskState = await loadTaskState(threadId);
        const stepId = currentTaskStep(taskState)?.stepId;
        if (stepId) {
          await updateTaskProgressByCoder({
            threadId,
            instanceId: ctx.instanceId,
            stepId,
            status: "partial",
            evidenceFiles: touched,
            toolCheckpointIds: [after.id],
          }).catch(() => null);
        }
      }
    }
  }
}

export async function adapterMarkStepCompletedByUserGate(opts: {
  threadId: string;
  instanceId: string;
  stepId: string;
  files?: string[];
}): Promise<void> {
  await markTaskCompleted({
    threadId: opts.threadId,
    agentType: "userGate",
    instanceId: opts.instanceId,
    stepId: opts.stepId,
    evidenceFiles: opts.files,
  });
}

export async function adapterMarkStepCompletedByReviewer(opts: {
  threadId: string;
  instanceId: string;
  stepId: string;
  files?: string[];
}): Promise<void> {
  await markTaskCompleted({
    threadId: opts.threadId,
    agentType: "reviewer",
    instanceId: opts.instanceId,
    stepId: opts.stepId,
    evidenceFiles: opts.files,
  });
}

/** P0: detect bridge death — no restart. */
export function adapterProcessDeadMessage(): string {
  return "app-server 连接已断开（P0 不自动重启）。请重启桌面壳；runtime checkpoint 保留在 ~/.codex/desktop-shell/runtime/。";
}
