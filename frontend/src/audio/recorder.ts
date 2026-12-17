// Local structural types: test files are type-checked without the "DOM" lib (tsconfig.node.json).
interface MediaStreamLike {
  readonly id: string;
}

interface MediaRecorderDataEvent {
  data: Blob;
}

interface MediaRecorderLike {
  ondataavailable: ((event: MediaRecorderDataEvent) => void) | null;
  start(timesliceMs?: number): void;
  stop(): void;
}

interface MediaRecorderCtorLike {
  new (stream: MediaStreamLike, options?: { mimeType: string }): MediaRecorderLike;
  isTypeSupported(mimeType: string): boolean;
}

/** Most preferred first; Safari/iOS only supports `audio/mp4` in `MediaRecorder` (ADR-0007). */
export const PREFERRED_RECORDER_MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4"] as const;

/** `isTypeSupported` is injected because Node has no `MediaRecorder`; `undefined` lets the browser pick its default. */
export function selectRecorderMimeType(
  isTypeSupported: (mimeType: string) => boolean,
): string | undefined {
  return PREFERRED_RECORDER_MIME_TYPES.find((mimeType) => isTypeSupported(mimeType));
}

/** Bounds mid-session crash loss to 5 s (KTD6, ADR-0007). */
const RECORDER_TIMESLICE_MS = 5000;

export interface OpusRecorderOptions {
  onChunk: (blob: Blob) => void;
  timesliceMs?: number;
}

/** Via `globalThis`, so the ambient `MediaRecorder` identifier is never spelled (Node-side typecheck, see top). */
function getMediaRecorderCtor(): MediaRecorderCtorLike {
  return (globalThis as unknown as { MediaRecorder: MediaRecorderCtorLike }).MediaRecorder;
}

/** Reality boundary: untestable outside a browser; `selectRecorderMimeType` carries the tested logic. */
export function startOpusRecorder(
  stream: MediaStreamLike,
  options: OpusRecorderOptions,
): MediaRecorderLike {
  const MediaRecorderCtor = getMediaRecorderCtor();
  const mimeType = selectRecorderMimeType((candidate) =>
    MediaRecorderCtor.isTypeSupported(candidate),
  );
  const recorder = mimeType
    ? new MediaRecorderCtor(stream, { mimeType })
    : new MediaRecorderCtor(stream);

  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) {
      options.onChunk(event.data);
    }
  };

  recorder.start(options.timesliceMs ?? RECORDER_TIMESLICE_MS);
  return recorder;
}
