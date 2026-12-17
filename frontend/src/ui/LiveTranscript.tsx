/**
 * The virtualized live transcript display (R2 + R14).
 *
 * Reads `store` via `useSyncExternalStore` and renders only the
 * scrolled-into-view window through `@tanstack/react-virtual`, so tens of
 * thousands of segments stay cheap to render. Each row is
 * `React.memo`-wrapped and keyed by the store's stable `seq`, so a new
 * segment re-renders only the viewport-sized set of rows the virtualizer
 * mounts/updates.
 *
 * Whisper has no interim tier (KTD-W2): nothing finalizes progressively, so
 * there is no second "in progress" tier here, only the finalized log.
 *
 * Auto-scroll follows new finalized segments; scrolling up pauses it and
 * surfaces a `↓ LIVE` button that resumes it. `prefers-reduced-motion` drops
 * the scroll animation to instant.
 *
 * a11y: `.transcript__final` is `aria-live="polite"`. Known, accepted
 * limitation: virtualization means off-screen finalized rows are not in the
 * DOM at all, so a screen reader only ever hears segments that scrolled
 * through the live region while attached.
 */

import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { t } from "../i18n";
import type { TranscriptSegment, TranscriptStore } from "../output/transcriptStore";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

export interface LiveTranscriptProps {
  /** Store holding the finalized log (R14) — lives outside this component's render path; see `transcriptStore.ts`. */
  store: TranscriptStore;
  /** Row height (px) fed to the virtualizer's `estimateSize`. Also the deterministic-window knob for tests, since jsdom has no real layout to measure against. */
  rowHeightPx?: number;
  className?: string;
}

const DEFAULT_ROW_HEIGHT_PX = 28;
/** How far (px) from the bottom the user has to scroll before auto-scroll pauses and `↓ LIVE` appears. */
const AUTO_SCROLL_THRESHOLD_PX = 48;
const OVERSCAN_ROWS = 8;

// Structural only (layout/scroll, not design — colors/fonts/spacing stay
// theme.css's job). `flex`+`minHeight:0` is what lets `.transcript__final`
// actually scroll within whatever height an ancestor gives `.transcript`: a
// flex child needs `min-height: 0` to shrink below its content size instead
// of the scrollable area silently growing to fit everything.
const ROOT_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
};

const SCROLL_CONTAINER_STYLE: CSSProperties = {
  position: "relative",
  overflowY: "auto",
  flex: "1 1 auto",
  minHeight: 0,
};

// Whisper blocks are multi-line (a whole ~12s window of speech), not the
// one-liner word-segments the old model produced — so rows MUST be measured,
// not assumed to be `rowHeightPx` tall, or a 3-line block gets placed in a
// 1-line slot and consecutive blocks overlap. Falls back to `rowHeightPx`
// when the environment reports 0 height (jsdom has no layout — keeps the
// tests' deterministic row window intact); a real browser returns the true
// wrapped height.
function measuredHeightOr(element: Element, fallbackPx: number): number {
  const height = element.getBoundingClientRect().height;
  return height > 0 ? height : fallbackPx;
}

function isNearBottom(el: HTMLElement): boolean {
  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  return distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX;
}

export function LiveTranscript({
  store,
  rowHeightPx = DEFAULT_ROW_HEIGHT_PX,
  className,
}: LiveTranscriptProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const segments = snapshot.segments;

  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const prefersReducedMotion = usePrefersReducedMotion();

  const getScrollElement = useCallback(() => scrollElementRef.current, []);
  const estimateSize = useCallback(() => rowHeightPx, [rowHeightPx]);

  const measureElement = useCallback(
    (element: Element) => measuredHeightOr(element, rowHeightPx),
    [rowHeightPx],
  );

  const virtualizer = useVirtualizer({
    count: segments.length,
    getScrollElement,
    estimateSize,
    measureElement,
    overscan: OVERSCAN_ROWS,
  });

  // Follows new segments as they finalize, unless the user scrolled up
  // (handleScroll below). Reduced motion drops the animation, not the
  // scroll itself — the view must still land at the newest segment.
  useEffect(() => {
    if (!autoScroll || segments.length === 0) return;
    virtualizer.scrollToEnd({ behavior: prefersReducedMotion ? "auto" : "smooth" });
  }, [segments.length, autoScroll, virtualizer, prefersReducedMotion]);

  const handleScroll = useCallback(() => {
    const el = scrollElementRef.current;
    if (el) setAutoScroll(isNearBottom(el));
  }, []);

  const jumpToLive = useCallback(() => {
    setAutoScroll(true);
    virtualizer.scrollToEnd({ behavior: prefersReducedMotion ? "auto" : "smooth" });
  }, [virtualizer, prefersReducedMotion]);

  return (
    <TranscriptView
      className={className}
      prefersReducedMotion={prefersReducedMotion}
      scrollElementRef={scrollElementRef}
      onScroll={handleScroll}
      autoScroll={autoScroll}
      onJumpToLive={jumpToLive}
      segments={segments}
      virtualizer={virtualizer}
    />
  );
}

