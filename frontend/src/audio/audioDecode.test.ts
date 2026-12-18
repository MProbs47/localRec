import { describe, expect, it } from "vitest";
import { AudioDecodeError, TARGET_SAMPLE_RATE } from "./audioDecode";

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

describe("TARGET_SAMPLE_RATE", () => {
  it("is the 16 kHz every model in this codebase consumes", () => {
    expect(TARGET_SAMPLE_RATE).toBe(16000);
  });
});
