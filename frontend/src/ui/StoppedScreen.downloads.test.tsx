// @vitest-environment jsdom
/**
 * Ticket 85: on browser storage the speaker files are offered as downloads. A
 * rename rewrites `-sprecher.*` in storage (SD-2), so what the user downloads
 * AFTER a rename must carry the new name, not a snapshot taken when the
 * annotation status last changed.
 *
 * Pinned as the outcome only, so the mechanism stays open: whatever anchor is
 * activated for the file (the visible link itself, or one created at click
 * time), the Blob behind its object URL is read and must hold the new name.
 * The fake `collectDownloads` reads the "storage" when it is called, as the
 * real collector reads the sink: after the rename it returns the renamed file.
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlignedSegment } from "../diarization/align";
import { TranscriptStore } from "../output/transcriptStore";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { StoppedScreen } from "./StoppedScreen";

const SPEAKER_FILE = "transkript-2026-12-18-1430-sprecher.txt";
const ALIGNED: AlignedSegment[] = [{ text: "Hallo Welt", startMs: 0, endMs: 1000, speaker: 0 }];

let stopWatching = () => {};

afterEach(() => {
  cleanup();
  stopWatching();
  vi.restoreAllMocks();
});

const SESSION: SessionSnapshot = {
  busy: false,
  phase: "finished",
  finalizing: false,
  saveFailed: false,
  processing: { phase: "decoding" },
  output: { chosen: false, name: null, isFallback: true },
  annotation: { status: "done", aligned: ALIGNED, canRun: true, speakerCount: null, ranges: null },
};

/** Records which Blob each object URL stands for, and every anchor activated for a download (visible or created on the fly). */
function watchDownloads() {
  const blobs = new Map<string, Blob>();
  const realCreate = URL.createObjectURL.bind(URL);
  vi.spyOn(URL, "createObjectURL").mockImplementation((object) => {
    const url = realCreate(object);
    blobs.set(url, object as Blob);
    return url;
  });
  const activated: Array<{ name: string; href: string }> = [];
  const record = (anchor: HTMLAnchorElement) => {
    activated.push({ name: anchor.getAttribute("download") ?? "", href: anchor.href });
  };
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    record(this);
  });
  const onClick = (event: MouseEvent) => {
    const anchor = (event.target as Element).closest("a[download]");
    if (anchor) record(anchor as HTMLAnchorElement);
  };
  document.addEventListener("click", onClick, true);
  stopWatching = () => document.removeEventListener("click", onClick, true);

  /** The text of the last download started for `name`. */
  return async (name: string): Promise<string | null> => {
    const last = activated.filter((a) => a.name === name && blobs.has(a.href)).at(-1);
    const blob = last && blobs.get(last.href);
    return blob ? await blob.text() : null;
  };
}

describe("StoppedScreen — downloads after a speaker rename", () => {
  it("downloading the speaker file after a rename yields the renamed content", async () => {
    const downloaded = watchDownloads();
    let speakerName = "Sprecher 1";
    const collectDownloads = vi.fn(
      async () =>
        new Map([
          ["transkript-2026-12-18-1430.txt", new Blob(["Hallo Welt"])],
          [SPEAKER_FILE, new Blob([`${speakerName}: Hallo Welt`])],
        ]),
    );
    const { findByText, getByLabelText } = render(
      <StoppedScreen
        store={new TranscriptStore()}
        session={SESSION}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
        collectDownloads={collectDownloads}
        onRenameSpeaker={(_speaker, name) => {
          speakerName = name; // the controller's rewrite of `-sprecher.*` in storage
        }}
      />,
    );
    await findByText(SPEAKER_FILE);

    fireEvent.change(getByLabelText("Name für Sprecher 1"), { target: { value: "Anna" } });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    fireEvent.click(await findByText(SPEAKER_FILE));

    await waitFor(async () => expect(await downloaded(SPEAKER_FILE)).toBe("Anna: Hallo Welt"));
  });
});
