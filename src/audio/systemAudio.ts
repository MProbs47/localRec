/**
 * System-/meeting-audio capture via `getDisplayMedia` (KTD-M1/KTD-M3), and
 * the feature-detection gating the "Online Meeting" mode. Chromium only
 * hands out audio alongside a chosen video surface, so `captureSystemAudio`
 * always requests `{audio:true, video:true}`, then immediately `stop()`s and
 * `removeTrack()`s every video track before returning — only the audio track
 * survives, joining the mic in `mixStreams.ts`.
 *
 * Two user-facing failure modes are told apart from a generic throw: the
 * user cancelling the picker (`NotAllowedError`/`AbortError`) is a normal
 * "changed their mind", while forgetting the "share audio" checkbox yields a
 * stream with zero audio tracks, worth a clear retry hint. `SystemAudioError
 * #reason` discriminates the two so callers can branch without matching
 * message strings.
 *
 * Narrow structural types stand in for the real DOM types so this file is
 * unit-testable under Node/Vitest; the default dependency reaches
 * `navigator.mediaDevices` through an injectable env.
 */

export interface MediaStreamTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getVideoTracks(): MediaStreamTrackLike[];
  getAudioTracks(): MediaStreamTrackLike[];
  removeTrack(track: MediaStreamTrackLike): void;
}

/**
 * What `captureSystemAudio` asks the picker for. Only `audio`/`video` are
 * load-bearing (KTD-M1: Chromium hands out audio only alongside a video
 * surface); the rest are **hints** that shorten the dialog — the browser may
 * ignore any of them, which is why nothing downstream depends on them.
 */
export interface DisplayMediaConstraintsLike {
  audio: boolean;
  video: boolean | { displaySurface?: "monitor" | "window" | "browser" };
  systemAudio?: "include" | "exclude";
  selfBrowserSurface?: "include" | "exclude";
  surfaceSwitching?: "include" | "exclude";
}

export interface MediaDevicesLike {
  getDisplayMedia(constraints: DisplayMediaConstraintsLike): Promise<MediaStreamLike>;
}

export interface SystemAudioDeps {
  /** Defaults to the real `navigator.mediaDevices`, reached via `getGlobalMediaDevices()`. */
  mediaDevices?: MediaDevicesLike;
}

/** Why `captureSystemAudio` failed, distinct enough for callers to branch on without matching message strings. */
export type SystemAudioErrorReason = "no-audio-track" | "aborted" | "failed";

export class SystemAudioError extends Error {
  readonly reason: SystemAudioErrorReason;

  constructor(reason: SystemAudioErrorReason, message?: string) {
    super(message ?? reason);
    this.name = "SystemAudioError";
    this.reason = reason;
  }
}

/**
 * The one request this module makes — a named constant so the test can nail
 * it down.
 *
 * `audio: true` + a video surface is the load-bearing part (KTD-M1). The
 * other three only pre-sort the dialog and the browser may ignore any of
 * them:
 * - `video: { displaySurface: 'monitor' }` opens the picker on the
 *   whole-screen pane instead of Chrome's default tab — a Teams/Zoom
 *   desktop app is only audible via system audio, so sharing a browser tab
 *   would capture the wrong thing.
 * - `systemAudio: 'include'` asks for the system-audio option to be offered
 *   at all.
 * - `selfBrowserSurface: 'exclude'` drops this app's own tab from the list.
 * - `surfaceSwitching: 'exclude'` hides "share a different surface" mid-run.
 *
 * The site cannot pre-tick the "share audio" checkbox — there is no such
 * API, and the picker is unskippable, so a forgotten checkbox is a
 * permanent failure mode, which is why `'no-audio-track'` stays a
 * first-class, explained outcome instead of a generic error.
 */
export const DISPLAY_MEDIA_CONSTRAINTS: DisplayMediaConstraintsLike = {
  audio: true,
  video: { displaySurface: "monitor" },
  systemAudio: "include",
  selfBrowserSurface: "exclude",
  surfaceSwitching: "exclude",
};

/** `getDisplayMedia` error names that mean "the user cancelled the picker" — not a real failure (KTD-M1). */
const ABORT_ERROR_NAMES = new Set(["NotAllowedError", "AbortError"]);

function errorName(error: unknown): string | undefined {
  return error && typeof error === "object" && "name" in error
    ? ((error as { name?: unknown }).name as string)
    : undefined;
}

function getGlobalMediaDevices(): MediaDevicesLike | undefined {
  return (globalThis as unknown as { navigator?: { mediaDevices?: MediaDevicesLike } }).navigator
    ?.mediaDevices;
}

/**
 * Requests system-/meeting-audio (Teams/Zoom desktop share) and returns an
 * audio-only `MediaStream`. Always asks with `DISPLAY_MEDIA_CONSTRAINTS`
 * (audio + a video surface is the Chromium requirement, KTD-M1; the rest
 * only pre-sorts the picker), then discards the video side immediately.
 *
 * Throws `SystemAudioError('aborted', …)` if the user cancels the picker,
 * `SystemAudioError('no-audio-track', …)` if they forgot the system-audio
 * checkbox, or re-throws (wrapped as `SystemAudioError('failed', …)`) any
 * other `getDisplayMedia` failure — always distinguishable from the first two.
 */
export async function captureSystemAudio(deps: SystemAudioDeps = {}): Promise<MediaStream> {
  const mediaDevices = deps.mediaDevices ?? getGlobalMediaDevices();
  if (!mediaDevices) {
    throw new SystemAudioError("failed", "getDisplayMedia is not available in this environment");
  }

  let stream: MediaStreamLike;
  try {
    stream = await mediaDevices.getDisplayMedia(DISPLAY_MEDIA_CONSTRAINTS);
  } catch (error) {
    const name = errorName(error);
    if (name && ABORT_ERROR_NAMES.has(name)) {
      throw new SystemAudioError("aborted", "System audio selection cancelled");
    }
    throw new SystemAudioError(
      "failed",
      error instanceof Error ? error.message : "getDisplayMedia failed",
    );
  }

  for (const track of stream.getVideoTracks()) {
    track.stop();
    stream.removeTrack(track);
  }

  if (stream.getAudioTracks().length === 0) {
    throw new SystemAudioError(
      "no-audio-track",
      'System audio not enabled — please check the "Share audio" box while sharing',
    );
  }

  return stream as unknown as MediaStream;
}

export interface SystemAudioEnvLike {
  navigator?: {
    mediaDevices?: Partial<MediaDevicesLike>;
  };
}

/**
 * Feature-detection gate for offering the "Online Meeting" mode at all
 * (KTD-M3). Presence of `getDisplayMedia` is the load-bearing check — a
 * coarse-enough proxy for "Chromium desktop" without over-engineering UA
 * sniffing (Firefox/Safari simply don't implement it).
 */
export function canCaptureSystemAudio(
  env: SystemAudioEnvLike = globalThis as unknown as SystemAudioEnvLike,
): boolean {
  return typeof env.navigator?.mediaDevices?.getDisplayMedia === "function";
}
