// Behaviour-equality suite for `projectDeviceState`: every reachable
// (engineStatus, session.phase, recoveryOffered) combination, covering each
// `DeviceState` value. Combinations the app cannot produce are not tabulated.
import { describe, expect, it } from "vitest";
import type { EngineStatus } from "../engine/engine";
import { type DeviceState, projectDeviceState } from "./deviceState";

type Phase = "idle" | "recording" | "processing" | "finished" | "failed";
type Row = [EngineStatus, Phase, boolean, DeviceState];

const ROWS: Row[] = [
  ["absent", "idle", false, "idle"],
  ["absent", "idle", true, "recovery"],
  ["absent", "finished", false, "idle"],
  ["downloading", "idle", false, "downloading"],
  ["downloading", "idle", true, "recovery"],
  ["downloading", "finished", false, "downloading"],
  ["ready", "idle", false, "ready"],
  ["ready", "idle", true, "recovery"],
  ["ready", "recording", false, "recording"],
  ["ready", "recording", true, "recording"],
  ["ready", "processing", false, "importing"],
  ["ready", "finished", false, "stopped"],
  ["ready", "failed", false, "error"],
  ["failed", "idle", false, "error"],
  ["failed", "recording", true, "error"],
  ["failed", "processing", false, "error"],
  ["failed", "finished", false, "error"],
  ["failed", "failed", false, "error"],
  ["failed", "idle", true, "error"],
];

describe("projectDeviceState", () => {
  it.each(ROWS)(
    "%s/%s/recoveryOffered=%s -> %s",
    (engineStatus, phase, recoveryOffered, expected) => {
      expect(projectDeviceState({ engineStatus, session: { phase }, recoveryOffered })).toBe(
        expected,
      );
    },
  );

  describe("precedence", () => {
    it("a failed engine beats a recording phase (rule 1 beats rule 2)", () => {
      expect(
        projectDeviceState({
          engineStatus: "failed",
          session: { phase: "recording" },
          recoveryOffered: false,
        }),
      ).toBe("error");
    });

    it("a recording phase beats an offered recovery (rule 2 beats rule 5)", () => {
      expect(
        projectDeviceState({
          engineStatus: "ready",
          session: { phase: "recording" },
          recoveryOffered: true,
        }),
      ).toBe("recording");
    });

    it("an absent/downloading engine beats a finished phase (rules 6/7 beat rule 8)", () => {
      expect(
        projectDeviceState({
          engineStatus: "absent",
          session: { phase: "finished" },
          recoveryOffered: false,
        }),
      ).toBe("idle");
    });
  });
});
