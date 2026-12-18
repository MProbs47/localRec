import { describe, expect, it } from "vitest";
import { selectRecorderMimeType, startOpusRecorder } from "./recorder";

describe("selectRecorderMimeType (container/codec feature detection, R9)", () => {
  it("picks audio/webm;codecs=opus when the browser supports it (Chromium/Firefox desktop)", () => {
    const isTypeSupported = (type: string) => type === "audio/webm;codecs=opus";
    expect(selectRecorderMimeType(isTypeSupported)).toBe("audio/webm;codecs=opus");
  });

  it("falls back to audio/mp4 when webm/opus is unsupported (Safari/iOS)", () => {
    const isTypeSupported = (type: string) => type === "audio/mp4";
    expect(selectRecorderMimeType(isTypeSupported)).toBe("audio/mp4");
  });

  it("prefers webm/opus over mp4 when both happen to be supported", () => {
    expect(selectRecorderMimeType(() => true)).toBe("audio/webm;codecs=opus");
  });

  it("returns undefined when nothing in the preferred list is supported, so the caller lets MediaRecorder pick its own default", () => {
    expect(selectRecorderMimeType(() => false)).toBeUndefined();
  });
});

describe("startOpusRecorder stop (#79)", () => {
  it("hands over the final chunk, then resolves stop() on the recorder's stop event", async () => {
    class FakeRecorder {
      static isTypeSupported = () => false;
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {}
      stop() {
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob(["tail"]) });
          this.onstop?.();
        }, 0);
      }
    }
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeRecorder;
    const chunks: Blob[] = [];
    const recorder = startOpusRecorder({ id: "s" }, { onChunk: (blob) => chunks.push(blob) });

    await recorder.stop();

    expect(chunks.map((blob) => blob.size)).toEqual([4]);
  });
});
