/** Structural types: there is no real Web Audio under Vitest (ADR-0007). */

export interface AudioNodeLike {
  connect(node: AudioNodeLike): void;
}

export interface MediaStreamAudioSourceNodeLike extends AudioNodeLike {
  disconnect(): void;
}

export interface MediaStreamAudioDestinationNodeLike extends AudioNodeLike {
  readonly stream: MediaStream;
}

export interface AudioContextLike {
  createMediaStreamSource(stream: MediaStream): MediaStreamAudioSourceNodeLike;
  createMediaStreamDestination(): MediaStreamAudioDestinationNodeLike;
}

export interface MixStreamsInput {
  mic: MediaStream;
  /** Absent/null means mic-only. */
  system?: MediaStream | null;
}

/** Tapped off the mic before the sum, so a dead mic stays visible during a meeting (ADR-0007). */
export type MicMonitorNode = AudioNodeLike;

export interface ConnectedMixedSources {
  recordStream: MediaStream;
  teardown: () => void;
}

/** Both sources feed the worklet and the recording destination; teardown disconnects only the source nodes created here. */
export function connectMixedSources(
  ctx: AudioContextLike,
  streams: MixStreamsInput,
  workletNode: AudioNodeLike,
  micMonitor?: MicMonitorNode,
): ConnectedMixedSources {
  const dest = ctx.createMediaStreamDestination();
  const sources: MediaStreamAudioSourceNodeLike[] = [];

  const wire = (stream: MediaStream, extra?: AudioNodeLike) => {
    const source = ctx.createMediaStreamSource(stream);
    source.connect(workletNode);
    source.connect(dest);
    // Pure tap, nothing routed onward: it must not colour the recording or the transcription feed.
    if (extra) source.connect(extra);
    sources.push(source);
  };

  wire(streams.mic, micMonitor);
  if (streams.system) {
    wire(streams.system);
  }

  return {
    recordStream: dest.stream,
    teardown: () => {
      for (const source of sources) {
        source.disconnect();
      }
    },
  };
}
