/**
 * Two columns of 18 segments, filled from the bottom by the *microphone* RMS
 * level, not transcription progress. The level comes through `getLevel`, not a
 * prop (a prop would re-render every frame); `setState` only when the discrete
 * 0–18 fill changes.
 */
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";

export interface VuMeterProps {
  /** Reads the latest smoothed mic level (~0..1). Called once per frame; must be cheap and allocation-free. */
  getLevel: () => number;
  active: boolean;
  segments?: number;
  columns?: number;
  restingSegments?: number;
  label?: string;
}

const DEFAULT_SEGMENTS = 18;
const DEFAULT_COLUMNS = 2;
const DEFAULT_RESTING = 2;

/** Speech RMS rarely approaches 1.0, so a modest gain + clamp keeps the meter lively without pinning it. Visual only. */
function levelToFill(level: number, segments: number): number {
  const gained = Math.min(1, Math.max(0, level) * 3.2);
  return Math.round(gained * segments);
}

export function VuMeter({
  getLevel,
  active,
  segments = DEFAULT_SEGMENTS,
  columns = DEFAULT_COLUMNS,
  restingSegments = DEFAULT_RESTING,
  label = t("vu.label"),
}: VuMeterProps) {
  const [fill, setFill] = useState(restingSegments);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) {
      setFill(restingSegments);
      return;
    }
    let lastFill = -1;
    const tick = () => {
      const next = Math.max(1, levelToFill(getLevel(), segments));
      if (next !== lastFill) {
        lastFill = next;
        setFill(next);
      }
      frameRef.current = requestAnimationFrame(tick);
    };
    frameRef.current = requestAnimationFrame(tick);
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [active, getLevel, segments, restingSegments]);

  // Segments render top-to-bottom in the DOM; fill counts from the bottom, so
  // segment index i (0 = top) is lit when it falls within the bottom `fill`.
  const columnIndices = Array.from({ length: columns }, (_, c) => c);
  const segIndices = Array.from({ length: segments }, (_, s) => s);

  return (
    <div className="vu" aria-hidden="true">
      {columnIndices.map((c) => (
        <div className="vu__col" key={c}>
          {segIndices.map((s) => {
            const litFromBottom = segments - s <= fill;
            return <span key={s} className={litFromBottom ? "vu__seg vu__seg--on" : "vu__seg"} />;
          })}
        </div>
      ))}
      {label && <span className="vu__label">{label}</span>}
    </div>
  );
}
