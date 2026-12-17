import { describe, expect, it } from "vitest";
import { canRecord, type DeviceState, showsRestControls } from "./deviceState";

describe("canRecord", () => {
  const cases: Array<[DeviceState, boolean, boolean, boolean]> = [
    // deviceState, recording, outputChosen, expected
    ["idle", false, false, false],
    ["idle", false, true, false],
    ["downloading", false, true, false],
    ["recovery", false, true, false],
    ["error", false, true, false],
    ["importing", false, true, false],
    ["ready", false, false, false],
    ["ready", false, true, true],
    ["ready", true, false, true],
    ["stopped", false, false, false],
    ["stopped", false, true, true],
    ["stopped", true, false, true],
    ["recording", true, false, true],
    ["recording", true, true, true],
    // Synthetic-only: `recording` is normally `deviceState === 'recording'` in
    // the caller, so this combination does not occur in practice, but the
    // bare expression itself requires `recording || outputChosen` to be true.
    ["recording", false, false, false],
  ];

  it.each(cases)(
    "deviceState=%s recording=%s outputChosen=%s -> %s",
    (deviceState, recording, outputChosen, expected) => {
      expect(canRecord({ deviceState, recording, outputChosen })).toBe(expected);
    },
  );
});

describe("showsRestControls", () => {
  const cases: Array<[DeviceState, boolean]> = [
    ["idle", true],
    ["ready", true],
    ["stopped", true],
    ["downloading", false],
    ["recording", false],
    ["recovery", false],
    ["error", false],
    ["importing", false],
  ];

  it.each(cases)("%s -> %s", (deviceState, expected) => {
    expect(showsRestControls(deviceState)).toBe(expected);
  });
});
