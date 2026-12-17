/**
 * The import screen shown when the landing-page `ModeToggle` is set to
 * "Datei laden" ("load file"). One button invokes `pickAudioFile()`; once a
 * file is picked, its name is shown and its `Blob` is handed to
 * `onFileSelected`.
 *
 * `showOpenFilePicker` (this screen's file dialog) and `showDirectoryPicker`
 * (the output-folder dialog) each need their OWN user gesture, so this
 * screen always costs two clicks: file first, then, if no folder is set
 * yet, "Speicherort wählen" ("choose storage location") as the second gesture.
 * `App.tsx` starts the parked import once the folder resolves. When a
 * folder is already set, the file click alone starts the run.
 */
import { useCallback, useState } from "react";
import { t } from "../i18n";
import {
  type AudioFileSourceDeps,
  type PickedAudioFile,
  pickAudioFile,
} from "../input/audioFileSource";
import type { SessionSnapshot } from "../session/sessionController";

export interface ImportViewProps {
  /** Called once a file is actually picked (never on cancel) — hands the Blob to `App`. */
  onFileSelected: (file: PickedAudioFile) => void;
  /** Injected picker, defaults to the real `pickAudioFile`. Overridden in tests. */
  pickFile?: (deps?: AudioFileSourceDeps) => Promise<PickedAudioFile | null>;
  /**
   * The chosen storage target (`SessionSnapshot.output`) — `output.chosen`
   * gates the "Speicherort wählen" ("choose storage location") step: `false` +
   * a picked file → this screen becomes that step. `output.isFallback` is the
   * Firefox/Safari fallback-honesty fix, same meaning as
   * `RecordSetupView.tsx`'s prop doc.
   */
  output: SessionSnapshot["output"];
  /** Opens the folder picker (`App.tsx`'s `createFileSink()`, within this click's gesture); `App.tsx` starts the parked import once it resolves. */
  onChooseFolder: () => void;
  /** The shared transcription-language dropdown (`LanguageSelect`, owned by App) — rendered once the folder is set. */
  languageControl?: React.ReactNode;
}

export function ImportView({
  onFileSelected,
  pickFile = pickAudioFile,
  output,
  onChooseFolder,
  languageControl,
}: ImportViewProps) {
  const [picking, setPicking] = useState(false);
  const [selected, setSelected] = useState<PickedAudioFile | null>(null);

  const handlePick = useCallback(async () => {
    setPicking(true);
    try {
      const file = await pickFile();
      if (file) {
        setSelected(file);
        onFileSelected(file);
      }
      // `file === null` is the documented cancel/failure case — resting
      // state, nothing to do.
    } catch {
      // `pickFile`'s real contract (`audioFileSource.ts`) never rejects —
      // this guards against a misbehaving injected fake (or a future
      // variant) so a picker failure still lands back at a clean resting
      // state instead of an unhandled rejection.
    } finally {
      setPicking(false);
    }
  }, [pickFile, onFileSelected]);

  // Step 2 of 2: the file is picked, the folder isn't — the only affordance
  // left is "Speicherort wählen" ("choose storage location"), and choosing it
  // starts the import.
  if (selected && !output.chosen) {
    return (
      <div className="import-view" data-status="needs-folder">
        {/* `import.selectedPending`, not `import.selected`: nothing is being
            processed yet — that only starts when the folder resolves. */}
        <p className="import-view__message">
          {t("import.selectedPending", { name: selected.name })}
        </p>
        <p className="import-view__selected">{t("import.needsFolderMessage")}</p>
        <button type="button" className="import-view__action" onClick={onChooseFolder}>
          {t("setup.chooseLocation")}
        </button>
      </div>
    );
  }

  return (
    <div className="import-view" data-status={picking ? "picking" : "idle"}>
      <p className="import-view__message">{t("import.message")}</p>
      {/* Firefox/Safari fallback-honesty fix: shown instead of trusting a
          silently-resolved OPFS fallback to read like a real chosen folder. */}
      {output.isFallback && <p className="import-view__selected">{t("import.fallbackNote")}</p>}
      <button
        type="button"
        className="import-view__action"
        onClick={() => void handlePick()}
        disabled={picking}
      >
        {t("import.pickFile")}
      </button>
      {languageControl}
      {selected && (
        <p className="import-view__selected">{t("import.selected", { name: selected.name })}</p>
      )}
    </div>
  );
}
