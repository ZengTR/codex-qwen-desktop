/**
 * P0 verification matrix helpers (pure checks — no side effects).
 * Manual scenarios are listed in VERIFY_SCENARIOS.
 */

import { coderTriedComplete } from "./taskCheckpoint";
import { classifyFailure, isStreamRetrying } from "./failureTypes";
import { canTransition } from "./turnState";
import type { DirtyGrade, TaskRisk } from "./types";

export const VERIFY_SCENARIOS = [
  {
    id: "sse-mid",
    title: "SSE 中途断",
    expect: "→ STREAM_RECONNECTING；取消=UserAbort；不误任务续跑",
  },
  {
    id: "after-tool",
    title: "工具执行后断",
    expect: "Tool after 存在；Task 仍 partial",
  },
  {
    id: "patch-no-after",
    title: "apply_patch 无 after",
    expect: "risky/dangerous；不盲续",
  },
  {
    id: "hash-unchanged",
    title: "tool 成功但 hash 不变",
    expect: "升高风险级",
  },
  {
    id: "coder-no-complete",
    title: "Coder 不可写 completed",
    expect: "invariants 拒绝",
  },
  {
    id: "high-risk",
    title: "high risk partial",
    expect: "不 auto safe",
  },
  {
    id: "resume-context-bound",
    title: "ResumeContext 体积上限",
    expect: "prompt 不堆全量历史",
  },
  {
    id: "kill-app-server",
    title: "kill app-server",
    expect: "仅 detect 提示；不自愈重启",
  },
] as const;

/** safe auto requires risk=low (mirrors reconcile policy). */
export function wouldAutoResume(grade: DirtyGrade, risk: TaskRisk): boolean {
  return grade === "safe" && risk === "low";
}

export function runPureInvariantChecks(): string[] {
  const failures: string[] = [];

  if (!coderTriedComplete("coder", "completed")) {
    failures.push("coderTriedComplete should detect coder+completed");
  }
  if (coderTriedComplete("reviewer", "completed")) {
    failures.push("reviewer+completed must not flag coderTriedComplete");
  }

  if (!isStreamRetrying({ willRetry: true, message: "x" })) {
    failures.push("willRetry true must be stream retrying");
  }
  if (!isStreamRetrying({ message: "Reconnecting... 3/12" })) {
    failures.push("Reconnecting message must classify as retrying");
  }
  if (classifyFailure({ message: "api key invalid" }) !== "Provider") {
    failures.push("api key → Provider");
  }
  if (classifyFailure({ message: "sandbox read-only" }) !== "Permission") {
    failures.push("sandbox → Permission");
  }

  if (!canTransition("RUNNING", "STREAM_RECONNECTING")) {
    failures.push("RUNNING → STREAM_RECONNECTING");
  }
  if (canTransition("IDLE", "STREAM_RECONNECTING")) {
    failures.push("IDLE must not go directly to STREAM_RECONNECTING");
  }

  if (wouldAutoResume("safe", "high")) {
    failures.push("safe+high must not auto resume");
  }
  if (!wouldAutoResume("safe", "low")) {
    failures.push("safe+low should auto resume");
  }

  return failures;
}
