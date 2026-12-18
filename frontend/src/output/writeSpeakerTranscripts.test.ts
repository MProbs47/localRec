import { describe, expect, it } from "vitest";
import type { AlignedSegment } from "../diarization/align";
import type { AppendableFile, FileSink } from "./fileSink";
import { formatSrtWithSpeakers, formatTranscriptTextWithSpeakers } from "./speakerTranscript";
import { writeSpeakerTranscripts } from "./writeSpeakerTranscripts";

const BASE = "transkript-2026-12-18-1430";

// --- Fakes -------------------------------------------------------------
// In-memory FileSink: openFile() records the requested name and returns an
// AppendableFile that accumulates appended bytes; close() is tracked so
// tests can assert every opened file was also closed.

class FakeAppendableFile implements AppendableFile {
  chunks: Uint8Array[] = [];
  closed = false;
  /** When set, `append()` rejects with this error instead of recording data. */
  failAppendWith: Error | null = null;

  async append(data: Uint8Array): Promise<void> {
    if (this.failAppendWith) throw this.failAppendWith;
    this.chunks.push(data);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  text(): string {
    return new TextDecoder().decode(concat(this.chunks));
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

class FakeFileSink implements FileSink {
  readonly kind = "fallback" as const;
  readonly files = new Map<string, FakeAppendableFile>();
  readonly openedNames: string[] = [];
  /** The `options` each name was last opened with — these files are rewritten whole, so they must be opened truncating. */
  readonly openOptions = new Map<string, { truncate?: boolean } | undefined>();

  async openFile(name: string, options?: { truncate?: boolean }): Promise<AppendableFile> {
    this.openedNames.push(name);
    this.openOptions.set(name, options);
    const file = new FakeAppendableFile();
    this.files.set(name, file);
    return file;
  }

  async readFile(name: string): Promise<Blob> {
    const file = this.files.get(name);
    if (!file) throw new Error(`no such file: ${name}`);
    return new Blob([file.text()]);
  }
}

const seg = (
  text: string,
  startMs: number,
  endMs: number,
  speaker: number | null,
): AlignedSegment => ({
  text,
  startMs,
  endMs,
  speaker,
});

describe("writeSpeakerTranscripts (U18/U21, SD-2/SD-3)", () => {
  it("opens <base>-sprecher.txt and <base>-sprecher.srt, writes the full formatted content once, and closes both", async () => {
    const sink = new FakeFileSink();
    const segments = [
      seg("hallo", 0, 1000, 0),
      seg("welt", 1000, 2000, 0),
      seg("gut danke", 2000, 3000, 1),
    ];

    await writeSpeakerTranscripts(sink, BASE, segments);

    expect(sink.openedNames).toEqual([
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430-sprecher.srt",
    ]);

    const txt = sink.files.get("transkript-2026-12-18-1430-sprecher.txt")!;
    const srt = sink.files.get("transkript-2026-12-18-1430-sprecher.srt")!;

    expect(txt.chunks).toHaveLength(1); // a single one-shot append
    expect(srt.chunks).toHaveLength(1);

    expect(txt.text()).toBe(formatTranscriptTextWithSpeakers(segments));
    expect(srt.text()).toBe(formatSrtWithSpeakers(segments));

    expect(txt.closed).toBe(true);
    expect(srt.closed).toBe(true);
  });

  /**
   * The names are fixed, `AppendableFile` appends, and this call writes the
   * WHOLE document — so without truncate a re-run ("Neu erkennen" with a
   * stated speaker count, or a second recording annotated into the same
   * folder) left two complete speaker transcripts in one file.
   */
  it("opens both speaker files truncating, so a re-run replaces rather than appends", async () => {
    const sink = new FakeFileSink();
    const segments = [seg("hallo", 0, 1000, 0), seg("gut danke", 1000, 2000, 1)];

    await writeSpeakerTranscripts(sink, BASE, segments);
    await writeSpeakerTranscripts(sink, BASE, segments);

    expect(sink.openOptions.get("transkript-2026-12-18-1430-sprecher.txt")).toEqual({
      truncate: true,
    });
    expect(sink.openOptions.get("transkript-2026-12-18-1430-sprecher.srt")).toEqual({
      truncate: true,
    });
    // The fake hands out a fresh file per open, so this asserts the second run
    // wrote a whole document rather than a doubled one — the real sinks make
    // that true by emptying the file first.
    expect(sink.files.get("transkript-2026-12-18-1430-sprecher.txt")!.text()).toBe(
      formatTranscriptTextWithSpeakers(segments),
    );
  });
});

describe("writeSpeakerTranscripts (U18/U21, SD-2/SD-3)", () => {
  it("names both files after the given base", async () => {
    const sink = new FakeFileSink();
    await writeSpeakerTranscripts(sink, "meeting-2026", [seg("hi", 0, 1000, 0)]);

    expect(sink.openedNames).toEqual(["meeting-2026-sprecher.txt", "meeting-2026-sprecher.srt"]);
  });

  it("honors a custom speakerName resolver in both outputs", async () => {
    const sink = new FakeFileSink();
    const segments = [seg("hi", 0, 1000, 0), seg("yo", 1000, 2000, 1)];
    const speakerName = (s: number) => ["Anna", "Ben"][s];

    await writeSpeakerTranscripts(sink, BASE, segments, { speakerName });

    const txt = sink.files.get("transkript-2026-12-18-1430-sprecher.txt")!;
    const srt = sink.files.get("transkript-2026-12-18-1430-sprecher.srt")!;

    expect(txt.text()).toBe(formatTranscriptTextWithSpeakers(segments, speakerName));
    expect(txt.text()).toContain("Anna: hi");
    expect(txt.text()).toContain("Ben: yo");

    expect(srt.text()).toBe(formatSrtWithSpeakers(segments, speakerName));
    expect(srt.text()).toContain("Anna: hi");
    expect(srt.text()).toContain("Ben: yo");
  });

  /**
   * Ticket #18: `SessionController`'s per-run rename map only knows names
   * it has actually been given — an un-renamed speaker's resolver call
   * returns `undefined` rather than the generic label, so `src/session/`
   * never has to compute "Sprecher N" ("speaker N") itself (the i18n boundary,
   * `trust/i18nBoundary.ts`). This proves the output layer still fills that
   * gap in with the ordinary default.
   */
  it("a speakerName resolver returning undefined for one speaker falls back to the generic label for just that speaker", async () => {
    const sink = new FakeFileSink();
    const segments = [seg("hi", 0, 1000, 0), seg("yo", 1000, 2000, 1)];
    const speakerName = (s: number) => (s === 0 ? "Anna" : undefined);

    await writeSpeakerTranscripts(sink, BASE, segments, { speakerName });

    const txt = sink.files.get("transkript-2026-12-18-1430-sprecher.txt")!;
    expect(txt.text()).toContain("Anna: hi");
    expect(txt.text()).toContain("Sprecher 2: yo");
  });
});

describe("writeSpeakerTranscripts (U18/U21, SD-2/SD-3)", () => {
  it("SD-3: an all-null-speaker transcript has no speaker prefixes in the txt output", async () => {
    const sink = new FakeFileSink();
    const segments = [seg("hallo", 0, 1000, null), seg("welt", 1000, 2000, null)];

    await writeSpeakerTranscripts(sink, BASE, segments);

    const txt = sink.files.get("transkript-2026-12-18-1430-sprecher.txt")!;
    expect(txt.text()).not.toMatch(/Sprecher \d+:/);
    expect(txt.text()).toBe(formatTranscriptTextWithSpeakers(segments));

    const srt = sink.files.get("transkript-2026-12-18-1430-sprecher.srt")!;
    expect(srt.text()).not.toMatch(/Sprecher \d+:/);
  });

  it("closes both handles and does not leave the srt file empty-and-open when the txt append rejects", async () => {
    const sink = new FakeFileSink();
    const segments = [seg("hallo", 0, 1000, 0), seg("gut danke", 1000, 2000, 1)];
    const boom = new Error("disk full");

    // Rig the txt file (opened first) to fail its append.
    const originalOpenFile = sink.openFile.bind(sink);
    sink.openFile = async (name: string, options?: { truncate?: boolean }) => {
      const file = await originalOpenFile(name, options);
      if (name === "transkript-2026-12-18-1430-sprecher.txt") {
        (file as FakeAppendableFile).failAppendWith = boom;
      }
      return file;
    };

    await expect(writeSpeakerTranscripts(sink, BASE, segments)).rejects.toThrow("disk full");

    const txt = sink.files.get("transkript-2026-12-18-1430-sprecher.txt")!;
    const srt = sink.files.get("transkript-2026-12-18-1430-sprecher.srt")!;

    expect(txt.closed).toBe(true);
    expect(srt.closed).toBe(true);
  });
});
