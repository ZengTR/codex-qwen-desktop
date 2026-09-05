/**
 * Phase 2–4 planning: structured execution plan helpers + step orchestration prompts.
 * Phase 5 toolchain blocks come from toolchain.ts.
 * Orchestration lives in App.tsx; this module owns schema, prompt, and parsing.
 */

import { DIFF_OUTPUT_GUIDANCE, toolchainPromptBlock } from "./toolchain";

export type PlanStepRisk = "low" | "medium" | "high";

export type PlanStep = {
  id: string;
  title: string;
  description: string;
  expectedOutput: string;
  verification: string;
  /** Recovery: Planner-owned risk for auto-resume gating. */
  risk?: PlanStepRisk;
  /** Recovery: acceptance criteria; completed must match evidence. */
  acceptance?: string[];
};

export type ExecutionPlan = {
  summary: string;
  files: string[];
  steps: PlanStep[];
};

export type PlanStatus =
  | "streaming"
  | "draft"
  | "parse_error"
  | "confirmed"
  | "executing"
  | "reviewing"
  | "paused"
  | "done"
  | "cancelled"
  | "aborted";

export type StepResultStatus =
  | "completed"
  | "failed"
  | "skipped"
  | "interrupted";

/** Outcome of one plan step turn, fed into the next step's context. */
export type StepResult = {
  stepId: string;
  title: string;
  index: number;
  status: StepResultStatus;
  filesChanged: string[];
  /** Short human summary of what happened */
  outcome: string;
  error?: string;
  /** Truncated assistant output from the step turn */
  assistantExcerpt?: string;
  /** Phase 4 post-step review (present when review ran). */
  review?: StepReview;
};

export type ReviewIssueSeverity = "hard" | "soft";

export type ReviewIssue = {
  severity: ReviewIssueSeverity;
  summary: string;
  detail?: string;
};

/** Structured self-review of a completed step's changes. */
export type StepReview = {
  ok: boolean;
  summary: string;
  issues: ReviewIssue[];
  /** True when JSON could not be parsed from the review turn. */
  parseError?: string;
};

export type ReviewGateDecision =
  | "pass"
  | "soft"
  | "hard"
  | "parse_error";

/** Verified DashScope / QwenCloud Max ID used for planning turns. */
export const PLANNER_MODEL_ID = "qwen3.8-max";

/**
 * Independent model for Phase 4 review turns. Review re-checks the coder's
 * claimed changes against the actual workspace, so it must not be the same
 * model that produced the code (avoids same-model self-review / confirmation
 * bias) and should be at least as capable.
 */
export const REVIEWER_MODEL_ID = "qwen3.8-max";

const ASSISTANT_EXCERPT_MAX = 1200;

export const PLAN_JSON_SCHEMA_HINT = `{
  "summary": "一句话目标",
  "files": ["相对工作区的路径"],
  "steps": [
    {
      "id": "1",
      "title": "步骤标题",
      "description": "具体做什么",
      "expectedOutput": "预期产出/改动",
      "verification": "如何验证本步",
      "risk": "low|medium|high",
      "acceptance": ["可检查的验收条件1", "条件2"]
    }
  ]
}`;

export function buildPlanningPrompt(userRequest: string): string {
  return [
    "你是资深软件规划助手。禁止修改文件或调用工具。",
    "只输出一个 JSON 对象：不要 markdown 代码围栏，不要 JSON 以外的说明文字，不要 <think> 标签。",
    "字段名必须是英文：summary / files / steps / id / title / description / expectedOutput / verification / risk / acceptance。",
    "按依赖排序步骤（例如：数据模型 → 接口 → 中间件 → 测试）。",
    "能推断出文件路径就写入 files；不确定可给空数组。",
    "步骤数量建议 3–8 步，id 用 \"1\",\"2\",… 字符串。",
    "每步 verification 尽量可检查（构建、单测、lint、或查看文件），避免空泛描述。",
    "每步必须给 risk（low=文案/小改；medium=常规功能；high=迁移/权限/破坏性）与 acceptance 字符串数组（可验证条件）。",
    "本回合只规划：每步应是单一明确目标，避免一步内思考+改多模块+测+修。",
    "",
    toolchainPromptBlock(),
    "",
    "JSON 形状：",
    PLAN_JSON_SCHEMA_HINT,
    "",
    "用户需求：",
    userRequest.trim(),
  ].join("\n");
}

