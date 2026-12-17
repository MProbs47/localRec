/** A local structural subset, not transformers.js' `ProgressInfo`: engine-agnostic and testable without the library. */
export interface ModelFileProgressEvent {
  status: string;
  file: string;
  loaded: number;
  total: number;
}

export type ProgressListener = (fraction: number) => void;

/** The reported 0..1 fraction never decreases, whatever order or retries the events arrive in. */
export function createProgressAggregator(
  expectedFileCount: number,
  onProgress: ProgressListener,
  // Whisper's q4f16 weights are plain `*.onnx`, so `whisperEngine.ts` passes its own matcher or the bar
  // sits at 0. The tiny `.json`/tokenizer files must never match: they would make the fraction jump.
  matchesFile: (file: string) => boolean = (file) => file.endsWith(".onnx_data"),
): (event: ModelFileProgressEvent) => void {
  const perFileFraction = new Map<string, number>();
  let highWaterMark = 0;

  return (event) => {
    if (event.status !== "progress" || !matchesFile(event.file) || event.total === 0) {
      return;
    }

    const fraction = event.loaded / event.total;
    const previous = perFileFraction.get(event.file) ?? 0;
    // Per file: a retried event must not move its contribution backwards.
    perFileFraction.set(event.file, Math.max(previous, fraction));

    const summed = Array.from(perFileFraction.values()).reduce((sum, value) => sum + value, 0);
    const overall = Math.min(summed / expectedFileCount, 1);

    highWaterMark = Math.max(highWaterMark, overall);
    onProgress(highWaterMark);
  };
}
