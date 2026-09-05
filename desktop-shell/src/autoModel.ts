/**
 * Auto model routing: pick a concrete DashScope model from task + workspace difficulty.
 */

import {
  AUTO_MODEL_ID,
  MODEL_PRESETS,
  type ProviderId,
} from "./providers";
import type { WorkspaceProbe } from "./toolchain";
import { PLANNER_MODEL_ID } from "./planning";

export { AUTO_MODEL_ID };

export type Difficulty = "easy" | "medium" | "hard";

export type AutoPick = {
  modelId: string;
  provider: ProviderId;
  label: string;
  difficulty: Difficulty;
  reason: string;
};

const EASY_MODEL = "qwen3.7-plus";
// kimi/kimi-k2.7-code 在百炼 Responses 端点不可用（Unsupported model），
// 改用同定位的上一代 Qwen 旗舰。
const MEDIUM_MODEL = "qwen3.7-max";
const HARD_MODEL = PLANNER_MODEL_ID; // qwen3.8-max

const HARD_HINT =
  /架构|重构|迁移|多文件|系统设计|并发|安全|性能|分布式|底层|编译器|大改|全量|monorepo|architecture|refactor|migrate|security|concurrency/i;
const MEDIUM_HINT =
  /实现|修复|bug|测试|接口|组件|功能|页面|api|feature|implement|fix|debug|endpoint/i;
const EASY_HINT =
  /简单|改个|翻译|解释|是什么|怎么用|hello|hi|帮我看看|重命名|注释|typo|rename|explain|what is/i;

function presetLabel(id: string): string {
  return MODEL_PRESETS.find((p) => p.id === id)?.label ?? id;
}

function scoreMessage(text: string): number {
  const t = text.trim();
  let score = 0;
  if (HARD_HINT.test(t)) score += 3;
  else if (MEDIUM_HINT.test(t)) score += 2;
  else if (EASY_HINT.test(t)) score -= 1;

  if (t.length > 500) score += 2;
  else if (t.length > 200) score += 1;

  const pathHits = (t.match(/[\\/][\w.-]+\.\w{1,8}/g) ?? []).length;
  if (pathHits >= 3) score += 2;
  else if (pathHits >= 1) score += 1;

  return score;
}

function scoreWorkspace(probe: WorkspaceProbe | null | undefined): number {
  if (!probe) return 0;
  let score = 0;
  const kinds = probe.kinds?.length ?? 0;
  const markers = probe.markers?.length ?? 0;
  if (kinds >= 3) score += 2;
  else if (kinds >= 2) score += 1;
  if (markers >= 5) score += 1;
  if (
    probe.kinds?.includes("rust") ||
    probe.kinds?.includes("java_maven") ||
    probe.kinds?.includes("java_gradle")
  ) {
    score += 1;
  }
  return score;
}

export function scoreDifficulty(
  userText: string,
  probe?: WorkspaceProbe | null,
): { score: number; difficulty: Difficulty } {
  const score = Math.max(0, scoreMessage(userText) + scoreWorkspace(probe));
  let difficulty: Difficulty = "easy";
  if (score >= 4) difficulty = "hard";
  else if (score >= 2) difficulty = "medium";
  return { score, difficulty };
}

export function pickAutoModel(
  userText: string,
  probe?: WorkspaceProbe | null,
): AutoPick {
  const { score, difficulty } = scoreDifficulty(userText, probe);
  const modelId =
    difficulty === "hard"
      ? HARD_MODEL
      : difficulty === "medium"
        ? MEDIUM_MODEL
        : EASY_MODEL;
  const preset = MODEL_PRESETS.find((p) => p.id === modelId);
  const difficultyLabel =
    difficulty === "hard" ? "高" : difficulty === "medium" ? "中" : "低";
  return {
    modelId,
    provider: preset?.provider ?? "qwen",
    label: presetLabel(modelId),
    difficulty,
    reason: `难度${difficultyLabel}（分 ${score}）→ ${presetLabel(modelId)}`,
  };
}

/** Resolve UI selection (`auto` or concrete id) to a wire model. */
export function resolveWireModel(
  selectedModel: string,
  userText: string,
  probe?: WorkspaceProbe | null,
): AutoPick {
  if (selectedModel === AUTO_MODEL_ID) {
    return pickAutoModel(userText, probe);
  }
  const preset = MODEL_PRESETS.find((p) => p.id === selectedModel);
  return {
    modelId: selectedModel,
    provider: preset?.provider ?? "qwen",
    label: preset?.label ?? selectedModel,
    difficulty: "medium",
    reason: "手动选择",
  };
}

export function isAutoModel(modelId: string): boolean {
  return modelId === AUTO_MODEL_ID;
}
