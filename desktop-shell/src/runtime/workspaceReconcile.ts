import { invoke } from "@tauri-apps/api/core";
import { hashUnchangedAfterWrite, loadToolState } from "./toolCheckpoint";
import { currentTaskStep, loadTaskState } from "./taskCheckpoint";
import type { DirtyGrade, ReconcileReport, TaskRisk } from "./types";

function bumpGrade(a: DirtyGrade, b: DirtyGrade): DirtyGrade {
  const order: DirtyGrade[] = ["safe", "risky", "dangerous"];
  return order[Math.max(order.indexOf(a), order.indexOf(b))]!;
}

/**
 * Workspace reconciliation — RecoveryManager input only (no mutations).
 */
export async function reconcileWorkspace(opts: {
  threadId: string;
  cwd?: string | null;
}): Promise<ReconcileReport> {
  const reasons: string[] = [];
  const hashAnomalies: string[] = [];
  let grade: DirtyGrade = "safe";

  const toolState = await loadToolState(opts.threadId);
  const taskState = await loadTaskState(opts.threadId);
  const step = currentTaskStep(taskState);

  const openToolCalls = [...toolState.openCallIds];
  if (openToolCalls.length) {
    reasons.push(`未闭合工具调用: ${openToolCalls.join(", ")}`);
    grade = bumpGrade(grade, "risky");
  }

  for (const cp of toolState.checkpoints) {
    if (cp.kind !== "afterTool") continue;
    if (hashUnchangedAfterWrite(cp)) {
      hashAnomalies.push(
        `工具 ${cp.tool.name}(${cp.tool.callId}) 声称写入但 workspace hash 未变`,
      );
      grade = bumpGrade(grade, "risky");
    }
    if (cp.result?.patchApplied === "unknown") {
      reasons.push(`apply_patch 结果未知: ${cp.tool.callId}`);
      grade = bumpGrade(grade, "dangerous");
    }
  }

  const snap = await invoke<{
    hash: string;
    gitHead?: string | null;
    dirtyPaths?: string[];
  }>("runtime_workspace_snapshot", { cwd: opts.cwd ?? null });

  const dirtyPaths = snap.dirtyPaths ?? [];
  const evidenceFiles = new Set(step?.evidence.files ?? []);
  const overflow = dirtyPaths.filter(
    (p) => evidenceFiles.size > 0 && !evidenceFiles.has(p) && !evidenceFiles.has(p.replace(/\\/g, "/")),
  );
  if (overflow.length > 0) {
    reasons.push(`FS 变更超出 evidence: ${overflow.slice(0, 8).join(", ")}`);
    grade = bumpGrade(grade, "risky");
  }

  const risk: TaskRisk = step?.risk ?? "medium";
  if (!step?.acceptanceCriteria?.length) {
    reasons.push("缺少 acceptanceCriteria");
    grade = bumpGrade(grade, "risky");
  }
  if (risk === "medium") {
    grade = bumpGrade(grade, "risky");
  }
  if (risk === "high") {
    reasons.push("步骤 risk=high");
    grade = bumpGrade(grade, "dangerous");
  }

  // safe requires risk=low explicitly
  if (grade === "safe" && risk !== "low") {
    grade = risk === "high" ? "dangerous" : "risky";
    reasons.push(`自动恢复要求 risk=low（当前 ${risk}）`);
  }

  if (step?.status === "completed") {
    reasons.push("当前步骤已 completed，无需续跑同步");
  }

  const fsSummary =
    dirtyPaths.length === 0
      ? `clean hash=${snap.hash.slice(0, 12)} head=${snap.gitHead ?? "?"}`
      : `dirty(${dirtyPaths.length}) hash=${snap.hash.slice(0, 12)}: ${dirtyPaths.slice(0, 6).join(", ")}`;

  return {
    grade,
    reasons,
    openToolCalls,
    taskStatus: step?.status,
    risk,
    fsSummary,
    hashAnomalies,
  };
}
