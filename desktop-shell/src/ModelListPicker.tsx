import { useEffect, useRef, useState } from "react";
import { isAutoModel } from "./autoModel";
import {
  MODEL_PRESETS,
  presetForModel,
  type ProviderId,
} from "./providers";

type ModelListPickerProps = {
  model: string;
  availableModels: string[];
  disabled?: boolean;
  /** When Auto is selected, optional hint like "Qwen 3.8 Max". */
  autoHint?: string | null;
  onSelect: (modelId: string, provider: ProviderId) => void;
};

export function ModelListPicker({
  model,
  availableModels,
  disabled = false,
  autoHint = null,
  onSelect,
}: ModelListPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const presets = MODEL_PRESETS.filter((p) => availableModels.includes(p.id));
  const current = presetForModel(model);
  const triggerLabel = isAutoModel(model)
    ? autoHint
      ? `Auto · ${autoHint}`
      : "Auto"
    : (current?.label ?? model);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
    }
  }, [disabled]);

  return (
    <div
      className={`model-list-picker${open ? " is-open" : ""}`}
      ref={rootRef}
    >
      <span className="model-list-field-label" aria-hidden="true">
        模型
      </span>
      <button
        type="button"
        className="model-list-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? "model-list-menu" : undefined}
        aria-label={`模型：${triggerLabel}`}
        title={
          isAutoModel(model)
            ? "根据任务与工作区难度自动选择模型"
            : `当前模型：${triggerLabel}`
        }
        disabled={disabled}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
      >
        {triggerLabel}
        <span className="model-list-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <ul
          id="model-list-menu"
          className="model-list-menu"
          role="listbox"
          aria-label="选择模型"
        >
          {presets.map((preset) => {
            const selected = preset.id === model;
            const isAuto = isAutoModel(preset.id);
            return (
              <li key={preset.id} role="presentation">
                <button
                  type="button"
                  className={`model-list-option${selected ? " is-selected" : ""}${isAuto ? " is-auto" : ""}`}
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    onSelect(preset.id, preset.provider);
                    setOpen(false);
                  }}
                >
                  {isAuto ? (
                    <>
                      <span className="model-list-option-title">Auto</span>
                      <span className="model-list-option-hint">
                        按任务难度自动匹配
                      </span>
                    </>
                  ) : (
                    preset.label
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
