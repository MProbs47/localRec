/**
 * The landing-page switch between input sources: "Lokale Aufnahme"
 * ("local recording") (mic only), "Online Meeting" (mic + system audio,
 * capable browsers only), and "Datei laden" ("load file") (existing file).
 * Purely presentational and controlled — no
 * state of its own; `App.tsx` owns `mode` and renders this only while
 * `deviceState` is `idle`/`ready`.
 *
 * "Online Meeting" is feature-gated (KTD-M3): offered only when `App.tsx`
 * passes `meetingAvailable`; hidden, never a dead/disabled button, when not.
 *
 * `role="radiogroup"` + `role="radio"` buttons mirrors native `<input
 * type="radio">` semantics for a screen reader without fighting native UA
 * chrome on a segmented control. ArrowLeft/ArrowRight moves the selection
 * across the currently-offered options, the conventional roving behavior.
 */
import type { KeyboardEvent } from "react";
import { t, type StringKey } from "../i18n";

export type Mode = "record" | "import" | "meeting";

export interface ModeToggleProps {
  value: Mode;
  onChange: (mode: Mode) => void;
  /**
   * Whether the "Online Meeting" (system-audio) mode is offered — `App.tsx`
   * passes `canCaptureSystemAudio()` (KTD-M3). Hidden entirely where false, so
   * the toggle stays a clean two-way switch on non-Chromium/desktop; defaults
   * to `false` so a caller that hasn't feature-detected never shows a mode the
   * environment can't fulfill.
   */
  meetingAvailable?: boolean;
}

// Keys, not labels, at module scope: `main.tsx` sets the locale only after
// its static imports (this module among them) have already run, so a
// module-level `t()` call would freeze on whatever locale was active before
// that. Labels are resolved via `t()` inside the component, at render time.
const ALL_OPTION_KEYS: { mode: Mode; labelKey: StringKey }[] = [
  { mode: "record", labelKey: "mode.record" },
  { mode: "import", labelKey: "mode.import" },
  { mode: "meeting", labelKey: "mode.meeting" },
];

export function ModeToggle({ value, onChange, meetingAvailable = false }: ModeToggleProps) {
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
          <button
            key={option.mode}
            type="button"
            role="radio"
            aria-checked={active}
            className={
              active ? "mode-toggle__option mode-toggle__option--active" : "mode-toggle__option"
            }
            onClick={() => onChange(option.mode)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
