// @vitest-environment jsdom
/**
 * U8: light smoke tests for `StoppedScreen`, extracted out of the deleted
 * `App.tsx`'s `ScreenContent` `'stopped'` branch — covers the annotation-
 * action button gating and the aligned/plain transcript swap.
 *
 * Firefox/Safari fallback-honesty fix: the `DownloadSection` tests below
 * cover the end-of-session download affordance — no section when
 * `collectDownloads` is absent/empty, a link per collected file when it
 * isn't, a re-collect when `annotation` changes (the `-sprecher.*` files
 * `writeSpeakerTranscripts` adds land in the SAME sink only after that), and
 * that every created object URL is revoked (`URL.revokeObjectURL`, spied)
 * once superseded or on unmount — nothing leaked.
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { problemOf } from "../diagnostics/problem";
import type { AlignedSegment } from "../diarization/align";
import { TranscriptStore } from "../output/transcriptStore";
import type { AnnotationState } from "../session/sessionController";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { StoppedScreen } from "./StoppedScreen";

afterEach(() => {
  cleanup();
});

function storeWithOneSegment(): TranscriptStore {
  const store = new TranscriptStore();
  store.append({ text: "Hallo Welt", startMs: 0, endMs: 1000 });
  return store;
}

const ALIGNED: AlignedSegment[] = [{ text: "Hallo Welt", startMs: 0, endMs: 1000, speaker: 0 }];

/** Plan 009b, U6: builds a `SessionSnapshot` from just the `annotation` fields this screen reads — the rest is filler this screen never touches. */
function makeSession(annotation: Partial<AnnotationState> = {}): SessionSnapshot {
  return {
    busy: false,
    phase: "finished",
    finalizing: false,
    saveFailed: false,
    processing: { phase: "decoding" },
    output: { chosen: false, name: null, isFallback: false },
    annotation: {
      status: "idle",
      aligned: null,
      canRun: false,
      speakerCount: null,
      ranges: null,
      ...annotation,
    },
  };
}

describe("StoppedScreen", () => {
  it("shows SpeakerView when aligned is set", () => {
    const { container } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: ALIGNED, status: "done" })}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(container.querySelector(".speaker-view")).not.toBeNull();
  });

  /**
   * Ticket #18: a rename made in `SpeakerView`'s roster must reach
   * `onRenameSpeaker` — `App.tsx` wires this straight to
   * `controller.renameSpeaker`, which rewrites the exported `-sprecher.*`
   * files (SD-2). This screen's whole job here is not swallowing the prop.
   */
  it("forwards onRenameSpeaker through to SpeakerView, which fires it on a rename", () => {
    const onRenameSpeaker = vi.fn();
    const { getByLabelText } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: ALIGNED, status: "done" })}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
        onRenameSpeaker={onRenameSpeaker}
      />,
    );

    fireEvent.change(getByLabelText("Name für Sprecher 1"), { target: { value: "Anna" } });

    expect(onRenameSpeaker).toHaveBeenCalledTimes(1);
    expect(onRenameSpeaker).toHaveBeenCalledWith(0, "Anna");
  });
});

describe("StoppedScreen", () => {
  it("shows the plain LiveTranscript (not SpeakerView) when aligned is null", () => {
    // LiveTranscript is virtualized (@tanstack/react-virtual) and jsdom has no
    // real layout engine, so its rows don't measure/render without the size
    // shims `LiveTranscript.test.tsx` sets up — asserting the container swap
    // (not row text) is the behavior this screen actually owns.
    const { container } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "idle" })}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(container.querySelector(".speaker-view")).toBeNull();
    expect(container.querySelector(".transcript__final")).not.toBeNull();
  });

  it('shows the "Sprecher erkennen" ("Detect speakers") button only when canAnnotate is true and idle/skipped', () => {
    const { queryByRole, rerender } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "idle", canRun: false })}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(queryByRole("button", { name: "Sprecher erkennen" })).toBeNull();

    const onAnnotate = vi.fn();
    rerender(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "idle", canRun: true })}
        annotationProblem={null}
        onAnnotate={onAnnotate}
        onSpeakerCountChange={() => {}}
      />,
    );
    const button = queryByRole("button", { name: "Sprecher erkennen" });
    expect(button).not.toBeNull();
    fireEvent.click(button!);
    expect(onAnnotate).toHaveBeenCalledTimes(1);
  });
});

describe("StoppedScreen", () => {
  it("shows the retry label when annotation was skipped, and the running status while running", () => {
    const { getByRole, rerender, container } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "skipped", canRun: true })}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(getByRole("button", { name: "Sprecher-Erkennung erneut versuchen" })).not.toBeNull();

    rerender(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "running", canRun: true })}
        annotationProblem={null}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(container.querySelector(".annotation-status")).not.toBeNull();
    expect(container.textContent).toContain("Sprecher werden erkannt");
  });
});

