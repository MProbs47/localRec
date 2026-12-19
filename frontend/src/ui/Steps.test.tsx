// @vitest-environment jsdom
/**
 * Pins the rendered checklist of `Steps` across mode × device state ×
 * annotation. The list is `aria-hidden` and carries no roles, so the one
 * observable surface is its text: each row reads `<num><label><✓?>`, and an
 * ACTIVE row drops its number (the marker replaces it). That makes
 * "active" visible as a missing `0N` prefix and "done" as a trailing ✓ —
 * the expected strings below are written out from the German `steps.*`
 * table (`src/i18n/strings.de.ts`) as an independent oracle; `vitest.setup.ts`
 * pins the locale to 'de'. No CSS class is asserted.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { DeviceState } from "./deviceState";
import type { Mode } from "./ModeToggle";
import { Steps } from "./Steps";

afterEach(cleanup);

type Output = { chosen: boolean; name: string | null; isFallback: boolean };
type Annotation = "idle" | "running" | "done" | "skipped";

const NO_FOLDER: Output = { chosen: false, name: null, isFallback: false };
const FOLDER: Output = { chosen: true, name: "Meetings", isFallback: false };
const FALLBACK: Output = { chosen: true, name: null, isFallback: true };

function renderSteps(props: {
  deviceState: DeviceState;
  mode: Mode;
  modelReady?: boolean;
  finalizing?: boolean;
  output?: Output;
  annotation?: Annotation;
  saveFailed?: boolean;
}): string {
  const { container } = render(
    <Steps
      deviceState={props.deviceState}
      mode={props.mode}
      modelReady={props.modelReady ?? false}
      finalizing={props.finalizing ?? false}
      output={props.output ?? NO_FOLDER}
      annotation={props.annotation ?? "idle"}
      saveFailed={props.saveFailed ?? false}
    />,
  );
  return container.textContent ?? "";
}

// Per mode: the step-02 prompt before a folder exists, step 03 at rest, and
// step 03 while the post-hoc pipeline runs (`importing`). Record has no
// running variant: `importing` leaves its step 03 untouched (still numbered).
const MODES = {
  record: {
    choose: "Speicherort — beim Start wählen",
    third: "Aufnahme",
    running: "03Aufnahme",
  },
  import: {
    choose: "Speicherort — Ordner wählen",
    third: "Datei wählen & transkribieren",
    running: "Datei wird transkribiert …",
  },
  meeting: {
    choose: "Speicherort — Ordner wählen",
    third: "Meeting aufnehmen",
    running: "Transkription läuft …",
  },
} as const satisfies Record<Mode, { choose: string; third: string; running: string }>;

const ALL_MODES = Object.keys(MODES) as Mode[];
const STEP1 = "01Modell geladen";
const STEP1_DONE = "01Modell geladen✓";
const STEP2_SET = "02Speicherort gesetzt✓";
const FALLBACK_LOCATION = "02Kein Ordner-Zugriff — im Browser gespeichert✓";

describe("Steps — setup without a folder", () => {
  describe.each(ALL_MODES)("%s mode", (mode) => {
    const m = MODES[mode];
    const rest = [`02${m.choose}`, `03${m.third}`];

    it.each<[string, DeviceState, boolean, string]>([
      ["idle: a plain to-do list, no checks, no marker", "idle", true, STEP1],
      ["downloading, model not ready: still unchecked", "downloading", false, STEP1],
      ["downloading, model ready: step 01 checked only", "downloading", true, STEP1_DONE],
      ["recording, no folder: step 02 neither done nor active", "recording", true, STEP1_DONE],
      ["error: shown like any non-ready state", "error", false, STEP1],
      ["recovery: shown like any non-ready state", "recovery", true, STEP1_DONE],
    ])("%s", (_name, deviceState, modelReady, step1) => {
      expect(renderSteps({ deviceState, mode, modelReady })).toBe([step1, ...rest].join(""));
    });

    it("ready, no folder yet: step 02 is the active one (no number)", () => {
      const text = renderSteps({ deviceState: "ready", mode, modelReady: true });
      expect(text).toBe([STEP1_DONE, m.choose, `03${m.third}`].join(""));
    });

    it("ready with the fallback flag but nothing chosen still prompts for a folder", () => {
      const output = { chosen: false, name: null, isFallback: true };
      const text = renderSteps({ deviceState: "ready", mode, modelReady: true, output });
      expect(text).toBe([STEP1_DONE, m.choose, `03${m.third}`].join(""));
    });
  });
});

describe("Steps — setup with a folder", () => {
  describe.each(ALL_MODES)("%s mode", (mode) => {
    const m = MODES[mode];

    it("idle with a folder already chosen still shows no checks", () => {
      const text = renderSteps({ deviceState: "idle", mode, modelReady: true, output: FOLDER });
      expect(text).toBe([STEP1, `02${m.choose}`, `03${m.third}`].join(""));
    });

    it("ready: step 02 done, step 03 becomes the active one", () => {
      const text = renderSteps({ deviceState: "ready", mode, modelReady: true, output: FOLDER });
      expect(text).toBe([STEP1_DONE, STEP2_SET, m.third].join(""));
    });

    it("ready with the browser fallback: step 02 says so honestly", () => {
      const text = renderSteps({ deviceState: "ready", mode, modelReady: true, output: FALLBACK });
      expect(text).toBe([STEP1_DONE, FALLBACK_LOCATION, m.third].join(""));
    });

    it("recording: step 02 done, step 03 not marked active", () => {
      const text = renderSteps({
        deviceState: "recording",
        mode,
        modelReady: true,
        output: FOLDER,
      });
      expect(text).toBe([STEP1_DONE, STEP2_SET, `03${m.third}`].join(""));
    });
  });
});

describe("Steps — importing (post-hoc pipeline running)", () => {
  // Import and meeting turn step 03 into the active running line (no number);
  // record leaves step 03 as it was.
  describe.each(ALL_MODES)("%s mode", (mode) => {
    const m = MODES[mode];

    it("with a folder: step 03 reflects the running pipeline", () => {
      const text = renderSteps({
        deviceState: "importing",
        mode,
        modelReady: true,
        output: FOLDER,
      });
      expect(text).toBe([STEP1_DONE, STEP2_SET, m.running].join(""));
    });

    it("without a folder: step 03 runs but step 02 stays unchecked", () => {
      const text = renderSteps({ deviceState: "importing", mode });
      expect(text).toBe([STEP1, `02${m.choose}`, m.running].join(""));
    });
  });
});

describe("Steps — stopped", () => {
  // `mode` only changes step 01's headline; everything else is shared.
  it.each<[Mode, string]>([
    ["record", "Aufnahme gestoppt"],
    ["meeting", "Aufnahme gestoppt"],
    ["import", "Transkription fertig"],
  ])("%s mode: step 01 headline is «%s»", (mode, headline) => {
    const text = renderSteps({
      deviceState: "stopped",
      mode,
      output: FOLDER,
      annotation: "skipped",
    });
    expect(text.startsWith(`01${headline}✓`)).toBe(true);
  });
});

describe("Steps — stopped, step 02", () => {
  it.each<[string, Output, string]>([
    ["a chosen folder is named", FOLDER, "Gespeichert in Meetings"],
    [
      "the browser fallback wins over any name",
      { ...FALLBACK, name: "x" },
      "Im Browser gespeichert — Dateien im Bildschirm",
    ],
    ["the fallback without a name", FALLBACK, "Im Browser gespeichert — Dateien im Bildschirm"],
    ["no folder and no fallback", NO_FOLDER, "Gespeichert"],
    ["a chosen but unnamed folder", { chosen: true, name: null, isFallback: false }, "Gespeichert"],
  ])("step 02 once saved: %s", (_name, output, label) => {
    const text = renderSteps({
      deviceState: "stopped",
      mode: "record",
      output,
      annotation: "skipped",
    });
    expect(text).toBe(
      ["01Aufnahme gestoppt✓", `02${label}✓`, "03Fertig — Transkript gespeichert✓"].join(""),
    );
  });

  it("step 02 shows the in-progress marker while finalizing, whatever the output", () => {
    const text = renderSteps({
      deviceState: "stopped",
      mode: "record",
      finalizing: true,
      output: FOLDER,
      annotation: "skipped",
    });
    expect(text).toBe(
      ["01Aufnahme gestoppt✓", "Wird gespeichert …", "03Fertig — Transkript gespeichert"].join(""),
    );
  });
});

describe("Steps — stopped, step 03", () => {
  // Step 03 per annotation stage × finalizing. `running` and `done` ignore
  // `finalizing`; idle/skipped fall back to the saved line, checked once
  // finalizing ends.
  it.each<[Annotation, boolean, string]>([
    ["running", false, "Sprecher werden erkannt …"],
    ["running", true, "Sprecher werden erkannt …"],
    ["done", false, "03Sprecher erkannt✓"],
    ["done", true, "03Sprecher erkannt✓"],
    ["idle", false, "03Fertig — Transkript gespeichert✓"],
    ["idle", true, "03Fertig — Transkript gespeichert"],
    ["skipped", false, "03Fertig — Transkript gespeichert✓"],
    ["skipped", true, "03Fertig — Transkript gespeichert"],
  ])("step 03 with annotation %s, finalizing=%s", (annotation, finalizing, step03) => {
    const text = renderSteps({
      deviceState: "stopped",
      mode: "record",
      finalizing,
      output: FOLDER,
      annotation,
    });
    const step02 = finalizing ? "Wird gespeichert …" : "02Gespeichert in Meetings✓";
    expect(text).toBe(["01Aufnahme gestoppt✓", step02, step03].join(""));
  });

  it("ignores modelReady entirely once stopped", () => {
    const base = {
      deviceState: "stopped",
      mode: "import",
      output: FOLDER,
      annotation: "done",
    } as const;
    expect(renderSteps({ ...base, modelReady: true })).toBe(
      renderSteps({ ...base, modelReady: false }),
    );
  });
});

describe("Steps — stopped after a write failure", () => {
  // A reported TRANSCRIPT_WRITE_FAILED / AUDIO_WRITE_FAILED in this Run: no
  // row after the headline may carry a ✓ or a "saved" claim; step 02 names the
  // failure instead (`steps.saveFailed`, de: "Nicht vollständig gespeichert").
  it.each<[string, Output]>([
    ["a chosen folder", FOLDER],
    ["the browser fallback", FALLBACK],
  ])("%s: step 02 shows the failure, nothing is checked as saved", (_name, output) => {
    const text = renderSteps({
      deviceState: "stopped",
      mode: "record",
      output,
      annotation: "skipped",
      saveFailed: true,
    });
    const afterHeadline = text.replace("01Aufnahme gestoppt✓", "");
    expect(text.startsWith("01Aufnahme gestoppt✓")).toBe(true);
    expect(afterHeadline).toContain("02Nicht vollständig gespeichert");
    expect(afterHeadline).not.toContain("✓");
    expect(afterHeadline).not.toMatch(
      /Gespeichert in|Transkript gespeichert|Im Browser gespeichert/,
    );
  });
});
