/**
 * The "next step" ring in `theme.css`: a static outline that is always there, a pulse only
 * under `prefers-reduced-motion: no-preference`, and ≥ 3:1 against both backgrounds a cued
 * control sits on (WCAG 1.4.11): the display and the housing for the record button that
 * punches through the display's edge, and the light fill of on-screen buttons, where the
 * ring is inset. jsdom has no layout or cascade,
 * so the stylesheet is read as text.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "theme.css"),
  "utf-8",
).replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  /** Enclosing at-rule preludes, outermost first. */
  context: string[];
  selector: string;
  body: string;
}

function rules(source: string): Rule[] {
  const out: Rule[] = [];
  const stack: string[] = [];
  let buffer = "";
  for (const ch of source) {
    if (ch === "{") {
      stack.push(buffer.trim());
      buffer = "";
    } else if (ch === "}") {
      const prelude = stack.pop() ?? "";
      if (!prelude.startsWith("@")) {
        out.push({
          context: stack.filter((p) => p.startsWith("@")),
          selector: prelude,
          body: buffer,
        });
      }
      buffer = "";
    } else {
      buffer += ch;
    }
  }
  return out;
}

function customProperty(name: string): string {
  const match = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`no hex value for ${name}`);
  return match[1];
}

/** WCAG 2.x relative luminance and contrast ratio. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const all = rules(css);
const baseRing = all.find((r) => r.context.length === 0 && r.selector === "[data-next-step]");

describe("next-step ring", () => {
  it("has a static outline on every cued control, outside any media query", () => {
    expect(baseRing?.body).toMatch(/outline:\s*\d+px solid var\(--[\w-]+\)/);
    expect(baseRing?.body).not.toMatch(/animation/);
  });

  it("pulses only under prefers-reduced-motion: no-preference", () => {
    const pulsing = all.filter((r) => /animation[^;]*next-step-pulse/.test(r.body));
    expect(pulsing.length).toBeGreaterThan(0);
    for (const rule of pulsing) {
      expect(rule.context).toContain("@media (prefers-reduced-motion: no-preference)");
    }
  });

  it("pulses exactly twice, then rests", () => {
    const pulsing = all.filter((r) => /animation[^;]*next-step-pulse/.test(r.body));
    for (const rule of pulsing) {
      expect(rule.body).toMatch(/animation:[^;]*\b2\b/);
      expect(rule.body).not.toMatch(/infinite/);
    }
  });

  it("contrasts at least 3:1 with the display, the housing and the on-screen button fill", () => {
    const colorVar = baseRing?.body.match(/outline:\s*\d+px solid var\((--[\w-]+)\)/)?.[1];
    expect(colorVar).toBeDefined();
    const ring = customProperty(colorVar as string);
    expect(contrast(ring, customProperty("--screen"))).toBeGreaterThanOrEqual(3);
    expect(contrast(ring, customProperty("--bg"))).toBeGreaterThanOrEqual(3);
    // Inside the display the ring is inset and sits on the button's own fill.
    expect(contrast(ring, customProperty("--screen-text"))).toBeGreaterThanOrEqual(3);
  });
});
