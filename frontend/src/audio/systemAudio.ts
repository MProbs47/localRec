/** Structural types so the module runs under Node/Vitest; `SystemAudioError#reason` separates user cancel from a missing audio checkbox (ADR-0007). */

export interface MediaStreamTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getVideoTracks(): MediaStreamTrackLike[];
  getAudioTracks(): MediaStreamTrackLike[];
  removeTrack(track: MediaStreamTrackLike): void;
}

/** Only `audio`/`video` are load-bearing (KTD-M1); the rest are hints the browser may ignore. */
export interface DisplayMediaConstraintsLike {
  audio: boolean;
  video: boolean | { displaySurface?: "monitor" | "window" | "browser" };
  systemAudio?: "include" | "exclude";
  selfBrowserSurface?: "include" | "exclude";
  surfaceSwitching?: "include" | "exclude";
}

interface MediaDevicesLike {
  getDisplayMedia(constraints: DisplayMediaConstraintsLike): Promise<MediaStreamLike>;
}

export interface SystemAudioDeps {
  mediaDevices?: MediaDevicesLike;
}

export type SystemAudioErrorReason = "no-audio-track" | "aborted" | "failed";

export class SystemAudioError extends Error {
  readonly reason: SystemAudioErrorReason;

  constructor(reason: SystemAudioErrorReason, message?: string) {
    super(message ?? reason);
    this.name = "SystemAudioError";
    this.reason = reason;
  }
}

/** Audio plus a video surface is required by Chromium (KTD-M1); the other fields only pre-sort the picker (ADR-0007). */
const DISPLAY_MEDIA_CONSTRAINTS: DisplayMediaConstraintsLike = {
  audio: true,
  video: { displaySurface: "monitor" },
  systemAudio: "include",
  selfBrowserSurface: "exclude",
  surfaceSwitching: "exclude",
};

/** The user cancelling the picker, not a failure (KTD-M1). */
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

/** Discards the video side at once; throws `SystemAudioError` with reason `aborted`, `no-audio-track` or `failed`. */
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

/** Gate for "Online Meeting" (KTD-M3): `getDisplayMedia` is a coarse proxy for Chromium desktop, no UA sniffing. */
export function canCaptureSystemAudio(
  env: SystemAudioEnvLike = globalThis as unknown as SystemAudioEnvLike,
): boolean {
  return typeof env.navigator?.mediaDevices?.getDisplayMedia === "function";
}
