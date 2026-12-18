/** Local Recording and the record-only Online Meeting. The order of awaits, problem reports and phase changes is pinned by the controller's tests. */

import { startOpusRecorder } from "../audio/recorder";
import { SystemAudioError } from "../audio/systemAudio";
import { type Problem, problemOf } from "../diagnostics/problem";
import type { TranscriptionLanguage } from "../worker/model/transcriptionLanguage";
import type { RecorderStarter } from "./recordingCoordinator";
import type { CaptureLike, SessionControllerDeps } from "./sessionPorts";

export interface StartPathPorts {
  readonly capture: Pick<CaptureLike, "recordStream" | "start" | "stop">;
  readonly coordinator: { start(startRecorder: RecorderStarter): Promise<void> };
  getUserMedia(): Promise<MediaStream>;
  captureSystemAudio(): Promise<MediaStream>;
  startRecorder?: SessionControllerDeps["startRecorder"];
  feedAudio: (pcm: Float32Array) => void;
  startLive(language: TranscriptionLanguage): void;
  onProblem: (problem: Problem) => void;
  adoptCoordinatorOutput(): void;
  publishRecording(): void;
}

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

/** Ordered so a cancelled folder picker aborts cleanly: `ports.startLive` is the last step before the recording phase is published. */
export async function startRecord(
  ports: StartPathPorts,
  language: TranscriptionLanguage,
): Promise<"started" | "mic-denied" | "start-failed"> {
  const liveCapture = ports.capture;
  let mic: MediaStream;
  try {
    mic = await ports.getUserMedia();
  } catch {
    return "mic-denied"; // the `MicDeniedScreen` is the message; nothing reported
  }
  try {
    await liveCapture.start({
      mic,
      onPcm: ports.feedAudio,
      onMicSilence: () => ports.onProblem(problemOf("MIC_SILENT")),
      onSourceEnded: (source) =>
        ports.onProblem(problemOf(source === "microphone" ? "MIC_ENDED" : "SYSTEM_AUDIO_ENDED")),
    });
  } catch {
    // `start` tore the mic + graph down itself. No `detail`: may carry filesystem/permission text.
    ports.onProblem(problemOf("RECORD_START_FAILED"));
    liveCapture.stop();
    return "start-failed";
  }

  try {
    await ports.coordinator.start(recorderStarter(ports));
  } catch {
    ports.onProblem(problemOf("RECORD_START_FAILED"));
    liveCapture.stop();
    return "start-failed";
  }

  ports.adoptCoordinatorOutput();

  ports.startLive(language);
  ports.publishRecording();
  return "started";
}

/** Record-only (keeps the GPU free for the meeting app); output folder must already be chosen: `getDisplayMedia`'s picker needs the click's gesture. */
export async function startMeeting(
  ports: StartPathPorts,
): Promise<
  "started" | "mic-denied" | "start-failed" | "no-system-audio" | "cancelled" | "capture-failed"
> {
  // System audio first: its picker needs the click's gesture; a cancel aborts before the mic is touched.
  let system: MediaStream;
  try {
    system = await ports.captureSystemAudio();
  } catch (error) {
    if (error instanceof SystemAudioError && error.reason === "no-audio-track")
      return "no-system-audio";
    if (error instanceof SystemAudioError && error.reason === "aborted") return "cancelled";
    return "capture-failed";
  }

  // A denied mic tears `system` down here: LiveCapture never saw it.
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

  // `onMicSilence`: the VU meter sums mic + remote, so a dead mic looks healthy while only the other side is
  // recorded; LiveCapture watches the mic branch alone and reports once, but the recording keeps running.
  const liveCapture = ports.capture;
  try {
    await liveCapture.start({
      mic,
      system,
      onMicSilence: () => ports.onProblem(problemOf("MIC_SILENT")),
      onSourceEnded: (source) =>
        ports.onProblem(problemOf(source === "microphone" ? "MIC_ENDED" : "SYSTEM_AUDIO_ENDED")),
    });

    await ports.coordinator.start(recorderStarter(ports)); // no ports.startLive: not transcribed live
    ports.adoptCoordinatorOutput();
    ports.publishRecording();
    return "started";
  } catch {
    ports.onProblem(problemOf("MEETING_START_FAILED"));
    liveCapture.stop();
    return "start-failed";
  }
}
