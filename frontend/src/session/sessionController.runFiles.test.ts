/** Ticket: one base name per Run. The speaker outputs and the download list follow the CURRENT Run's base. */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { FallbackSink } from "../output/fileSink";
import { decode, fakeFallbackFileOpener } from "../output/fileSink.harness";
import { RecordingCoordinator } from "./recordingCoordinator";
import { makeController } from "./sessionController.harness";
import { flush, PASS_WITH_TIMELINE, START_RECORD } from "./sessionController.pass.harness";

/** A controller over the REAL coordinator and a REAL `FallbackSink` per Run; every Run's sink shares one fake OPFS root, as in the browser. */
function controllerOverRealOutput() {
  // LOCAL wall-clock time, so the expected base names are literals in every time zone.
  let clock = new Date(2026, 11, 18, 14, 30).getTime();
  const opfs = fakeFallbackFileOpener();
  let emitChunk: (chunk: Blob) => void = () => {};
  const harness = makeController({
    createCoordinator: (deps) =>
      new RecordingCoordinator({
        ...deps,
        now: () => clock,
        // No `window` in this node-environment suite; the heartbeat is not what these tests observe.
        setIntervalImpl: () => 1,
        clearIntervalImpl: () => {},
      }),
    createSink: async () => new FallbackSink(opfs.opener),
    startRecorder: (_stream, { onChunk }) => {
      emitChunk = onChunk;
      return { stop() {} };
    },
    runPass: async () => PASS_WITH_TIMELINE,
  });
  const recordRun = async (hours: number, minutes: number, text: string) => {
    clock = new Date(2026, 11, 18, hours, minutes).getTime();
    await harness.controller.start(START_RECORD);
    emitChunk(new Blob([`audio ${text}`]));
    harness.transcriptStore.append({ text, startMs: 0, endMs: 900 });
    await flush(); // `writeChunk` awaits arrayBuffer()
    await harness.controller.stop();
  };
  const opfsText = (name: string) => decode(opfs.handles.get(name)?.bytes ?? new Uint8Array());
  return { ...harness, recordRun, opfsText };
}

describe("SessionController — the current Run's files", () => {
  it("speaker detection and a rename write the Run's own -sprecher files, and the downloads offer exactly that Run's files", async () => {
    const h = controllerOverRealOutput();
    await h.recordRun(14, 30, "Hallo Welt");

    await h.controller.annotate();
    h.controller.renameSpeaker(0, "Anna");
    await flush();

    expect(h.opfsText("transkript-2026-12-18-1430-sprecher.txt")).toContain("Anna: Hallo Welt");
    expect(h.opfsText("transkript-2026-12-18-1430-sprecher.srt")).toContain("Anna: Hallo Welt");
    expect([...(await h.controller.collectDownloads()).keys()].sort()).toEqual([
      "transkript-2026-12-18-1430-sprecher.srt",
      "transkript-2026-12-18-1430-sprecher.txt",
      "transkript-2026-12-18-1430.srt",
      "transkript-2026-12-18-1430.txt",
      "transkript-2026-12-18-1430.webm",
    ]);
  });

  it("a second Run's speaker detection and rename leave the first Run's speaker files untouched", async () => {
    const h = controllerOverRealOutput();
    await h.recordRun(14, 30, "Erster Lauf");
    await h.controller.annotate();
    const firstSpeakerText = h.opfsText("transkript-2026-12-18-1430-sprecher.txt");

    await h.recordRun(14, 31, "Zweiter Lauf");
    await h.controller.annotate();
    h.controller.renameSpeaker(0, "Anna");
    await flush();

    expect(firstSpeakerText).toContain("Sprecher 1: Erster Lauf");
    expect(h.opfsText("transkript-2026-12-18-1430-sprecher.txt")).toBe(firstSpeakerText);
    expect(h.opfsText("transkript-2026-12-18-1431-sprecher.txt")).toContain("Anna: Zweiter Lauf");
  });
});
