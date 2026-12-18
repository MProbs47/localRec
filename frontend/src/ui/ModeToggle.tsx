/**
 * Landing-page switch between input sources; controlled, no state (`App.tsx`
 * owns `mode`). "Online Meeting" is feature-gated (KTD-M3): hidden, never a
 * dead/disabled button. Native radio inputs in a `radiogroup`; ArrowLeft/Right
 * roves (with wrap-around) across the offered options. Tab reaches only the
 * checked option, as in any standard radio group.
 */
import { type KeyboardEvent, useId } from "react";
import { type StringKey, t } from "../i18n";

export type Mode = "record" | "import" | "meeting";

export interface ModeToggleProps {
  value: Mode;
  onChange: (mode: Mode) => void;
  /** Defaults to `false`: a caller that has not feature-detected never shows a mode the environment cannot fulfil (KTD-M3). */
  meetingAvailable?: boolean;
}

// Keys, not labels, at module scope: `main.tsx` sets the locale after its
// static imports ran, so a module-level `t()` would freeze on the earlier one.
const ALL_OPTION_KEYS: { mode: Mode; labelKey: StringKey }[] = [
  { mode: "record", labelKey: "mode.record" },
  { mode: "import", labelKey: "mode.import" },
  { mode: "meeting", labelKey: "mode.meeting" },
];

export function ModeToggle({ value, onChange, meetingAvailable = false }: ModeToggleProps) {
  const groupName = useId();
  const optionKeys = meetingAvailable
    ? ALL_OPTION_KEYS
    : ALL_OPTION_KEYS.filter((option) => option.mode !== "meeting");
  const options = optionKeys.map((option) => ({ mode: option.mode, label: t(option.labelKey) }));

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const currentIndex = options.findIndex((option) => option.mode === value);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (currentIndex + step + options.length) % options.length;
    onChange(options[nextIndex].mode);
  };

  return (
    <div
      className="mode-toggle"
      role="radiogroup"
      aria-label={t("mode.ariaLabel")}
      onKeyDown={handleKeyDown}
    >
      {options.map((option) => {
        const active = option.mode === value;
        return (
          <label
            key={option.mode}
            className={
              active ? "mode-toggle__option mode-toggle__option--active" : "mode-toggle__option"
            }
          >
            <input
              type="radio"
              name={groupName}
              checked={active}
              onChange={() => onChange(option.mode)}
              // React fires no onChange for a re-click of the checked radio.
              onClick={active ? () => onChange(option.mode) : undefined}
            />
            {option.label}
          </label>
        );
      })}
    </div>
  );
}
