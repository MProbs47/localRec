/** `nextStepTarget`: which control carries the "next step" cue, for every state/mode pair. */
import { describe, expect, it } from "vitest";
import type { DeviceState } from "./deviceState";
import type { Mode } from "./ModeToggle";
import { nextStepTarget } from "./nextStep";

const MODES: Mode[] = ["record", "import", "meeting"];
const NO_CUE_STATES: DeviceState[] = [
  "downloading",
  "recording",
  "importing",
  "stopped",
  "error",
  "recovery",
];

function output(chosen: boolean) {
  return { chosen, name: chosen ? "Ordner" : null, isFallback: false };
}

describe("nextStepTarget", () => {
  for (const mode of MODES) {
    for (const chosen of [false, true]) {
      it(`idle, ${mode}, folder chosen=${chosen} → the model button`, () => {
        expect(nextStepTarget("idle", mode, output(chosen))).toBe("model");
      });

      for (const state of NO_CUE_STATES) {
        it(`${state}, ${mode}, folder chosen=${chosen} → no cue`, () => {
          expect(nextStepTarget(state, mode, output(chosen))).toBeNull();
        });
      }
    }

    it(`ready, ${mode}, no folder → the folder button`, () => {
      expect(nextStepTarget("ready", mode, output(false))).toBe("folder");
    });
  }

  it("ready, record, folder chosen → the record button", () => {
    expect(nextStepTarget("ready", "record", output(true))).toBe("record");
  });

  it("ready, meeting, folder chosen → the record button", () => {
    expect(nextStepTarget("ready", "meeting", output(true))).toBe("record");
  });

  it('ready, import, folder chosen → "Datei wählen" ("choose file")', () => {
    expect(nextStepTarget("ready", "import", output(true))).toBe("file");
  });

  it("a browser-storage fallback counts as a chosen location", () => {
    const fallback = { chosen: true, name: null, isFallback: true };
    expect(nextStepTarget("ready", "record", fallback)).toBe("record");
    expect(nextStepTarget("ready", "import", fallback)).toBe("file");
  });
});
