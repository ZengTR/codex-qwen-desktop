/**
 * Model preset metadata for the desktop shell composer.
 *
 * Live inference uses the built-in `qwen` provider (Responses). Presets are
 * labeled by family (Qwen / Kimi / GLM) without exposing backend branding.
 */

import { PLANNER_MODEL_ID } from "./planning";

export type ProviderId = "qwen" | "moonshot" | "zhipu";

export type ModelFamily = "qwen" | "kimi" | "glm";

export type ModelPreset = {
  /** Wire model id sent to app-server (or `auto` for UI routing). */
  id: string;
  label: string;
  /** Active Codex built-in provider for the live path. */
  provider: ProviderId;
  role: "planner" | "executor" | "general";
  family: ModelFamily;
};

export const DEFAULT_PROVIDER: ProviderId = "qwen";

/** UI-only id — resolved to a concrete model before turn/start. */
export const AUTO_MODEL_ID = "auto";

/**
 * Verified Model Studio IDs (2026):
 * - auto (UI-only router)
 * - qwen3.8-max (planner default) / qwen3.7-plus
 * - kimi/kimi-k2.7-code, kimi/kimi-k3
 * - glm-5.2 / glm-5.1
 */
export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: AUTO_MODEL_ID,
    label: "Auto（按难度匹配）",
    provider: "qwen",
    role: "general",
    family: "qwen",
  },
  {
    id: PLANNER_MODEL_ID,
    label: "Qwen 3.8 Max",
    provider: "qwen",
    role: "planner",
    family: "qwen",
  },
  {
    id: "qwen3.7-plus",
    label: "Qwen 3.7 Plus",
    provider: "qwen",
    role: "executor",
    family: "qwen",
  },
  {
    id: "kimi/kimi-k2.7-code",
    label: "Kimi 2.7 Code",
    provider: "qwen",
    role: "executor",
    family: "kimi",
  },
  {
    id: "kimi/kimi-k3",
    label: "Kimi 3",
    provider: "qwen",
    role: "planner",
    family: "kimi",
  },
  {
    id: "glm-5.2",
    label: "GLM 5.2",
    provider: "qwen",
    role: "general",
    family: "glm",
  },
  {
    id: "glm-5.1",
    label: "GLM 5.1",
    provider: "qwen",
    role: "general",
    family: "glm",
  },
];

export const MODEL_IDS = MODEL_PRESETS.map((p) => p.id);

export type ProviderKeyStatus = {
  dashscope: boolean;
  moonshot: boolean;
  zhipu: boolean;
};

export function emptyKeyStatus(): ProviderKeyStatus {
  return { dashscope: false, moonshot: false, zhipu: false };
}

export function presetForModel(modelId: string): ModelPreset | undefined {
  return MODEL_PRESETS.find((p) => p.id === modelId);
}