/** @deprecated Prefer buildStepExecutionPrompt for Phase 3 multi-step runs. */
export function buildExecutionPrompt(
  userRequest: string,
  plan: ExecutionPlan,
): string {
  return [
    "Execute the following confirmed plan for the user's request.",
    "Follow the steps in order. Prefer the listed files. Verify each step as described.",
    "",
    "User request:",
    userRequest.trim(),
    "",
    "Confirmed execution plan (JSON):",
    JSON.stringify(plan, null, 2),
  ].join("\n");
}

export function truncateText(text: string, max = ASSISTANT_EXCERPT_MAX): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}

export function formatPriorStepContext(priorResults: StepResult[]): string {
  if (!priorResults.length) return "(none — this is the first step)";
  return priorResults
    .map((r) => {
      const files =
        r.filesChanged.length > 0
          ? r.filesChanged.join(", ")
          : "(no file paths recorded)";
      const lines = [
        `### Step ${r.index + 1} [${r.stepId}] ${r.title} — ${r.status}`,
        `Outcome: ${r.outcome}`,
        `Files/diffs: ${files}`,
      ];
      if (r.error) lines.push(`Error: ${r.error}`);
      if (r.review) {
        lines.push(
          `Review: ${r.review.ok ? "ok" : "issues"} — ${r.review.summary}`,
        );
        if (r.review.issues.length) {
          lines.push(formatReviewIssuesForPrompt(r.review));
        }
      }
      if (r.assistantExcerpt) {
        lines.push(`Assistant excerpt:\n${r.assistantExcerpt}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * Prompt for a single plan step. Prior step results are injected so the model
 * continues from recorded diffs/outcomes without re-doing completed work.
 */
export function buildStepExecutionPrompt(
  userRequest: string,
  plan: ExecutionPlan,
  stepIndex: number,
  priorResults: StepResult[],
  reviewFeedback?: StepReview | null,
  verifyFeedback?: string | null,
): string {
  const step = plan.steps[stepIndex];
  const total = plan.steps.length;
  const n = stepIndex + 1;
  const lines = [
    `Execute ONLY step ${n} of ${total} from the confirmed plan.`,
    "Do not implement later steps. Stop when this step's expected output and verification are satisfied.",
    "Prefer apply_patch / tools for real file changes. Report what you changed.",
    "",
    toolchainPromptBlock(),
    "",
    "Self-check before finishing this step (best-effort; patches may apply mid-turn):",
    "- Prefer correct syntax, edge cases, and project conventions before ending.",
    "- Briefly note any remaining risks in your final message.",
    "- A separate review turn will gate advancing to the next step after this turn.",
    "- If you run build/test/lint, include pass/fail and key errors in the final message.",
    "",
    "User request:",
    userRequest.trim(),
    "",
    "Plan summary:",
    plan.summary,
    plan.files.length
      ? `Plan-level files (hint): ${plan.files.join(", ")}`
      : "Plan-level files: (none listed)",
    "",
    "Prior step results (context — do not redo these):",
    formatPriorStepContext(priorResults),
    "",
    `Current step (${n}/${total}):`,
    JSON.stringify(step, null, 2),
  ];
  if (reviewFeedback?.issues.length) {
    lines.push(
      "",
      "Previous self-review found issues — fix them in this retry:",
      formatReviewIssuesForPrompt(reviewFeedback),
    );
  }
  if (verifyFeedback?.trim()) {
    lines.push(
      "",
      "Recent verification feedback — address failures before finishing:",
      verifyFeedback.trim(),
    );
  }
  lines.push("", "When done, briefly confirm verification for this step only.");
  return lines.join("\n");
}

export const REVIEW_JSON_SCHEMA_HINT = `{
  "ok": true,
  "summary": "one-line verdict",
  "issues": [
    {
      "severity": "hard|soft",
      "summary": "short issue title",
      "detail": "optional explanation / fix hint"
    }
  ]
}`;

/**
 * Post-step review prompt: structured JSON verdict from an independent reviewer.
 * The reviewer may gather evidence with read-only tools (read files, git diff/
 * status) to cross-check the coder's claimed changes, but must never edit the
 * workspace. Note: true pre-write gating is not possible when apply_patch runs
 * mid-turn; this reviews after the step turn and gates advancing.
 */
export function buildStepReviewPrompt(args: {
  userRequest: string;
  plan: ExecutionPlan;
  stepIndex: number;
  stepResult: StepResult;
}): string {
  const { userRequest, plan, stepIndex, stepResult } = args;
  const step = plan.steps[stepIndex];
  const n = stepIndex + 1;
  // Cap the injected file list; each file is also re-opened by the reviewer,
  // so an unbounded list would blow past the model-visible context budget.
  const claimedFiles = stepResult.filesChanged.length
    ? stepResult.filesChanged
        .slice(0, 20)
        .map((f) => `- ${f}`)
        .join("\n")
    : "(none recorded)";
  return [
    "You are a strict, independent code reviewer for a single completed plan step.",
    "You may use READ-ONLY inspection only: open/read the changed files,",
    "run `git status --short`, `git diff --stat`, and `git diff -- <path>` for evidence.",
    "You MUST NOT modify files, apply_patch, or run any write/format/delete command.",
    "Read-only evidence gathering only — never edit the workspace.",
    "Produce ONLY a single JSON object (no markdown fences, no prose outside JSON).",
    "",
    "Evidence cross-check (anti-hallucination — REQUIRED before judging):",
    "1. For every path in filesChanged, open the file (or `git diff -- <path>`) and",
    "   confirm the change is actually present and matches the reported outcome.",
    "2. Run `git status --short`; if the step claims edits but no change exists on disk,",
    "   flag a hard issue (fabricated or unsaved change).",
    "3. If filesChanged is empty but the step claims to have changed files, treat the",
    "   claim as unverified and flag a hard issue unless git status/diff shows no edits.",
    "4. Never trust the assistant excerpt or outcome text alone — verify against the",
    "   actual workspace before setting ok=true.",
    "",
    "Check for: syntax/type errors, missing edge cases, broken conventions,",
    "incomplete verification vs the step's verification field, and obvious bugs.",
    "Flag soft issues when the step changed code but reported no build/test/lint attempt",
    "and verification clearly expected one.",
    "severity \"hard\" = must fix before continuing; \"soft\" = warning only.",
    "Set ok=true only when there are no hard issues.",
    "",
    "Reported diff/toolchain expectations (what the coder was asked to produce — verify them):",
    DIFF_OUTPUT_GUIDANCE,
    "",
    "JSON shape:",
    REVIEW_JSON_SCHEMA_HINT,
    "",
    "User request:",
    truncateText(userRequest, 2000),
    "",
    "Plan summary:",
    truncateText(plan.summary, 500),
    "",
    `Step under review (${n}/${plan.steps.length}):`,
    truncateText(JSON.stringify(step, null, 2), 1500),
    "",
    "Step turn outcome:",
    truncateText(
      JSON.stringify(
        {
          status: stepResult.status,
          outcome: stepResult.outcome,
          error: stepResult.error ?? null,
          assistantExcerpt: stepResult.assistantExcerpt ?? null,
        },
        null,
        2,
      ),
      2000,
    ),
    "",
    "Claimed changed files (verify each against the workspace):",
    claimedFiles,
    "",
    "If filesChanged is empty, inspect git status/diff yourself before trusting the",
    "step's outcome; still flag hard issues when the step clearly failed its verification.",
  ].join("\n");
}

export function formatReviewIssuesForPrompt(review: StepReview): string {
  if (!review.issues.length) {
    return review.summary || "(no structured issues)";
  }
  return review.issues
    .map((issue, i) => {
      const detail = issue.detail ? `\n  ${issue.detail}` : "";
      return `${i + 1}. [${issue.severity}] ${issue.summary}${detail}`;
    })
    .join("\n");
}

export function reviewGateDecision(review: StepReview): ReviewGateDecision {
  if (review.parseError) return "parse_error";
  if (review.issues.some((i) => i.severity === "hard") || !review.ok) {
    return "hard";
  }
  if (review.issues.some((i) => i.severity === "soft")) return "soft";
  return "pass";
}

function normalizeReviewIssue(raw: unknown): ReviewIssue | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const summary = asString(obj.summary || obj.title || obj.message);
  if (!summary) return null;
  const sevRaw = asString(obj.severity || obj.level || obj.type).toLowerCase();
  let severity: ReviewIssueSeverity = "soft";
  if (
    sevRaw === "hard" ||
    sevRaw === "error" ||
    sevRaw === "critical" ||
    sevRaw === "blocker"
  ) {
    severity = "hard";
  } else if (
    sevRaw === "soft" ||
    sevRaw === "warn" ||
    sevRaw === "warning" ||
    sevRaw === "info"
  ) {
    severity = "soft";
  } else if (obj.blocking === true || obj.ok === false) {
    severity = "hard";
  }
  const detail = asString(obj.detail || obj.description || obj.fix);
  return {
    severity,
    summary,
    detail: detail || undefined,
  };
}

export function parseStepReview(text: string): StepReview {
  const rawJson = extractJsonObject(text);
  if (!rawJson) {
    return {
      ok: false,
      summary: "Review output was not valid JSON",
      issues: [],
      parseError: "No JSON object found in review output",
    };
  }
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const issuesRaw = Array.isArray(parsed.issues)
      ? parsed.issues
      : Array.isArray(parsed.problems)
        ? parsed.problems
        : [];
    const issues = issuesRaw
      .map(normalizeReviewIssue)
      .filter((i): i is ReviewIssue => i != null);
    const okExplicit = typeof parsed.ok === "boolean" ? parsed.ok : null;
    const hasHard = issues.some((i) => i.severity === "hard");
    const ok = okExplicit != null ? okExplicit && !hasHard : !hasHard;
    return {
      ok,
      summary:
        asString(parsed.summary || parsed.verdict || parsed.message) ||
        (ok ? "Review passed" : "Review found issues"),
      issues,
    };
  } catch (err) {
    return {
      ok: false,
      summary: "Review JSON parse failed",
      issues: [],
      parseError: `JSON parse failed: ${err}`,
    };
  }
}

export function buildStepResult(args: {
  step: PlanStep;
  index: number;
  status: StepResultStatus;
  filesChanged: string[];
  error?: string;
  assistantText?: string;
}): StepResult {
  const { step, index, status, filesChanged, error, assistantText } = args;
  const filePart =
    filesChanged.length > 0
      ? `Changed: ${filesChanged.join(", ")}`
      : "No file paths recorded from turn notifications";
  let outcome: string;
  switch (status) {
    case "completed":
      outcome = `Step completed. ${filePart}.`;
      break;
    case "failed":
      outcome = `Step failed. ${error ?? "unknown error"}. ${filePart}.`;
      break;
    case "interrupted":
      outcome = `Step interrupted. ${error ?? ""}. ${filePart}.`.trim();
      break;
    case "skipped":
      outcome = "Step skipped by user.";
      break;
  }
  return {
    stepId: step.id,
    title: step.title,
    index,
    status,
    filesChanged: [...filesChanged],
    outcome,
    error,
    assistantExcerpt: assistantText
      ? truncateText(assistantText)
      : undefined,
  };
}

/** Attach review onto a step result (immutable). */
export function withStepReview(
  result: StepResult,
  review: StepReview,
): StepResult {
  return { ...result, review };
}

/** Suggest a non-forced rollback command; never run it automatically. */
export function buildRollbackSuggestion(files: string[]): string | null {
  const unique = Array.from(
    new Set(files.map((f) => f.trim()).filter((f) => f && f !== "(turn diff)")),
  );
  if (!unique.length) return null;
  const quoted = unique.map((f) =>
    /[\s"']/.test(f) ? `"${f.replace(/"/g, '\\"')}"` : f,
  );
  return `git checkout -- ${quoted.join(" ")}`;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function firstString(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

function firstArray(obj: Record<string, unknown>, keys: string[]): unknown[] {
  for (const k of keys) {
    const v = obj[k];
    if (Array.isArray(v)) return v;
  }
  return [];
}

/** Remove think/reasoning wrappers that often wrap or precede plan JSON. */
export function stripThinkTags(text: string): string {
  return text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, "")
    .replace(/<reasoning\b[^>]*>[\s\S]*?<\/reasoning>/gi, "")
    .replace(/<\/?(?:think|thinking|reasoning)\b[^>]*>/gi, "")
    .trim();
}

function tryRepairJson(raw: string): string {
  // Trailing commas before } or ]
  return raw.replace(/,\s*([}\]])/g, "$1");
}

