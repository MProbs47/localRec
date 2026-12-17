/**
 * The speaker-labeled transcript + rename UI (SD-2). Turns are grouped by the
 * IDENTICAL rule as `speakerTranscript.ts`'s `formatTranscriptTextWithSpeakers`,
 * so screen and exported file never disagree. Names are user-correctable
 * overrides in a local `Map`; `onRenameSpeaker` lets `App.tsx` persist them.
 *
 * SD-3 fallback: a `speaker === null` turn has no name label, so an all-`null`
 * transcript reads like a plain one.
 */
import { type ChangeEvent, useState } from "react";
import type { AlignedSegment } from "../diarization/align";
import { t } from "../i18n";
import { speakerLabel } from "../i18n/speakerLabel";

export interface SpeakerViewProps {
  segments: readonly AlignedSegment[];
  onRenameSpeaker?: (speaker: number, name: string) => void;
  className?: string;
}

interface Turn {
  speaker: number | null;
  /** Index of the turn's first segment: unique per turn, unlike a start time. */
  firstSegment: number;
  text: string;
}

/** Same rule as `formatTranscriptTextWithSpeakers` (`speakerTranscript.ts`), kept in lockstep on purpose. */
function groupTurns(segments: readonly AlignedSegment[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;

  for (const [index, segment] of segments.entries()) {
    const text = segment.text.trim();
    if (text.length === 0) continue;
    if (current && segment.speaker === current.speaker) {
      current.text += ` ${text}`;
    } else {
      current = { speaker: segment.speaker, firstSegment: index, text };
      turns.push(current);
    }
  }
  return turns;
}

function distinctSpeakers(turns: readonly Turn[]): number[] {
  const seen = new Set<number>();
  const order: number[] = [];
  for (const turn of turns) {
    if (turn.speaker === null || seen.has(turn.speaker)) continue;
    seen.add(turn.speaker);
    order.push(turn.speaker);
  }
  return order;
}

export function SpeakerView({ segments, onRenameSpeaker, className }: SpeakerViewProps) {
  const [names, setNames] = useState<Map<number, string>>(new Map());

  const turns = groupTurns(segments);
  const speakers = distinctSpeakers(turns);

  const displayName = (speaker: number) => names.get(speaker) ?? speakerLabel(speaker);

  const handleRename = (speaker: number) => (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setNames((prev) => new Map(prev).set(speaker, value));
    onRenameSpeaker?.(speaker, value);
  };

  const rootClassName = ["speaker-view", className].filter(Boolean).join(" ");

  return (
    <div className={rootClassName}>
      {speakers.length > 0 && (
        <ul className="speaker-view__roster">
          {speakers.map((speaker) => {
            const inputId = `speaker-view__name-${speaker}`;
            return (
              <li key={speaker} className="speaker-view__roster-item">
                <label htmlFor={inputId}>
                  {t("speaker.nameForLabel", { label: speakerLabel(speaker) })}
                </label>
                <input
                  id={inputId}
                  type="text"
                  className="speaker-view__name-input"
                  value={displayName(speaker)}
                  onChange={handleRename(speaker)}
                />
              </li>
            );
          })}
        </ul>
      )}

      <div className="speaker-view__turns">
        {turns.map((turn) => (
          <p key={turn.firstSegment} className="speaker-view__turn">
            {turn.speaker !== null && (
              <strong className="speaker-view__turn-name">{displayName(turn.speaker)}</strong>
            )}
            <span className="speaker-view__turn-text">{turn.text}</span>
          </p>
        ))}
      </div>
    </div>
  );
}
