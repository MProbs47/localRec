import { describe, expect, it } from "vitest";
import { de } from "./strings.de";
import { en } from "./strings.en";
import { es } from "./strings.es";
import { fr } from "./strings.fr";
import { it as itStrings } from "./strings.it";

// Spec criterion 18 (`docs/specs/diagnostics-journal.md`): once the workers
// journal their faults, the browser console holds nothing about a skipped
// speaker pass, so the stopped screen no longer points the user there. The
// sentence is removed without replacement. A later ticket also drops the "transcript is saved" claim,
// which is false after a reported write failure.
describe("stopped.detectionUnavailable", () => {
  it("no longer points to the browser console, in any of the five languages", () => {
    expect({
      de: de["stopped.detectionUnavailable"],
      en: en["stopped.detectionUnavailable"],
      fr: fr["stopped.detectionUnavailable"],
      it: itStrings["stopped.detectionUnavailable"],
      es: es["stopped.detectionUnavailable"],
    }).toEqual({
      de: "Sprecher-Erkennung nicht möglich: {error}.",
      en: "Speaker detection not possible: {error}.",
      fr: "Détection des locuteurs impossible : {error}.",
      it: "Rilevamento parlanti non possibile: {error}.",
      es: "Detección de hablantes no disponible: {error}.",
    });
  });
});
