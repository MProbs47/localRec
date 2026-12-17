/**
 * The virtualized live transcript (R2 + R14): `store` via
 * `useSyncExternalStore`, only the in-view window rendered through
 * `@tanstack/react-virtual`; rows are `React.memo`-wrapped and keyed by the
 * store's stable `seq`.
 *
 * Whisper has no interim tier (KTD-W2): only the finalized log is shown.
 * Scrolling up pauses auto-scroll and shows `↓ LIVE`;
 * prefers-reduced-motion makes the scroll instant.
 *
 * a11y, known and accepted: `.transcript__final` is `aria-live="polite"`, but
 * virtualization keeps off-screen rows out of the DOM, so a screen reader only
 * hears segments that scrolled through while attached.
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
  store: TranscriptStore;
  rowHeightPx?: number;
  className?: string;
}

const DEFAULT_ROW_HEIGHT_PX = 28;
/** How far (px) from the bottom the user has to scroll before auto-scroll pauses and `↓ LIVE` appears. */
const AUTO_SCROLL_THRESHOLD_PX = 48;
const OVERSCAN_ROWS = 8;

// Structural only (layout/scroll) — colours, fonts, spacing stay in theme.css.
// `flex` + `minHeight: 0` lets `.transcript__final` scroll inside the height an
// ancestor gives it: a flex child needs `min-height: 0` to shrink below its content.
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

// Whisper blocks are multi-line, so rows MUST be measured, not assumed
// `rowHeightPx` tall, or consecutive blocks overlap. Falls back to
// `rowHeightPx` when the environment reports 0 height (jsdom).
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

  // Follows new segments unless the user scrolled up. Reduced motion drops the
  // animation, not the scroll: the view must still land at the newest segment.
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
  index: number;
  /** A plain number, not a `style` object: a fresh object literal per render would defeat `React.memo`'s shallow comparison. */
  offsetPx: number;
  measureRef: (element: Element | null) => void;
}

/**
 * `React.memo` bails out only because the store keeps each `segment`'s object
 * identity across appends (`transcriptStore.ts`). `data-render-count` makes
 * that bail-out assertable in tests.
 */
const TranscriptRow = memo(function TranscriptRow({
  segment,
  index,
  offsetPx,
  measureRef,
}: TranscriptRowProps) {
  const renderCount = useRef(0);
  renderCount.current += 1;
  // Structural only (layout/scroll) — colours, fonts, spacing stay in theme.css.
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
      // `data-index` is required: the virtualizer's measurement maps the element back to its row.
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
