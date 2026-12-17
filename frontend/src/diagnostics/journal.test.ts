/**
 * The Diagnostics Journal contract (`docs/specs/diagnostics-journal.md`).
 * Expected values are written out by hand from the spec's criteria, never
 * computed the way the journal computes them.
 */
import { describe, expect, it } from "vitest";
import { createDiagnosticsJournal } from "./journal";

/** A clock the test moves by hand; the journal reads it at creation and at every append. */
function handClock(start: number) {
  let value = start;
  return { now: () => value, set: (next: number) => (value = next) };
}

describe("Diagnostics Journal: entry and clock", () => {
  it("stores code, detail and the offset since the journal was created, oldest first", () => {
    const clock = handClock(5000.9);
    const journal = createDiagnosticsJournal({ now: clock.now });

    clock.set(5012.4);
    journal.append("LIVE_WINDOW_SKIPPED", "decoder busy");
    clock.set(6500.95);
    journal.append("PCM_CHUNK_REJECTED");

    expect(journal.entries()).toEqual([
      { code: "LIVE_WINDOW_SKIPPED", detail: "decoder busy", offsetMs: 11 },
      { code: "PCM_CHUNK_REJECTED", detail: "", offsetMs: 1500 },
    ]);
  });

  it("never reports a negative offset when the clock steps back", () => {
    const clock = handClock(1000);
    const journal = createDiagnosticsJournal({ now: clock.now });

    clock.set(400);
    journal.append("MODEL_PREFETCH_FAILED");

    expect(journal.entries()[0].offsetMs).toBe(0);
  });

  it("ignores a code outside the closed list without throwing", () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });

    expect(() => journal.append("NOT_A_JOURNAL_CODE", "x")).not.toThrow();

    expect(journal.entries()).toEqual([]);
  });

  it("keeps two journals apart", () => {
    const first = createDiagnosticsJournal({ now: () => 0 });
    const second = createDiagnosticsJournal({ now: () => 0 });

    first.append("SPEAKER_PASS_STATS", "segments 4");

    expect(second.entries()).toEqual([]);
  });
});

describe("Diagnostics Journal: bound", () => {
  it("drops the oldest entries past the limit and keeps the newest in order", () => {
    const journal = createDiagnosticsJournal({ now: () => 0 });

    for (let i = 1; i <= 203; i++) journal.append("LIVE_WINDOW_SKIPPED", `window ${i}`);

    const entries = journal.entries();
    expect(entries).toHaveLength(200);
    expect(entries[0].detail).toBe("window 4");
    expect(entries[199].detail).toBe("window 203");
  });
});

/** What the journal stores for one detail. */
function stored(detail: string): string {
  const journal = createDiagnosticsJournal({ now: () => 0 });
  journal.append("MODEL_CACHE_STORE_REFUSED", detail);
  return journal.entries()[0].detail;
}

describe("Diagnostics Journal: a detail is cut where a directory or URL shows", () => {
  it.each([
    ["a POSIX path", "cannot read /home/someone/recordings/talk.webm now", "cannot read"],
    ["a Windows path", "cannot read C:\\Users\\someone\\talk.webm now", "cannot read"],
    ["an https URL", "Failed to fetch https://h/a.onnx", "Failed to fetch"],
    ["a localhost URL", "GET http://localhost:5173/models/a.onnx refused", "GET"],
    ["a blob URL", "revoked blob:https://h/0f1e-22 early", "revoked"],
    ["a file URL", "denied file:///C:/Users/someone/talk.webm here", "denied"],
    ["a path with spaces", "cannot read /home/someone/My Talk Final.webm", "cannot read"],
  ])("keeps only the words before %s", (_name, detail, expected) => {
    expect(stored(detail)).toBe(expected);
  });

  it("keeps a source location shortened to file, line and column, and the words after it", () => {
    expect(stored("threw at Name.tsx?v=1:19:17 twice")).toBe("threw at Name.tsx:19:17 twice");
    expect(stored("threw at https://h/assets/worker-abc.js:1:2 twice")).toBe(
      "threw at worker-abc.js:1:2 twice",
    );
  });
});

describe("Diagnostics Journal: a detail holds no file name and stays short", () => {
  it("drops a bare file name and keeps the words around it", () => {
    expect(stored("could not open talk.webm twice")).toBe("could not open twice");
    expect(stored("model a.onnx missing")).toBe("model missing");
  });

  it("keeps numbers with a decimal point", () => {
    expect(stored("kept 12.5 of 30.25 s")).toBe("kept 12.5 of 30.25 s");
  });

  it("stores one line of at most 200 characters", () => {
    const long = `first line\nsecond line ${"x".repeat(300)}`;

    const detail = stored(long);

    expect(detail).not.toMatch(/[\r\n]/);
    expect(detail.startsWith("first line second line x")).toBe(true);
    expect(detail.length).toBe(200);
  });
});
