/** Alignment (SD-2, ADR-0008): a speaker is only added; transcript timestamps never change. */
import type { SpeakerTimeline } from "./types";

export interface TimedTextSegment {
  text: string;
  startMs: number;
  endMs: number;
}

/** `speaker` is `null` when no speaker overlaps (also for an empty timeline, SD-3). */
export interface AlignedSegment extends TimedTextSegment {
  speaker: number | null;
}

function overlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/** Most total overlapped ms wins; ties go to the lower speaker index (deterministic). */
export function assignSpeaker(
  segment: { startMs: number; endMs: number },
  timeline: SpeakerTimeline,
): number | null {
  const overlapBySpeaker = new Map<number, number>();
  for (const turn of timeline) {
    const o = overlapMs(segment.startMs, segment.endMs, turn.startMs, turn.endMs);
    if (o > 0) overlapBySpeaker.set(turn.speaker, (overlapBySpeaker.get(turn.speaker) ?? 0) + o);
  }

  let best: number | null = null;
  let bestOverlap = 0;
  for (const [speaker, total] of overlapBySpeaker) {
    if (total > bestOverlap || (total === bestOverlap && best !== null && speaker < best)) {
      bestOverlap = total;
      best = speaker;
    }
  }
  return best;
}

export function alignTranscript(
  segments: readonly TimedTextSegment[],
  timeline: SpeakerTimeline,
): AlignedSegment[] {
  return segments.map((s) => ({ ...s, speaker: assignSpeaker(s, timeline) }));
}
