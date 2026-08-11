/**
 * Per-turn observability: trace id, execution timeline, tokens/cost, tool duration.
 */

export type TimelineKind =
  | "turn_start"
  | "turn_end"
  | "tool_start"
  | "tool_end"
  | "stream_retry"
  | "error"
  | "phase";

export type TimelineEvent = {
  id: string;
  at: number; // ms epoch
  kind: TimelineKind;
  label: string;
  detail?: string;
  durationMs?: number;
};

export type TokenSnapshot = {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
};

export type TurnTrace = {
  traceId: string;
  turnId?: string;
  threadId?: string;
  startedAt: number;
  endedAt?: number;
  model?: string;
  timeline: TimelineEvent[];
  tokens?: TokenSnapshot;
  /** Rough CNY estimate; null if unknown. */
  costCny?: number | null;
  toolDurations: Array<{ name: string; callId: string; durationMs: number }>;
};

/** Rough public list prices (CNY / 1M tokens) for estimate only — DashScope Qwen. */
const RATE_IN_PER_M = 2.0;
const RATE_OUT_PER_M = 8.0;

export function newTraceId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  }
  return `tr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function createTurnTrace(opts: {
  threadId?: string | null;
  turnId?: string;
  model?: string;
}): TurnTrace {
  const startedAt = Date.now();
  const traceId = opts.turnId?.slice(0, 16) || newTraceId();
  return {
    traceId,
    turnId: opts.turnId,
    threadId: opts.threadId ?? undefined,
    startedAt,
    model: opts.model,
    timeline: [
      {
        id: `ev_${startedAt}`,
        at: startedAt,
        kind: "turn_start",
        label: "回合开始",
        detail: opts.model ? `model=${opts.model}` : undefined,
      },
    ],
    toolDurations: [],
  };
}

export function pushTimeline(
  trace: TurnTrace,
  ev: Omit<TimelineEvent, "id" | "at"> & { at?: number; id?: string },
): TurnTrace {
  const at = ev.at ?? Date.now();
  return {
    ...trace,
    timeline: [
      ...trace.timeline,
      {
        id: ev.id ?? `ev_${at}_${trace.timeline.length}`,
        at,
        kind: ev.kind,
        label: ev.label,
        detail: ev.detail,
        durationMs: ev.durationMs,
      },
    ],
  };
}

export function estimateCostCny(tokens: TokenSnapshot): number {
  const inCost = (tokens.inputTokens / 1_000_000) * RATE_IN_PER_M;
  const outCost =
    ((tokens.outputTokens + tokens.reasoningTokens) / 1_000_000) * RATE_OUT_PER_M;
  return Math.round((inCost + outCost) * 10_000) / 10_000;
}

export function parseTokenUsage(params: any): TokenSnapshot | null {
  const u = params?.tokenUsage?.last ?? params?.tokenUsage?.total ?? params?.usage;
  if (!u || typeof u !== "object") return null;
  return {
    totalTokens: Number(u.totalTokens ?? u.total_tokens ?? 0),
    inputTokens: Number(u.inputTokens ?? u.input_tokens ?? 0),
    outputTokens: Number(u.outputTokens ?? u.output_tokens ?? 0),
    reasoningTokens: Number(
      u.reasoningOutputTokens ?? u.reasoning_output_tokens ?? 0,
    ),
    cachedInputTokens: Number(
      u.cachedInputTokens ?? u.cached_input_tokens ?? 0,
    ),
  };
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = ((ms % 60_000) / 1000).toFixed(0);
  return `${m}m${s}s`;
}

export function formatTraceSummary(trace: TurnTrace): string {
  const elapsed = (trace.endedAt ?? Date.now()) - trace.startedAt;
  const parts = [
    `trace ${trace.traceId}`,
    formatDuration(elapsed),
  ];
  if (trace.tokens) {
    parts.push(`${trace.tokens.totalTokens} tok`);
  }
  if (trace.costCny != null) {
    parts.push(`≈¥${trace.costCny}`);
  }
  if (trace.toolDurations.length) {
    parts.push(`${trace.toolDurations.length} tools`);
  }
  return parts.join(" · ");
}
