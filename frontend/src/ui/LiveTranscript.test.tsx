// @vitest-environment jsdom
/**
 * U8 reality boundary: jsdom has no layout engine, so the virtualizer would
 * measure 0. A prototype-level `offsetHeight`/`offsetWidth` shim scoped to
 * `.transcript__final` fixes a predictable window; pixel-exact scrolling is a
 * declared manual milestone.
 */

import { cleanup, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TranscriptStore } from "../output/transcriptStore";
import { LiveTranscript } from "./LiveTranscript";

const ROW_HEIGHT_PX = 20;
const VIEWPORT_HEIGHT_PX = 200;
const VIEWPORT_WIDTH_PX = 800;

function seedSegments(store: TranscriptStore, count: number, offset = 0) {
  for (let i = offset; i < offset + count; i += 1) {
    store.append({ text: `segment ${i}`, startMs: i * 1000, endMs: i * 1000 + 900 });
  }
}

/** jsdom has no `matchMedia`; reduced motion is stubbed "on" so scroll assertions do not depend on animation timing (§9). */
function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });
}

beforeAll(() => {
  // Scoped by class name (not a blanket override) so rows themselves keep
  // reading 0, matching real virtualized-row behavior (their size comes
  // from `estimateSize`/`rowHeightPx`, not measured layout).
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("transcript__final") ? VIEWPORT_HEIGHT_PX : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("transcript__final") ? VIEWPORT_WIDTH_PX : 0;
    },
  });
});

beforeEach(() => {
  stubMatchMedia(true);
});

afterEach(() => {
  // UNMOUNT, not just wipe: `globals` is off, so testing-library's automatic
  // cleanup never registers. A wiped-but-mounted tree left the virtualizer's
  // pending isScrolling debounce (150 ms) alive past the jsdom teardown —
  // "window is not defined" from Timeout._onTimeout, a rare full-suite flake.
  cleanup();
});

describe("LiveTranscript (U8: virtualized finalized log)", () => {
  it("renders only a bounded window of DOM rows out of 40,000 stored segments (R14)", () => {
    const store = new TranscriptStore();
    seedSegments(store, 40_000);

    const { container } = render(<LiveTranscript store={store} rowHeightPx={ROW_HEIGHT_PX} />);

    const rows = container.querySelectorAll(".transcript__row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  });

  it("does not re-render existing rows when one new segment is appended (memoization, R14)", () => {
    const store = new TranscriptStore();
    seedSegments(store, 5); // small enough that all 5 sit inside the fixed viewport + overscan

    const { container } = render(<LiveTranscript store={store} rowHeightPx={ROW_HEIGHT_PX} />);

    const renderCountsBefore = new Map<string, string>();
    container.querySelectorAll(".transcript__row").forEach((row) => {
      renderCountsBefore.set(row.getAttribute("data-seq")!, row.getAttribute("data-render-count")!);
    });
    expect(renderCountsBefore.size).toBe(5);
    expect([...renderCountsBefore.values()]).toEqual(["1", "1", "1", "1", "1"]);

    act(() => {
      store.append({ text: "segment 5", startMs: 5000, endMs: 5900 });
    });

    const rowsAfter = container.querySelectorAll(".transcript__row");
    expect(rowsAfter.length).toBe(6);
    rowsAfter.forEach((row) => {
      const seq = row.getAttribute("data-seq")!;
      const renderCount = row.getAttribute("data-render-count")!;
      if (renderCountsBefore.has(seq)) {
        expect(renderCount).toBe(renderCountsBefore.get(seq));
      } else {
        expect(seq).toBe("5");
        expect(renderCount).toBe("1");
      }
    });
  });
});

describe("LiveTranscript (U8: virtualized finalized log)", () => {
  it("shows ↓ LIVE and pauses auto-scroll once the user scrolls away from the bottom, and jumping back re-enables it", () => {
    const store = new TranscriptStore();
    seedSegments(store, 30);

    const { container } = render(<LiveTranscript store={store} rowHeightPx={ROW_HEIGHT_PX} />);
    const scrollElement = container.querySelector(".transcript__final") as HTMLElement;

    expect(container.querySelector(".transcript__live-jump")).toBeNull();

    act(() => {
      Object.defineProperty(scrollElement, "scrollTop", { configurable: true, value: 0 });
      Object.defineProperty(scrollElement, "scrollHeight", { configurable: true, value: 5_000 });
      Object.defineProperty(scrollElement, "clientHeight", {
        configurable: true,
        value: VIEWPORT_HEIGHT_PX,
      });
      scrollElement.dispatchEvent(new window.Event("scroll"));
    });

    const jumpButton = container.querySelector(".transcript__live-jump");
    expect(jumpButton).not.toBeNull();
    expect(jumpButton?.textContent).toContain("LIVE");

    act(() => {
      (jumpButton as HTMLButtonElement).click();
    });

    expect(container.querySelector(".transcript__live-jump")).toBeNull();
  });
});

describe("LiveTranscript (U8: virtualized finalized log)", () => {
  it('marks the finalized log aria-live="polite" (§9)', () => {
    const store = new TranscriptStore();
    seedSegments(store, 2);

    const { container } = render(<LiveTranscript store={store} rowHeightPx={ROW_HEIGHT_PX} />);

    const finalRegion = container.querySelector(".transcript__final");
    expect(finalRegion?.getAttribute("aria-live")).toBe("polite");
  });

  it("adds transcript--reduced-motion when prefers-reduced-motion matches, and omits it otherwise (§9)", () => {
    const store = new TranscriptStore();

    stubMatchMedia(true);
    const reduced = render(<LiveTranscript store={store} rowHeightPx={ROW_HEIGHT_PX} />);
    expect(
      reduced.container
        .querySelector(".transcript")
        ?.classList.contains("transcript--reduced-motion"),
    ).toBe(true);
    reduced.unmount();

    stubMatchMedia(false);
    const normal = render(<LiveTranscript store={store} rowHeightPx={ROW_HEIGHT_PX} />);
    expect(
      normal.container
        .querySelector(".transcript")
        ?.classList.contains("transcript--reduced-motion"),
    ).toBe(false);
    normal.unmount();
  });
});

// Pixel-exact scroll smoothness is the plan's declared manual milestone (U8),
// not reproducible in jsdom.
