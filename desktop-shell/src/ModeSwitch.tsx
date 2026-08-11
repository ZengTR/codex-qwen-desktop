import { useState } from "react";
import type { ShellMode } from "./collabMode";

type Props = {
  initialMode: ShellMode;
  onModeChange: (mode: ShellMode) => void;
};

/**
 * Owns mode-button paint state locally so toggling never re-renders App /
 * the message list. Parent applies theme + panel visibility imperatively.
 */
export function ModeSwitch({ initialMode, onModeChange }: Props) {
  const [mode, setMode] = useState(initialMode);

  const select = (next: ShellMode) => {
    if (next === mode) return;
    setMode(next);
    onModeChange(next);
  };

  return (
    <div className="mode-switch" role="group" aria-label="工作模式">
      <button
        type="button"
        className={mode === "assist" ? "active" : ""}
        aria-pressed={mode === "assist"}
        onClick={() => select("assist")}
        title="协助模式：现有对话与规划执行体验"
      >
        协助模式
      </button>
      <button
        type="button"
        className={mode === "collab" ? "active collab-breathe" : ""}
        aria-pressed={mode === "collab"}
        onClick={() => select("collab")}
        title="协作模式：多角色 Orchestrator + 深色界面"
      >
        协作模式
      </button>
    </div>
  );
}
