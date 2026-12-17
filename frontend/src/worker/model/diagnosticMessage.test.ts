import { describe, expect, it } from "vitest";
import { diagnosticMessage } from "./diagnosticMessage";

// The one message both workers post to the main thread for the Diagnostics
// Journal: a code and a structured-clone-safe string detail, never an Error
// object and never a timestamp (the main thread stamps on receipt).
describe("diagnosticMessage", () => {
  it("carries the message of an Error as the detail", () => {
    expect(diagnosticMessage("TRANSCRIPTION_WORKER_REJECTION", new Error("boom"))).toEqual({
      type: "diagnostic",
      code: "TRANSCRIPTION_WORKER_REJECTION",
      detail: "boom",
    });
  });

  it("carries the string form of anything that is not an Error", () => {
    expect(diagnosticMessage("DIARIZATION_WORKER_REJECTION", 42)).toEqual({
      type: "diagnostic",
      code: "DIARIZATION_WORKER_REJECTION",
      detail: "42",
    });
  });

  it("passes a string detail through unchanged", () => {
    expect(diagnosticMessage("SPEAKER_PASS_STATS", "segments=3 reliable=3")).toEqual({
      type: "diagnostic",
      code: "SPEAKER_PASS_STATS",
      detail: "segments=3 reliable=3",
    });
  });
});
