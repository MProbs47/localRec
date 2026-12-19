import { describe, expect, it } from "vitest";
import { de } from "./strings.de";
import { en } from "./strings.en";
import { es } from "./strings.es";
import { fr } from "./strings.fr";
import { it as itStrings } from "./strings.it";

// The no-folder fallback's download links sit at the top of the display, so step 02 must not
// send the user "below" in any locale.
describe("steps.savedFallback points at the display, not below it", () => {
  it.each([
    ["de", de, "unten"],
    ["en", en, "below"],
    ["fr", fr, "dessous"],
    ["it", itStrings, "sotto"],
    ["es", es, "abajo"],
  ])("%s has no word for below", (_lang, table, below) => {
    expect(table["steps.savedFallback"].toLowerCase()).not.toContain(below);
  });

  it("German names the files on the display", () => {
    expect(de["steps.savedFallback"]).toBe("Im Browser gespeichert — Dateien im Bildschirm");
  });
});