function normalizePlan(raw: unknown): ExecutionPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const files = firstArray(obj, ["files", "文件", "paths", "file_list"])
    .filter((f): f is string => typeof f === "string");
  const stepsRaw = firstArray(obj, ["steps", "步骤", "tasks", "plan"]);
  const steps: PlanStep[] = stepsRaw
    .map((s, i): PlanStep | null => {
      if (!s || typeof s !== "object") return null;
      const step = s as Record<string, unknown>;
      const title =
        firstString(step, ["title", "name", "标题", "名称"]) ||
        firstString(step, ["description", "描述"]).slice(0, 40);
      const description = firstString(step, [
        "description",
        "描述",
        "detail",
        "详情",
      ]);
      if (!title && !description) return null;
      const riskRaw = firstString(step, ["risk", "风险", "riskLevel"]).toLowerCase();
      let risk: PlanStepRisk = "medium";
      if (riskRaw === "low" || riskRaw === "低") risk = "low";
      else if (riskRaw === "high" || riskRaw === "高") risk = "high";
      else if (riskRaw === "medium" || riskRaw === "中" || riskRaw === "mid")
        risk = "medium";
      else {
        const blob = `${title} ${description}`.toLowerCase();
        if (/migrat|schema|权限|auth|security|删除|drop |rm -rf|生产/.test(blob))
          risk = "high";
        else if (/文案|注释|typo|rename|样式|css/.test(blob)) risk = "low";
      }
      const acceptanceRaw = firstArray(step, [
        "acceptance",
        "acceptanceCriteria",
        "验收",
        "criteria",
      ]);
      const acceptance = acceptanceRaw
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
      const verification = firstString(step, [
        "verification",
        "verify",
        "验证",
        "校验",
      ]);
      return {
        id: firstString(step, ["id", "stepId", "编号"]) || String(i + 1),
        title: title || `步骤 ${i + 1}`,
        description,
        expectedOutput: firstString(step, [
          "expectedOutput",
          "expected_output",
          "output",
          "预期产出",
          "产出",
        ]),
        verification,
        risk,
        acceptance: acceptance.length > 0 ? acceptance : verification ? [verification] : [],
      };
    })
    .filter((s): s is PlanStep => s != null);

  const summary = firstString(obj, [
    "summary",
    "goal",
    "目标",
    "概述",
    "摘要",
    "title",
  ]);

  if (!steps.length && !summary && !files.length) return null;

  return {
    summary: summary || "执行计划",
    files,
    steps:
      steps.length > 0
        ? steps
        : [
            {
              id: "1",
              title: "实现需求",
              description: summary || "按用户需求执行",
              expectedOutput: "",
              verification: "",
            },
          ],
  };
}

