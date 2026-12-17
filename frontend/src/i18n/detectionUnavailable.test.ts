import { describe, expect, it } from "vitest";
import { de } from "./strings.de";
import { en } from "./strings.en";
import { es } from "./strings.es";
import { fr } from "./strings.fr";
import { it as itStrings } from "./strings.it";

// Spec criterion 18 (`docs/specs/diagnostics-journal.md`): once the workers
// journal their faults, the browser console holds nothing about a skipped
// speaker pass, so the stopped screen no longer points the user there. The
// sentence is removed without replacement; the rest of the text is unchanged.
describe("stopped.detectionUnavailable", () => {
  it("no longer points to the browser console, in any of the five languages", () => {
    expect({
      de: de["stopped.detectionUnavailable"],
      en: en["stopped.detectionUnavailable"],
      fr: fr["stopped.detectionUnavailable"],
      it: itStrings["stopped.detectionUnavailable"],
      es: es["stopped.detectionUnavailable"],
    }).toEqual({
      de: "Sprecher-Erkennung nicht möglich: {error} — das Transkript ist vollständig gespeichert.",
      en: "Speaker detection not possible: {error} — the transcript is fully saved.",
      fr: "Détection des locuteurs impossible : {error} — la transcription est entièrement enregistrée.",
      it: "Rilevamento parlanti non possibile: {error} — la trascrizione è salvata per intero.",
      es: "Detección de hablantes no disponible: {error} — la transcripción está guardada por completo.",
    });
  });
});
