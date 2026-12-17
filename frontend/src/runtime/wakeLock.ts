/**
 * Screen Wake Lock for a recording session (R14). The browser silently releases the lock when the tab is
 * backgrounded, so it must be re-requested on `visible` or a long session loses it. Concurrent acquires
 * coalesce onto one in-flight request; re-request only when wanted AND not held (no double hold).
 */

export interface WakeLockSentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
}

export interface WakeLockProviderLike {
  request(type: "screen"): Promise<WakeLockSentinelLike>;
}

export class WakeLockController {
  readonly #provider: WakeLockProviderLike;
  #sentinel: WakeLockSentinelLike | null = null;
  #sessionActive = false;
  #acquiring: Promise<void> | null = null;

  constructor(provider: WakeLockProviderLike) {
    this.#provider = provider;
  }

  get isHeld(): boolean {
    return this.#sentinel !== null && !this.#sentinel.released;
  }

  async start(): Promise<void> {
    this.#sessionActive = true;
    if (this.isHeld) return;
    await this.#acquire();
  }

  async handleVisibilityChange(state: "visible" | "hidden"): Promise<void> {
    if (state !== "visible" || !this.#sessionActive) return;
    if (this.isHeld) return;
    await this.#acquire();
  }

  async stop(): Promise<void> {
    this.#sessionActive = false;
    const sentinel = this.#sentinel;
    this.#sentinel = null;
    if (sentinel && !sentinel.released) {
      await sentinel.release();
    }
  }

  async #acquire(): Promise<void> {
    if (this.#acquiring) {
      await this.#acquiring;
      return;
    }
    const requestPromise = this.#provider.request("screen").then(async (sentinel) => {
      // `stop()` may have run while the request was in flight: release the granted sentinel
      // at once, or nothing would ever free it (screen stuck on).
      if (!this.#sessionActive) {
        if (!sentinel.released) await sentinel.release();
        return;
      }
      this.#sentinel = sentinel;
    });
    this.#acquiring = requestPromise.finally(() => {
      this.#acquiring = null;
    });
    await this.#acquiring;
  }
}

// Via `globalThis`: tsconfig.node.json-typechecked tests import this file without the "DOM" lib.
/** `null` (older Safari/Firefox, insecure context) means "screen may turn off", never a hard failure. Manual milestone, not unit-tested. */
export function getBrowserWakeLockProvider(): WakeLockProviderLike | null {
  const nav = (globalThis as unknown as { navigator?: { wakeLock?: WakeLockProviderLike } })
    .navigator;
  return nav?.wakeLock ?? null;
}
