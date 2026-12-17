import { t } from "./index";

/**
 * Human-facing 1-based label for a 0-based speaker index (`0` → "Sprecher
 * 1"/"Speaker 1"). Runs on the main thread, not in the diarization worker
 * (callers: `src/output/speakerTranscript.ts`, `src/ui/SpeakerView.tsx`),
 * so reading the UI locale here is safe — no second locale resolution is
 * needed in a worker context (the label follows the UI language all the way
 * into the exported speaker transcript).
 */
export function speakerLabel(speaker: number): string {
  return t("speaker.label", { n: speaker + 1 });
}
