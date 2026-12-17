import { useEffect, useState } from "react";
import { t } from "../i18n";
import { useLocale } from "../i18n/useLocale";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

const DEMO_LINE_KEYS = ["demo.line1", "demo.line2", "demo.line3", "demo.line4"] as const;

/**
 * Types the four demo lines character by character, then holds and loops.
 * The first three lines are `--screen-text`, the fourth `--screen-dim` with a
 * block cursor. Under prefers-reduced-motion the whole block is shown at once
 * with no typing and no blink.
 *
 * `demoLines` is resolved via `t()` at render time; the bare `useLocale()`
 * call re-renders on `setLocale()`. The effect keys on `totalChars`, a
 * number, so recomputing it every render does not restart the typewriter.
 */
export function DemoLoop() {
  const reduced = usePrefersReducedMotion();
  useLocale();
  const [charCount, setCharCount] = useState(0);

  const demoLines = DEMO_LINE_KEYS.map((key) => t(key));
  const totalChars = demoLines.reduce((n, line) => n + line.length + 1, 0);

  useEffect(() => {
    if (reduced) {
      setCharCount(totalChars);
      return;
    }
    let count = 0;
    setCharCount(0);
    const id = window.setInterval(() => {
      count += 1;
      if (count > totalChars + 12) {
        count = 0; // hold ~ a beat past the end, then restart the loop
      }
      setCharCount(Math.min(count, totalChars));
    }, 55);
    return () => window.clearInterval(id);
  }, [reduced, totalChars]);

  // Map the flat char cursor back onto the four lines.
  let remaining = charCount;
  const shown = demoLines.map((line) => {
    const take = Math.max(0, Math.min(line.length, remaining));
    remaining -= line.length + 1; // +1 for the implicit newline between lines
    return line.slice(0, take);
  });
  const activeLine = shown.findIndex((text, i) => text.length < demoLines[i].length);
  const cursorLine = activeLine === -1 ? demoLines.length - 1 : activeLine;

  return (
    <p className="screen__lines" aria-hidden="true">
      {shown.map((text, i) => (
        <span
          key={DEMO_LINE_KEYS[i]}
          className={i === demoLines.length - 1 ? "screen__line screen__line--dim" : "screen__line"}
        >
          {text}
          {i === cursorLine && !reduced && <span className="screen__cursor" />}
          {i < demoLines.length - 1 && <br />}
        </span>
      ))}
    </p>
  );
}
