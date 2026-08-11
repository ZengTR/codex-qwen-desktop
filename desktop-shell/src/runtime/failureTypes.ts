/**
 * Failure classification for Stream Recovery Layer (P0).
 * Network may enter reconcile gate; Provider/Permission/UserAbort must not auto-resume.
 */

export type FailureType =
  | "Network"
  | "Provider"
  | "Permission"
  | "Tool"
  | "UserAbort"
  | "Internal";

export type FailureClassInput = {
  message?: string;
  willRetry?: boolean;
  codexErrorInfo?: Record<string, unknown> | null;
};

/** True when Core is still retrying the SSE sampling request (type A). */
export function isStreamRetrying(input: FailureClassInput): boolean {
  if (input.willRetry === true) return true;
  const msg = String(input.message ?? "");
  return /Reconnecting\.\.\.\s*\d+\/\d+/i.test(msg);
}

export function classifyFailure(input: FailureClassInput): FailureType {
  if (isStreamRetrying(input)) return "Network";

  const msg = String(input.message ?? "").toLowerCase();
  const info = input.codexErrorInfo ?? {};

  if (
    msg.includes("user abort") ||
    msg.includes("interrupted") ||
    msg.includes("cancelled") ||
    msg.includes("canceled")
  ) {
    return "UserAbort";
  }

  if (
    msg.includes("api key") ||
    msg.includes("unauthorized") ||
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    "authenticationError" in info ||
    "unauthorized" in info
  ) {
    return "Provider";
  }

  if (
    msg.includes("sandbox") ||
    msg.includes("permission denied") ||
    msg.includes("read-only") ||
    msg.includes("readonly") ||
    msg.includes("access is denied")
  ) {
    return "Permission";
  }

  if (
    msg.includes("stream closed") ||
    msg.includes("stream disconnected") ||
    msg.includes("responsestreamdisconnected") ||
    msg.includes("connection reset") ||
    msg.includes("proxy") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    "responseStreamDisconnected" in info
  ) {
    return "Network";
  }

  if (
    msg.includes("app-server") ||
    msg.includes("bridge") ||
    msg.includes("stdio") ||
    msg.includes("pipe")
  ) {
    return "Internal";
  }

  if (
    msg.includes("tool") ||
    msg.includes("apply_patch") ||
    msg.includes("mcp")
  ) {
    return "Tool";
  }

  return "Network";
}

/** May enter reconcile / resume gate after hard fail. */
export function mayEnterReconcileGate(type: FailureType): boolean {
  return type === "Network" || type === "Tool";
}

/** Must never auto-resume task. */
export function forbidAutoResume(type: FailureType): boolean {
  return (
    type === "Provider" ||
    type === "Permission" ||
    type === "UserAbort" ||
    type === "Internal"
  );
}
