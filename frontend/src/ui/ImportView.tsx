/**
 * The import screen for the landing `ModeToggle`'s "load file" mode.
 * `showOpenFilePicker` and `showDirectoryPicker` each need their OWN user
 * gesture, so with no folder set this costs two clicks (file, then folder);
 * `App.tsx` starts the parked import once the folder resolves.
 */
import { useCallback, useState } from "react";
import { t } from "../i18n";
import {
  type AudioFileSourceDeps,
  type PickedAudioFile,
  pickAudioFile,
} from "../input/audioFileSource";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import { NextStepNumber, type NextStepTarget } from "./nextStep";

export interface ImportViewProps {
  onFileSelected: (file: PickedAudioFile) => void;
  pickFile?: (deps?: AudioFileSourceDeps) => Promise<PickedAudioFile | null>;
  /** `output.chosen` gates the folder step; `isFallback` is the Firefox/Safari fallback-honesty flag. */
  output: SessionSnapshot["output"];
  onChooseFolder: () => void;
  languageControl?: React.ReactNode;
  nextStep?: NextStepTarget | null;
}

export function ImportView({
  onFileSelected,
  pickFile = pickAudioFile,
  output,
  onChooseFolder,
  languageControl,
  nextStep,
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
    } catch {
      // `pickFile`'s real contract never rejects; this guards a misbehaving injected
      // fake so a failure still lands in a clean resting state.
    } finally {
      setPicking(false);
    }
  }, [pickFile, onFileSelected]);

  // Step 2 of 2: file picked, folder not yet; choosing it starts the import.
  if (selected && !output.chosen) {
    const folderCue: NextStepTarget | undefined = nextStep === "folder" ? "folder" : undefined;
    return (
      <div className="import-view" data-status="needs-folder">
        {/* `import.selectedPending`, not `import.selected`: nothing is being
            processed yet — that only starts when the folder resolves. */}
        <p className="import-view__message">
          {t("import.selectedPending", { name: selected.name })}
        </p>
        <p className="import-view__selected">{t("import.needsFolderMessage")}</p>
        <button
          type="button"
          className="import-view__action"
          onClick={onChooseFolder}
          data-next-step={folderCue}
        >
          <NextStepNumber step={folderCue} />
          {t("setup.chooseLocation")}
        </button>
      </div>
    );
  }

  // By owner decision 2026-07-27 an import picks the file first and the folder second, so until
  // a file is parked "Datei wählen" ("choose file") is the only way to reach the folder picker.
  const fileCue: NextStepTarget | undefined =
    (nextStep === "file" || nextStep === "folder") && !picking ? nextStep : undefined;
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
        data-next-step={fileCue}
      >
        <NextStepNumber step={fileCue} />
        {t("import.pickFile")}
      </button>
      {languageControl}
      {selected && (
        <p className="import-view__selected">{t("import.selected", { name: selected.name })}</p>
      )}
    </div>
  );
}
