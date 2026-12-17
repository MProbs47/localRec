import { useEffect, useRef, useState } from "react";
import type { Clock } from "./runtime/clock";
import type { SessionSnapshot } from "./session/sessionController";

interface RunClocksInput {
  clock: Clock;
  phase: SessionSnapshot["phase"];
  recording: boolean;
  annotationStatus: SessionSnapshot["annotation"]["status"];
  importing: boolean;
}

/** The three run clocks: Recording, Annotation and Import elapsed time. */
export function useRunClocks({
  clock,
  phase,
  recording,
  annotationStatus,
  importing,
}: RunClocksInput) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [importElapsedMs, setImportElapsedMs] = useState(0);
  const [annotationElapsedMs, setAnnotationElapsedMs] = useState(0);
  const elapsedRef = useRef(elapsedMs);
  elapsedRef.current = elapsedMs;

  // Must happen the instant `phase` flips to `'recording'`: the
  // recording-clock effect below reads `elapsedRef.current` at that same flip
  // (a ref, so the effect does not re-run on every `elapsedMs` tick), so
  // resetting any later would carry over a stale value.
  useEffect(() => {
    if (phase === "recording") {
      setElapsedMs(0);
    }
  }, [phase]);

  useEffect(() => {
    if (!recording) return;
    const startedAt = clock.now() - elapsedRef.current;
    const id = clock.setInterval(() => setElapsedMs(clock.now() - startedAt), 250);
    return () => clock.clearInterval(id);
  }, [recording, clock]);

  useEffect(() => {
    if (annotationStatus !== "running") {
      setAnnotationElapsedMs(0);
      return;
    }
    const startedAt = clock.now();
    setAnnotationElapsedMs(0);
    const id = clock.setInterval(() => setAnnotationElapsedMs(clock.now() - startedAt), 500);
    return () => clock.clearInterval(id);
  }, [annotationStatus, clock]);

  // Not merged with the annotation timer above: each needs its own gating
  // value and setter, for no real second caller.
  useEffect(() => {
    if (!importing) return;
    const startedAt = clock.now();
    setImportElapsedMs(0);
    const id = clock.setInterval(() => setImportElapsedMs(clock.now() - startedAt), 500);
    return () => clock.clearInterval(id);
  }, [importing, clock]);

  return { elapsedMs, importElapsedMs, annotationElapsedMs };
}
