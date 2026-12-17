/**
 * The build stamp behind one constant, so no other module ever touches
 * `__LOCALREC_BUILD__` directly. `vite.config.ts`'s `define` supplies it
 * only for `vite build`; the dev server and every test run never define it
 * at all, which is why `typeof` guards it below — not a plain reference,
 * since `typeof` on an undeclared name returns `'undefined'` instead of
 * throwing a `ReferenceError`.
 */
declare const __LOCALREC_BUILD__: string | undefined;

/** `'<shortSha> (<YYYY-MM-DD>)'` in a real build; `'dev'` everywhere else (dev server, every test run). */
export const buildStamp: string =
  typeof __LOCALREC_BUILD__ === "string" ? __LOCALREC_BUILD__ : "dev";
