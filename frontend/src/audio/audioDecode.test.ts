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
    // Users read the code aloud from the error screen; it must also survive wherever only the message is shown.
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

  // The pruning was deliberate (ADR-0005): the set locks which codes are still reachable.
  it("describes exactly the codes that are still reachable — no more, no fewer", () => {
    expect(Object.keys(AUDIO_DECODE_CODE_DESCRIPTIONS).sort()).toEqual([...ALL_CODES].sort());
  });

  it("descriptions are English support text, identical in every locale", () => {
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
