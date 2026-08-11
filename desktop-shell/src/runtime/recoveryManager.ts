/**
 * Recovery Manager — DETECT + JUDGE only.
 *
 * ALLOWED: classify, read state, reconcile, grade, build ResumeContext, suggest.
 * FORBIDDEN: modify workspace files, run tools/shell/MCP, call model APIs.
 */

import {
  classifyFailure,
  forbidAutoResume,
  isStreamRetrying,
  mayEnterReconcileGate,
  type FailureClassInput,
  type FailureType,
} from "./failureTypes";
import { buildResumeContext, renderResumePrompt } from "./resumeContext";
import {
  cancelDuringReconnect,
  transitionTurnState,
  type TurnRuntimeState,
} from "./turnState";
import { reconcileWorkspace } from "./workspaceReconcile";
import type { DirtyGrade, ReconcileReport, ResumeContext } from "./types";

export type RecoverySuggestion =
  | { action: "keepReconnecting"; failureType: FailureType }
  | { action: "stopNoResume"; failureType: FailureType; reason: string }
  | {
      action: "autoResume";
      failureType: FailureType;
      grade: DirtyGrade;
      context: ResumeContext;
      prompt: string;
    }
  | {
      action: "confirmResume";
      failureType: FailureType;
      grade: DirtyGrade;
      context: ResumeContext;
      prompt: string;
      report: ReconcileReport;
    }
  | {
      action: "blockResume";
      failureType: FailureType;
      grade: DirtyGrade;
      context: ResumeContext;
      prompt: string;
      report: ReconcileReport;
    }
  | { action: "processDead"; failureType: "Internal"; reason: string };

export type RecoveryManagerState = {
  turnState: TurnRuntimeState;
  lastFailureType?: FailureType;
  lastReport?: ReconcileReport;
  lastResumeContext?: ResumeContext;
  lastPrompt?: string;
  reconnectMessage?: string;
};

export function createRecoveryState(): RecoveryManagerState {
  return { turnState: "IDLE" };
}

export function onTurnStart(state: RecoveryManagerState): RecoveryManagerState {
  return {
    ...state,
    turnState: transitionTurnState(state.turnState, "RUNNING"),
    reconnectMessage: undefined,
  };
}

export function onTurnIdle(state: RecoveryManagerState): RecoveryManagerState {
  return {
    ...state,
    turnState: transitionTurnState(state.turnState, "IDLE"),
    reconnectMessage: undefined,
  };
}

/** Type A: willRetry — do not start task resume. */
export function onStreamRetrySignal(
  state: RecoveryManagerState,
  message?: string,
): RecoveryManagerState {
  return {
    ...state,
    turnState: transitionTurnState(state.turnState, "STREAM_RECONNECTING"),
    lastFailureType: "Network",
    reconnectMessage: message,
  };
}

export function onStreamRetryRecovered(
  state: RecoveryManagerState,
): RecoveryManagerState {
  if (state.turnState !== "STREAM_RECONNECTING") return state;
  return {
    ...state,
    turnState: transitionTurnState(state.turnState, "RUNNING"),
    reconnectMessage: undefined,
  };
}

/** User cancel during reconnect / running. */
export function onUserAbort(state: RecoveryManagerState): RecoveryManagerState {
  return {
    ...state,
    turnState: cancelDuringReconnect(state.turnState),
    lastFailureType: "UserAbort",
    reconnectMessage: undefined,
  };
}

export function suggestForError(input: FailureClassInput): {
  failureType: FailureType;
  streamRetrying: boolean;
} {
  const streamRetrying = isStreamRetrying(input);
  const failureType = classifyFailure(input);
  return { failureType, streamRetrying };
}

/**
 * Hard-fail path: reconcile + grade + ResumeContext.
 * Does NOT call turn/start or mutate the workspace.
 */
export async function evaluateHardFailure(opts: {
  state: RecoveryManagerState;
  threadId: string;
  cwd?: string | null;
  error: FailureClassInput;
  userGoal?: string;
}): Promise<{ state: RecoveryManagerState; suggestion: RecoverySuggestion }> {
  const { failureType, streamRetrying } = suggestForError(opts.error);
  if (streamRetrying) {
    return {
      state: onStreamRetrySignal(opts.state, opts.error.message),
      suggestion: { action: "keepReconnecting", failureType: "Network" },
    };
  }

  if (failureType === "Internal") {
    return {
      state: {
        ...opts.state,
        turnState: transitionTurnState(opts.state.turnState, "FAILED"),
        lastFailureType: "Internal",
      },
      suggestion: {
        action: "processDead",
        failureType: "Internal",
        reason:
          "检测到 app-server/桥接异常。P0 不自动重启进程；请重启桌面壳。会话 checkpoint 已尽量保留。",
      },
    };
  }

  if (forbidAutoResume(failureType) || !mayEnterReconcileGate(failureType)) {
    return {
      state: {
        ...opts.state,
        turnState: transitionTurnState(opts.state.turnState, "FAILED"),
        lastFailureType: failureType,
      },
      suggestion: {
        action: "stopNoResume",
        failureType,
        reason: `失败类型 ${failureType} 不可自动续跑任务`,
      },
    };
  }

  let state: RecoveryManagerState = {
    ...opts.state,
    turnState: transitionTurnState(opts.state.turnState, "FAILED"),
    lastFailureType: failureType,
  };
  state = {
    ...state,
    turnState: transitionTurnState(state.turnState, "RECONCILING"),
  };

  const report = await reconcileWorkspace({
    threadId: opts.threadId,
    cwd: opts.cwd,
  });
  const context = await buildResumeContext({
    threadId: opts.threadId,
    report,
  });
  const prompt = renderResumePrompt(context, opts.userGoal);

  state = {
    ...state,
    turnState: transitionTurnState(state.turnState, "RESUME_GATED"),
    lastReport: report,
    lastResumeContext: context,
    lastPrompt: prompt,
  };

  if (report.grade === "safe") {
    return {
      state,
      suggestion: {
        action: "autoResume",
        failureType,
        grade: report.grade,
        context,
        prompt,
      },
    };
  }
  if (report.grade === "risky") {
    return {
      state,
      suggestion: {
        action: "confirmResume",
        failureType,
        grade: report.grade,
        context,
        prompt,
        report,
      },
    };
  }
  return {
    state,
    suggestion: {
      action: "blockResume",
      failureType,
      grade: report.grade,
      context,
      prompt,
      report,
    },
  };
}

/** After UI/adapter accepts resume — manager only flips state to RUNNING intent. */
export function acknowledgeResumeAccepted(
  state: RecoveryManagerState,
): RecoveryManagerState {
  return {
    ...state,
    turnState: transitionTurnState(state.turnState, "RUNNING"),
  };
}
