/**
 * `App.tsx`'s view clocks (recording/annotation/import duration) read time
 * and schedule ticks through this injected `Clock` instead of
 * `performance.now()`/`window.setInterval` directly, so a test can swap in
 * a clock that never ticks on its own. Not a suite-wide fake-timer fix:
 * RTL's own `waitFor` uses `window.setInterval` for its polling loop, so
 * stubbing it globally would break `waitFor` itself too.
 */
export interface Clock {
  now(): number;
  setInterval(handler: () => void, ms: number): number;
  clearInterval(id: number): void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  setInterval: (handler, ms) => window.setInterval(handler, ms),
  clearInterval: (id) => window.clearInterval(id),
};
