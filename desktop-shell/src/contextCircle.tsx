/**
 * Topbar context-usage ring: fills by the latest active context size relative
 * to the model's context window, refreshed on every token-usage notification.
 * Hovering reveals where the latest request's tokens went.
 */

export type ContextUsage = {
  /** Latest active context size (last request's total tokens). */
  usedTokens: number;
  /** Model context window capacity reported by the app-server. */
  contextWindow: number;
  /** Last request's prompt tokens. */
  inputTokens: number;
  /** Last request's prompt tokens served from cache. */
  cachedInputTokens: number;
  /** Last request's completion tokens. */
  outputTokens: number;
  /** Last request's reasoning tokens. */
  reasoningTokens: number;
};

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** Compact token count: 517 / 12K / 1.2M. */
function fmt(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}K`;
  return `${Math.round(n / 100_000) / 10}M`;
}

function fillColor(percent: number): string {
  if (percent >= 90) return "#dc2626";
  if (percent >= 70) return "#d97706";
  return "#2563eb";
}

const ROWS = [
  { key: "inputTokens", label: "输入" },
  { key: "cachedInputTokens", label: "缓存命中" },
  { key: "outputTokens", label: "输出" },
  { key: "reasoningTokens", label: "推理" },
] as const;

export function ContextCircle({ usage }: { usage: ContextUsage | null }) {
  if (usage === null) return null;
  const percent = Math.min(
    100,
    Math.round((usage.usedTokens / usage.contextWindow) * 100),
  );
  const dash = (CIRCUMFERENCE * percent) / 100;
  return (
    <span
      className="context-circle"
      aria-label={`上下文已用 ${percent}%`}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
        <circle className="ctx-track" cx="8" cy="8" r={RADIUS} />
        <circle
          className="ctx-fill"
          cx="8"
          cy="8"
          r={RADIUS}
          stroke={fillColor(percent)}
          strokeDasharray={`${dash} ${CIRCUMFERENCE}`}
          transform="rotate(-90 8 8)"
        />
      </svg>
      <div className="context-tip" role="tooltip">
        <div className="ctx-tip-head">
          <span>上下文占用</span>
          <strong>{percent}%</strong>
        </div>
        <div className="ctx-tip-figures">
          {fmt(usage.usedTokens)} / {fmt(usage.contextWindow)}
        </div>
        <dl className="ctx-tip-rows">
          {ROWS.map((row) => (
            <div className="ctx-tip-row" key={row.key}>
              <dt>{row.label}</dt>
              <dd>{fmt(usage[row.key])}</dd>
            </div>
          ))}
        </dl>
      </div>
    </span>
  );
}
