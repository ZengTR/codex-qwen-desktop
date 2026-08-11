/**
 * Assist vs collaboration shell mode (persisted).
 */

export type ShellMode = "assist" | "collab";

const MODE_KEY = "codex-desktop-shell-mode";

export const ASSIST_PLACEHOLDER =
  "输入消息…（输入 /review 可审查未提交改动）";
export const COLLAB_PLACEHOLDER =
  "描述任务…协作层将规划角色流水线，并以「编码」角色经 Codex CLI 执行";

export function loadShellMode(): ShellMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v === "assist" || v === "collab") return v;
  } catch {
    /* ignore quota / private mode */
  }
  return "assist";
}

export function saveShellMode(mode: ShellMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    /* ignore quota / private mode */
  }
}

export function modeLabel(mode: ShellMode): string {
  return mode === "collab" ? "协作模式" : "协助模式";
}

export function modeRootClass(mode: ShellMode): string {
  return mode === "collab" ? "mode-collab" : "mode-assist";
}

export type ShellModeDomTargets = {
  app?: HTMLElement | null;
  collabHost?: HTMLElement | null;
  textarea?: HTMLTextAreaElement | null;
};

/**
 * Apply mode chrome immediately (no React). Theme + panel visibility update
 * in the same click frame so rapid toggles stay responsive.
 */
export function applyShellModeToDom(
  mode: ShellMode,
  targets?: ShellModeDomTargets,
): void {
  const isCollab = mode === "collab";
  const root = document.documentElement;
  const body = document.body;
  root.classList.toggle("mode-collab", isCollab);
  root.classList.toggle("mode-assist", !isCollab);
  body.classList.toggle("mode-collab", isCollab);
  body.classList.toggle("mode-assist", !isCollab);

  const app = targets?.app;
  if (app) {
    app.classList.toggle("mode-collab", isCollab);
    app.classList.toggle("mode-assist", !isCollab);
  }

  const host = targets?.collabHost;
  if (host) {
    host.hidden = !isCollab;
    host.classList.toggle("is-hidden", !isCollab);
    host.setAttribute("aria-hidden", isCollab ? "false" : "true");
  }

  const ta = targets?.textarea;
  if (ta) {
    ta.placeholder = isCollab ? COLLAB_PLACEHOLDER : ASSIST_PLACEHOLDER;
  }
}