/** Extract first JSON object from model output (strips fences / prose / think tags). */
export function extractJsonObject(text: string): string | null {
  let trimmed = stripThinkTags(text.trim());
  if (!trimmed) return null;

  // Prefer fenced blocks; try each fence if multiple.
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  const candidates: string[] = [];
  for (const m of fences) {
    const body = m[1]?.trim();
    if (body) candidates.push(body);
  }
  candidates.push(trimmed);

  for (const candidate of candidates) {
    if (candidate.startsWith("{") && candidate.endsWith("}")) {
      return tryRepairJson(candidate);
    }
    const start = candidate.indexOf("{");
    if (start === -1) continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return tryRepairJson(candidate.slice(start, i + 1));
      }
    }
  }
  return null;
}

export function parseExecutionPlan(text: string): {
  plan: ExecutionPlan | null;
  rawJson: string | null;
  error: string | null;
} {
  const sources = [text, stripThinkTags(text)].filter(Boolean);
  let lastRaw: string | null = null;
  let lastErr: string | null = null;

  for (const src of sources) {
    const rawJson = extractJsonObject(src);
    if (!rawJson) continue;
    lastRaw = rawJson;
    for (const attempt of [rawJson, tryRepairJson(rawJson)]) {
      try {
        const parsed = JSON.parse(attempt) as unknown;
        const plan = normalizePlan(parsed);
        if (!plan) {
          lastErr = "JSON 已解析，但缺少 summary/steps/files";
          continue;
        }
        return { plan, rawJson: attempt, error: null };
      } catch (err) {
        lastErr = `JSON 解析失败: ${err}`;
      }
    }
  }

  if (!lastRaw) {
    return {
      plan: null,
      rawJson: null,
      error: "规划输出中未找到 JSON 对象",
    };
  }
  return { plan: null, rawJson: lastRaw, error: lastErr };
}

export function planToEditableText(plan: ExecutionPlan): string {
  return JSON.stringify(plan, null, 2);
}

export function tryParseEditedPlan(text: string): {
  plan: ExecutionPlan | null;
  error: string | null;
} {
  const { plan, error } = parseExecutionPlan(text);
  return { plan, error };
}
