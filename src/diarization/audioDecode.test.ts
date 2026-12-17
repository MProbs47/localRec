/**
 * What is left of this module after plan 011 retired the whole-file decode: the
 * coded failure taxonomy the error screen renders. The behaviour that used to
 * be tested here — the injected `decodeAudioData` seam, the `AudioContext`
 * routing, the downmix and the resample — moved to `audio/pcmRangeSource.ts`
 * and `audio/fileRangeReader.ts` and is covered by their own tests, including
 * the four failure gates that now produce these codes.
 */
import { describe, expect, it } from "vitest";
import {
  AUDIO_DECODE_CODE_DESCRIPTIONS,
  AudioDecodeError,
  type AudioDecodeErrorCode,
  TARGET_SAMPLE_RATE,
} from "./audioDecode";

const ALL_CODES: AudioDecodeErrorCode[] = [
  "AUDIO_EMPTY_FILE",
  "AUDIO_DECODE_REJECTED",
  "AUDIO_NO_AUDIO_TRACK",
  "AUDIO_RANGE_READ_FAILED",
];

describe("AudioDecodeError", () => {
  it("carries the code as data and prefixes the message with it", () => {
    const cause = new Error("Assertion failed: unexpected EBML id");
    const error = new AudioDecodeError(
      "AUDIO_DECODE_REJECTED",
      "the container could not be opened",
      { cause },
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("AudioDecodeError");
    expect(error.code).toBe("AUDIO_DECODE_REJECTED");
    // The code is readable in the message too — a user reads it out loud from
    // the error screen, and it also has to survive a bare `console.error`.
    expect(error.message).toBe("AUDIO_DECODE_REJECTED: the container could not be opened");
    expect(error.cause).toBe(cause);
  });

  it("carries the copy-paste report when the reader collected one, and nothing when it did not", () => {
    expect(new AudioDecodeError("AUDIO_EMPTY_FILE", "no bytes").details).toBeUndefined();
    expect(
      new AudioDecodeError("AUDIO_EMPTY_FILE", "no bytes", {
        details: "localRec audio report\ncode: …",
      }).details,
    ).toContain("localRec audio report");
  });
});

describe("the code taxonomy", () => {
  it("every code has a short English description for the error screen", () => {
    for (const code of ALL_CODES) {
      const description = AUDIO_DECODE_CODE_DESCRIPTIONS[code];
      expect(description, code).toBeTruthy();
      // One line, display-sized: the screen has room for about three.
      expect(description.length, code).toBeLessThanOrEqual(100);
      expect(description, code).not.toContain("\n");
    }
  });

  /**
   * The pruning was a decision, not an oversight (see the module header): the
   * `AudioContext` codes cannot occur now that no context is opened, and the
   * two read/empty codes were superseded by ones that say more. This locks the
   * surviving set so a code cannot quietly come back unreachable, or a
   * reachable one be dropped.
   */
  it("describes exactly the codes that are still reachable — no more, no fewer", () => {
    expect(Object.keys(AUDIO_DECODE_CODE_DESCRIPTIONS).sort()).toEqual([...ALL_CODES].sort());
  });

  it("descriptions are English support text, identical in every locale", () => {
    // Deliberately not translated (owner's call): a report that reads the same
    // for every user is one that can be compared and pasted into an issue.
    for (const code of ALL_CODES) {
      expect(AUDIO_DECODE_CODE_DESCRIPTIONS[code]).toMatch(/^[\x20-\x7E’]+$/);
    }
  });
});

describe("TARGET_SAMPLE_RATE", () => {
  it("is the 16 kHz every model in this codebase consumes", () => {
    expect(TARGET_SAMPLE_RATE).toBe(16000);
  });
});
