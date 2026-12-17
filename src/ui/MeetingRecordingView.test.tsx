// @vitest-environment jsdom
/**
 * Plan 009b, U3: the mic-silence hint this screen used to swap in on its own
 * (`micSilent` prop) is gone — both mic-silence paths now report the same
 * `MIC_SILENT` `Problem` through the unified error channel, surfaced by
 * `RunStatus` instead (see `RunStatus.test.tsx`). This screen always shows
 * the ordinary "recording in progress" hint.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MeetingRecordingView } from "./MeetingRecordingView";
import { setLocale } from "../i18n/locale";

afterEach(() => {
  cleanup();
  setLocale("de");
});

describe("MeetingRecordingView", () => {
  it('shows the ordinary "recording in progress" hint', () => {
    const { getByText, queryByText, container } = render(<MeetingRecordingView />);

    expect(getByText(/Mikro \+ Meeting-Ton werden mitgeschnitten/)).not.toBeNull();
    expect(queryByText(/Kein Signal vom Mikrofon/)).toBeNull();
    // No `micSilent` prop and no leftover `data-mic-silent` attribute.
    expect(container.querySelector("[data-mic-silent]")).toBeNull();
  });

  it('shows the "Aufnahme läuft" ("Recording") headline', () => {
    const { container } = render(<MeetingRecordingView />);
    expect(container.querySelector(".meeting-recording__label")?.textContent).toContain(
      "Aufnahme läuft",
    );
  });
});
