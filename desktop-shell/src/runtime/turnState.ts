/**
 * Explicit turn/runtime state machine (P0).
 * STREAM_RECONNECTING must not be hidden inside RUNNING.
 */

export type TurnRuntimeState =
  | "IDLE"
  | "RUNNING"
  | "STREAM_RECONNECTING"
  | "FAILED"
  | "RECONCILING"
  | "RESUME_GATED";

const TRANSITIONS: Record<TurnRuntimeState, TurnRuntimeState[]> = {
  IDLE: ["RUNNING"],
  RUNNING: ["STREAM_RECONNECTING", "FAILED", "IDLE"],
  STREAM_RECONNECTING: ["RUNNING", "FAILED", "IDLE"],
  FAILED: ["RECONCILING", "IDLE"],
  RECONCILING: ["RESUME_GATED", "IDLE", "FAILED"],
  RESUME_GATED: ["RUNNING", "IDLE"],
};

export function canTransition(
  from: TurnRuntimeState,
  to: TurnRuntimeState,
): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function transitionTurnState(
  from: TurnRuntimeState,
  to: TurnRuntimeState,
): TurnRuntimeState {
  if (from === to) return from;
  if (!canTransition(from, to)) {
    // Allow forced reset to IDLE from any state (user abort / new session).
    if (to === "IDLE") return "IDLE";
    return from;
  }
  return to;
}

/** Cancel while reconnecting → UserAbort semantics (caller classifies). */
export function cancelDuringReconnect(
  state: TurnRuntimeState,
): TurnRuntimeState {
  if (state === "STREAM_RECONNECTING" || state === "RUNNING") {
    return "IDLE";
  }
  return state;
}

export function turnStateLabelZh(state: TurnRuntimeState): string {
  switch (state) {
    case "IDLE":
      return "空闲";
    case "RUNNING":
      return "执行中";
    case "STREAM_RECONNECTING":
      return "流重连中";
    case "FAILED":
      return "失败";
    case "RECONCILING":
      return "对账中";
    case "RESUME_GATED":
      return "等待恢复确认";
    default:
      return state;
  }
}