describe("StoppedScreen", () => {
  it("shows the annotation error line only when skipped with a non-null problem", () => {
    const { container } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "skipped", canRun: false })}
        annotationProblem={problemOf("DIARIZATION_SKIPPED", { detail: "Modell nicht gefunden" })}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(container.textContent).toContain("Modell nicht gefunden");
    // C-1: every error carries its raw, machine-readable code.
    expect(container.querySelector(".annotation-status__code")?.textContent).toBe(
      "DIARIZATION_SKIPPED",
    );
  });

  it("falls back to the localized unknown-error copy when the problem carries no detail", () => {
    const { container } = render(
      <StoppedScreen
        store={storeWithOneSegment()}
        session={makeSession({ aligned: null, status: "skipped", canRun: false })}
        annotationProblem={problemOf("DIARIZATION_SKIPPED")}
        onAnnotate={() => {}}
        onSpeakerCountChange={() => {}}
      />,
    );
    expect(container.textContent).toContain("unbekannter Fehler");
  });
});

// ---------------------------------------------------------------------------
// Firefox/Safari fallback-honesty fix — `DownloadSection`.
// ---------------------------------------------------------------------------

type StoppedScreenBaseProps = Parameters<typeof StoppedScreen>[0];

function baseProps(
  overrides: Partial<Omit<StoppedScreenBaseProps, "session">> & {
    annotation?: Partial<AnnotationState>;
  } = {},
): StoppedScreenBaseProps {
  const { annotation, ...rest } = overrides;
  return {
    store: storeWithOneSegment(),
    session: makeSession(annotation),
    annotationProblem: null,
    onAnnotate: () => {},
    onSpeakerCountChange: () => {},
    ...rest,
  };
}

describe("StoppedScreen — Firefox/Safari fallback-honesty fix (download section)", () => {
  it("renders no download section when collectDownloads is not provided (ordinary chosen-folder case)", () => {
    const { container } = render(<StoppedScreen {...baseProps()} />);
    expect(container.querySelector(".download-section")).toBeNull();
  });

  it("renders no download section when collectDownloads resolves an empty map", async () => {
    const collectDownloads = vi.fn(async () => new Map<string, Blob>());
    const { container } = render(<StoppedScreen {...baseProps({ collectDownloads })} />);
    await waitFor(() => expect(collectDownloads).toHaveBeenCalledTimes(1));
    expect(container.querySelector(".download-section")).toBeNull();
  });

  it("passes the annotation status at mount to collectDownloads (the default, idle)", async () => {
    const collectDownloads = vi.fn(async (_annotation: AnnotationState["status"]) => new Map());
    render(<StoppedScreen {...baseProps({ collectDownloads })} />);
    await waitFor(() => expect(collectDownloads).toHaveBeenCalledTimes(1));
    expect(collectDownloads).toHaveBeenCalledWith("idle");
  });

  it("renders one download link per collected file, each with a real object URL and a download attribute", async () => {
    const files = new Map<string, Blob>([
      ["transkript.txt", new Blob(["hallo welt"], { type: "text/plain" })],
      [
        "transkript.srt",
        new Blob(["1\n00:00:00,000 --> 00:00:01,000\nhallo welt\n"], { type: "text/plain" }),
      ],
    ]);
    const collectDownloads = vi.fn(async () => files);
    const { getByRole, container } = render(<StoppedScreen {...baseProps({ collectDownloads })} />);

    await waitFor(() => expect(container.querySelector(".download-section")).not.toBeNull());
    expect(container.textContent).toContain(
      "Dieser Browser erlaubt keinen direkten Ordner-Zugriff, darum wurde nichts automatisch auf die Festplatte geschrieben",
    );

    const txtLink = getByRole("link", { name: "transkript.txt" }) as HTMLAnchorElement;
    const srtLink = getByRole("link", { name: "transkript.srt" }) as HTMLAnchorElement;
    expect(txtLink.getAttribute("download")).toBe("transkript.txt");
    expect(srtLink.getAttribute("download")).toBe("transkript.srt");
    // A real `blob:` object URL, not a placeholder — proves the Blobs were
    // actually turned into downloadable links, not just named.
    expect(txtLink.href).toMatch(/^blob:/);
    expect(srtLink.href).toMatch(/^blob:/);
  });
});