interface TranscriptViewProps {
  className: string | undefined;
  prefersReducedMotion: boolean;
  scrollElementRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  autoScroll: boolean;
  onJumpToLive: () => void;
  segments: readonly TranscriptSegment[];
  virtualizer: Virtualizer<HTMLDivElement, Element>;
}

function TranscriptView({
  className,
  prefersReducedMotion,
  scrollElementRef,
  onScroll,
  autoScroll,
  onJumpToLive,
  segments,
  virtualizer,
}: TranscriptViewProps) {
  const rootClassName = [
    "transcript",
    prefersReducedMotion && "transcript--reduced-motion",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={rootClassName} style={ROOT_STYLE}>
      <div
        className="transcript__final"
        ref={scrollElementRef}
        onScroll={onScroll}
        aria-live="polite"
        style={SCROLL_CONTAINER_STYLE}
      >
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const segment = segments[virtualRow.index];
            if (!segment) return null;
            return (
              <TranscriptRow
                key={segment.seq}
                segment={segment}
                index={virtualRow.index}
                offsetPx={virtualRow.start}
                measureRef={virtualizer.measureElement}
              />
            );
          })}
        </div>
      </div>

      {!autoScroll && (
        <button type="button" className="transcript__live-jump" onClick={onJumpToLive}>
          {t("transcript.jumpToLive")}
        </button>
      )}
    </div>
  );
}

interface TranscriptRowProps {
  segment: TranscriptSegment;
  /** The virtualizer's `virtualRow.index` — needed as `data-index` so the virtualizer's dynamic measurement can map the measured element back to its row. */
  index: number;
  /** The virtualizer's `virtualRow.start` — a plain number, not a `style` object. Deliberate: an inline `style={{...}}` object literal gets a fresh identity on every parent render regardless of whether its *contents* changed, which would defeat `React.memo`'s shallow prop comparison below even for rows whose position didn't move. Primitives compare by value, so memo correctly bails when neither `segment` nor `offsetPx` changed. */
  offsetPx: number;
  /** `virtualizer.measureElement` (stable identity) — attached as the row's `ref` so the virtualizer measures its real (wrapped, multi-line) height instead of assuming `rowHeightPx`. */
  measureRef: (element: Element | null) => void;
}

/**
 * `React.memo`-wrapped so an unrelated new segment (which only changes
 * `segments.length`/the virtualizer's item list, not this row's own
 * `segment`/`offsetPx` props) doesn't re-render every already-mounted row —
 * the store guarantees `segment` keeps its object identity across later
 * appends (`transcriptStore.ts`), so memo's shallow prop comparison
 * actually bails. `data-render-count` is a lightweight, harmless-in-
 * production render counter that makes that bail-out directly assertable
 * in tests without reaching for React internals.
 */
const TranscriptRow = memo(function TranscriptRow({
  segment,
  index,
  offsetPx,
  measureRef,
}: TranscriptRowProps) {
  const renderCount = useRef(0);
  renderCount.current += 1;
  const style: CSSProperties = {
    position: "absolute",
    top: 0,
    left: 0,
    width: "100%",
    transform: `translateY(${offsetPx}px)`,
  };
  return (
    <div
      ref={measureRef}
      data-index={index}
      className="transcript__row"
      style={style}
      data-seq={segment.seq}
      data-render-count={renderCount.current}
    >
      {segment.text}
    </div>
  );
});
