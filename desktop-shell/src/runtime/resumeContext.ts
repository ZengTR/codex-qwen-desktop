import { currentTaskStep, loadTaskState } from "./taskCheckpoint";
import { loadToolState } from "./toolCheckpoint";
import type { ReconcileReport, ResumeContext } from "./types";

const MAX_FACTS = 12;
const MAX_UNKNOWNS = 8;
const MAX_FACT_CHARS = 180;

function clip(s: string, n = MAX_FACT_CHARS): string {
  const t = s.trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/**
 * Build bounded ResumeContext — never dump full checkpoint history into the prompt.
 */
export async function buildResumeContext(opts: {
  threadId: string;
  report: ReconcileReport;
}): Promise<ResumeContext> {
  const taskState = await loadTaskState(opts.threadId);
  const toolState = await loadToolState(opts.threadId);
  const step = currentTaskStep(taskState);

  const confirmedFacts: string[] = [];
  const unknowns: string[] = [...opts.report.hashAnomalies.map(clip)];

  for (const r of opts.report.reasons) {
    if (/未闭合|未知|缺少|超出|high/i.test(r)) unknowns.push(clip(r));
    else confirmedFacts.push(clip(r));
  }

  confirmedFacts.push(clip(`工作区: ${opts.report.fsSummary}`));

  for (const cp of toolState.checkpoints.slice(-8)) {
    if (cp.kind !== "afterTool" || !cp.result?.ok) continue;
    confirmedFacts.push(
      clip(
        `工具已确认 ${cp.tool.name} call=${cp.tool.callId}` +
          (cp.result.touchedPaths?.length
            ? ` files=${cp.result.touchedPaths.slice(0, 4).join(",")}`
            : ""),
      ),
    );
  }

  if (step?.evidence.files?.length) {
    confirmedFacts.push(
      clip(`步骤 evidence 文件: ${step.evidence.files.slice(0, 6).join(", ")}`),
    );
  }

  for (const id of opts.report.openToolCalls) {
    unknowns.push(clip(`未闭合 tool call: ${id}`));
  }

  const acceptanceCriteria = step?.acceptanceCriteria ?? [];
  if (!acceptanceCriteria.length) {
    unknowns.push("无 acceptanceCriteria");
  }

  const nextAction =
    step == null
      ? "根据用户原目标继续，仅做下一步最小改动；先核对工作区现状。"
      : step.status === "completed"
        ? "当前步骤已完成；等待编排进入下一步或结束。"
        : `继续完成步骤「${step.title ?? step.stepId}」（status=${step.status}）。只做本步，勿扩大范围。`;

  return {
    currentStep: {
      stepId: step?.stepId ?? "unknown",
      title: step?.title,
      status: step?.status ?? "unknown",
      risk: step?.risk ?? opts.report.risk ?? "medium",
    },
    confirmedFacts: confirmedFacts.slice(0, MAX_FACTS),
    unknowns: unknowns.slice(0, MAX_UNKNOWNS),
    nextAction: clip(nextAction, 240),
    acceptanceCriteria: acceptanceCriteria.slice(0, 8),
  };
}

/** Render prompt text consumed ONLY from ResumeContext. */
export function renderResumePrompt(
  ctx: ResumeContext,
  userGoal?: string,
): string {
  const lines = [
    "【可靠恢复 · Resume】",
    "以下事实来自工具 checkpoint 与工作区对账，不是模型自述。",
    userGoal?.trim() ? `用户目标：${userGoal.trim()}` : "",
    `当前步骤：${ctx.currentStep.title ?? ctx.currentStep.stepId} (${ctx.currentStep.status}, risk=${ctx.currentStep.risk})`,
    "",
    "已确认事实：",
    ...ctx.confirmedFacts.map((f) => `- ${f}`),
    "",
    "未知/风险：",
    ...(ctx.unknowns.length ? ctx.unknowns.map((u) => `- ${u}`) : ["- （无）"]),
    "",
    "验收标准：",
    ...(ctx.acceptanceCriteria.length
      ? ctx.acceptanceCriteria.map((c) => `- ${c}`)
      : ["- （未定义 — 请最小改动并自检）"]),
    "",
    `下一步唯一动作：${ctx.nextAction}`,
    "",
    "约束：不要重复已确认完成的工具改动；不要扩大到其他步骤；禁止破坏性操作除非验收明确要求。",
  ];
  return lines.filter((l) => l !== undefined).join("\n");
}