describe("StoppedScreen — Firefox/Safari fallback-honesty fix (download section)", () => {
  it("re-collects when `annotation` changes — picks up the post-hoc `-sprecher.*` files written after the first render", async () => {
    // Mirrors `runAnnotation`'s real timing (App.tsx): `writeSpeakerTranscripts`
    // adds `-sprecher.txt`/`.srt` to the SAME sink only once diarization is
    // 'done' — a one-shot collect at mount would miss them.
    const collectDownloads = vi
      .fn<(annotation: AnnotationState["status"]) => Promise<Map<string, Blob>>>()
      .mockResolvedValueOnce(new Map([["transkript.txt", new Blob(["a"])]]))
      .mockResolvedValueOnce(
        new Map([
          ["transkript.txt", new Blob(["a"])],
          ["transkript-sprecher.txt", new Blob(["b"])],
        ]),
      );

    const { getByRole, queryByRole, rerender } = render(
      <StoppedScreen {...baseProps({ annotation: { status: "running" }, collectDownloads })} />,
    );
    await waitFor(() => expect(getByRole("link", { name: "transkript.txt" })).not.toBeNull());
    expect(queryByRole("link", { name: "transkript-sprecher.txt" })).toBeNull();
    expect(collectDownloads).toHaveBeenCalledTimes(1);

    rerender(
      <StoppedScreen {...baseProps({ annotation: { status: "done" }, collectDownloads })} />,
    );
    await waitFor(() =>
      expect(getByRole("link", { name: "transkript-sprecher.txt" })).not.toBeNull(),
    );
    expect(collectDownloads).toHaveBeenCalledTimes(2);
    expect(collectDownloads).toHaveBeenNthCalledWith(1, "running");
    expect(collectDownloads).toHaveBeenNthCalledWith(2, "done");
  });
});

describe("StoppedScreen — Firefox/Safari fallback-honesty fix (download section)", () => {
  it("revokes every created object URL once superseded by a re-collect, and again on unmount", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
    const collectDownloads = vi
      .fn<() => Promise<Map<string, Blob>>>()
      .mockResolvedValueOnce(new Map([["transkript.txt", new Blob(["a"])]]))
      .mockResolvedValueOnce(new Map([["transkript.txt", new Blob(["a"])]]));

    const { getByRole, unmount, rerender } = render(
      <StoppedScreen {...baseProps({ annotation: { status: "running" }, collectDownloads })} />,
    );
    await waitFor(() => expect(getByRole("link", { name: "transkript.txt" })).not.toBeNull());
    expect(revokeSpy).not.toHaveBeenCalled();

    await act(async () => {
      rerender(
        <StoppedScreen {...baseProps({ annotation: { status: "done" }, collectDownloads })} />,
      );
    });
    await waitFor(() => expect(revokeSpy).toHaveBeenCalledTimes(1)); // the FIRST collect's URL, superseded

    unmount();
    expect(revokeSpy).toHaveBeenCalledTimes(2); // the SECOND (current) collect's URL, on unmount

    revokeSpy.mockRestore();
  });
});

/**
 * R20: the speaker step used to show animated dots and nothing else. That was
 * tolerable at eight minutes for a one-hour recording and is not at half an
 * hour. Ranged diarization makes an honest fraction available for the first
 * time — completed ranges of N — so the step shows one, plus a clock.
 */
describe("StoppedScreen — the speaker step is legible over a long run (R20)", () => {
  it("shows completed ranges of N while the pass runs", () => {
    const { container } = render(
      <StoppedScreen
        {...baseProps({ annotation: { status: "running", ranges: { done: 7, total: 24 } } })}
      />,
    );

    const status = container.querySelector(".annotation-status")!;
    expect(status.textContent).toContain("7");
    expect(status.textContent).toContain("24");
  });

  it("shows an elapsed clock, so a step with no fraction still moves", () => {
    const { container } = render(
      <StoppedScreen
        {...baseProps({ annotation: { status: "running" }, annotationElapsedMs: 125_000 })}
      />,
    );

    // 2:05 — the same elapsed treatment `ImportingScreen` uses, for the same
    // reason: a signal that moves beats a percentage that cannot.
    expect(container.querySelector(".annotation-status")!.textContent).toContain("2:05");
  });

  it("omits the fraction until the range count is known, rather than showing 0 of 0", () => {
    const { container } = render(
      <StoppedScreen
        {...baseProps({ annotation: { status: "running", ranges: { done: 0, total: 0 } } })}
      />,
    );

    expect(container.querySelector(".annotation-status")!.textContent).not.toContain("0 von 0");
  });

  it("shows none of it when no pass is running", () => {
    const { container } = render(
      <StoppedScreen
        {...baseProps({ annotation: { status: "idle", ranges: { done: 3, total: 9 } } })}
      />,
    );
    expect(container.querySelector(".annotation-status")).toBeNull();
  });
});

/** Grouped controls are native `<fieldset>`s, so the group role needs no ARIA override. */
describe("StoppedScreen — grouped controls are native fieldsets", () => {
  it("the speaker-count choice is a fieldset with an accessible name", () => {
    const { getByRole } = render(
      <StoppedScreen {...baseProps({ annotation: { status: "idle", canRun: true } })} />,
    );
    expect(getByRole("group", { name: "Anzahl Sprecher" }).tagName).toBe("FIELDSET");
  });

  it("the download section is a fieldset with an accessible name", async () => {
    const collectDownloads = vi.fn(async () => new Map([["transkript.txt", new Blob(["x"])]]));
    const { findByRole } = render(<StoppedScreen {...baseProps({ collectDownloads })} />);
    const section = await findByRole("group", { name: "Dateien herunterladen" });
    expect(section.tagName).toBe("FIELDSET");
  });
});
