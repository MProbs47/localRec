/**
 * The two start paths of a Recording Session — local Recording and the
 * record-only Online Meeting. Plain functions over the narrow ports the
 * `SessionController` hands in; ordering of awaits, problem reports and phase
 * changes is the contract the controller's tests pin.
 */

import type { LiveCaptureStartOptions } from "../audio/liveCapture";
import { startOpusRecorder } from "../audio/recorder";
import { SystemAudioError } from "../audio/systemAudio";
import { type Problem, problemOf } from "../diagnostics/problem";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { RecorderHandle, RecorderStarter } from "./recordingCoordinator";

export interface StartPathPorts {
  readonly capture: {
    readonly recordStream: MediaStream | null;
    start(options: LiveCaptureStartOptions): Promise<void>;
    stop(): void;
  };
  readonly coordinator: { start(startRecorder: RecorderStarter): Promise<void> };
  getUserMedia(): Promise<MediaStream>;
  captureSystemAudio(): Promise<MediaStream>;
  startRecorder?: (
    stream: MediaStream,
    options: { onChunk: (chunk: Blob) => void },
  ) => RecorderHandle | null;
  feedAudio: (pcm: Float32Array) => void;
  startLive(language?: string): void;
  onProblem: (problem: Problem) => void;
  /** The sink the coordinator retained is authoritative from here on. */
  adoptCoordinatorOutput(): void;
  publishRecording(): void;
}

/** The parallel `.webm` recorder over the capture's mixed stream. Chunks go to the coordinator's `.webm` writer; the post-hoc pass reads that file back. */
function recorderStarter(ports: StartPathPorts): RecorderStarter {
  return (onChunk) => {
    try {
      return (ports.startRecorder ?? ((stream, options) => startOpusRecorder(stream, options)))(
        ports.capture.recordStream!,
        { onChunk },
      );
    } catch {
      return null; // no MediaRecorder → transcript-only recording, still valid
    }
  };
}

/** Local Recording: mic only, live-transcribed. Ordered so a cancelled folder picker aborts cleanly, which is why `engine.startLive()` is the LAST step. */
export async function startRecord(
  ports: StartPathPorts,
  language: TranscriptionLanguage | undefined,
): Promise<"started" | "mic-denied" | "start-failed"> {
  // LiveCapture owns `mic` (the whole capture graph) once `start()` is
  // called — a failed `start()` tears it back down itself.
  const liveCapture = ports.capture;
  let mic: MediaStream;
  try {
    mic = await ports.getUserMedia();
  } catch {
    return "mic-denied"; // `App` shows `MicDeniedScreen`; nothing acquired, nothing reported — the screen IS the message
  }
  try {
    // A dead mic during a plain recording is reported the same way as during a meeting: the recording keeps running.
    await liveCapture.start({
      mic,
      onPcm: ports.feedAudio,
      onMicSilence: () => ports.onProblem(problemOf("MIC_SILENT")),
    });
  } catch {
    // `liveCapture.start` already tore the mic + graph down itself. No `detail`: may carry filesystem/permission text.
    ports.onProblem(problemOf("RECORD_START_FAILED"));
    liveCapture.stop();
    return "start-failed";
  }

  // Open output/persistence/wake-lock + the parallel audio recorder.
  try {
    await ports.coordinator.start(recorderStarter(ports));
  } catch {
    // Every disk/permission failure lands here identically. LiveCapture owns the teardown now.
    ports.onProblem(problemOf("RECORD_START_FAILED"));
    liveCapture.stop();
    return "start-failed";
  }

  ports.adoptCoordinatorOutput();

  ports.startLive(language);
  ports.publishRecording();
  return "started";
}

/**
 * The "Online Meeting" path, deliberately record-only: mic + system audio
 * mixed to `.webm`, no live transcription (keeps the GPU free for the
 * meeting app). `stop()` later hands the recording to the post-hoc import
 * for transcription + diarization. Output folder must already be
 * chosen: `getDisplayMedia`'s picker needs the click's gesture.
 */
export async function startMeeting(
  ports: StartPathPorts,
): Promise<
  "started" | "mic-denied" | "start-failed" | "no-system-audio" | "cancelled" | "capture-failed"
> {
  // System audio first — its picker needs this click's gesture; a cancel
  // or missing checkbox aborts cleanly before touching the mic.
  let system: MediaStream;
  try {
    system = await ports.captureSystemAudio();
  } catch (error) {
    if (error instanceof SystemAudioError && error.reason === "no-audio-track")
      return "no-system-audio";
    if (error instanceof SystemAudioError && error.reason === "aborted") return "cancelled";
    return "capture-failed";
  }

  // Mic next; a denied mic tears `system` down here (LiveCapture never saw it).
  let mic: MediaStream;
  try {
    mic = await ports.getUserMedia();
  } catch {
    ports.onProblem(problemOf("MEETING_START_FAILED"));
    system.getTracks().forEach((track) => {
      track.stop();
    });
    return "mic-denied";
  }

  // LiveCapture owns both streams from here on. No `onPcm`: record-only, RMS still drives the VU meter internally.
  // `onMicSilence`: the VU meter sums mic + remote, so a dead mic looks healthy while only the other side is
  // recorded; LiveCapture watches the mic branch alone and reports once, but the recording keeps running.
  const liveCapture = ports.capture;
  try {
    await liveCapture.start({
      mic,
      system,
      onMicSilence: () => ports.onProblem(problemOf("MIC_SILENT")),
    });

    await ports.coordinator.start(recorderStarter(ports)); // no engine.startLive(): not transcribed live
    ports.adoptCoordinatorOutput();
    ports.publishRecording();
    return "started";
  } catch {
    // LiveCapture owns mic/system teardown now.
    ports.onProblem(problemOf("MEETING_START_FAILED"));
    liveCapture.stop();
    return "start-failed";
  }
}
