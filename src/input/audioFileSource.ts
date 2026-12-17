/**
 * The file-import entry point. Turns a user's file-picker gesture into a
 * `Blob` + display name — nothing else; it does not decode, touch the
 * network, or know about `audioDecode.ts`. Accepts audio AND video
 * containers (R18): a meeting exported from Teams or Zoom arrives as video,
 * and the ranged reader takes its primary audio track.
 *
 * Two ways to get a file, feature-detected (KTD7-style, no user-facing
 * switch): `showOpenFilePicker` where present, else a programmatic
 * `<input type="file">` fallback. Both resolve to the same
 * `PickedAudioFile | null` shape. Reached through an injected structural
 * env, defaulting to `globalThis`, mirroring `fileSink.ts`.
 *
 * Cancel is not an error: `showOpenFilePicker` rejects `AbortError` on
 * dismiss, the `<input>` fallback fires `cancel` (or no `change` at all on
 * older browsers) — either way `pickAudioFile` resolves to `null`, never
 * throws. Any other picker failure is also swallowed to `null`, since there
 * is no import error UI yet to surface it through.
 */

/** The picked file's bytes and its name (for the "ausgewählt: «name»" / "selected: «name»" placeholder — see `ImportView.tsx`). Never processed here. */
export interface PickedAudioFile {
  readonly blob: Blob;
  readonly name: string;
}

// --- File System Access surface (structural, injectable — mirrors fileSink.ts) ---

/**
 * The exact structural slice of a real `File` this module needs —
 * deliberately not the ambient DOM `File` type, same discipline as
 * `pcmRangeSource.ts`'s `DecodedSampleLike` for a real decoded packet. A real
 * `File` (from either picker path) satisfies this structurally: it already
 * *is* a `Blob` (ambient type, used the same way throughout this codebase —
 * e.g. `fileSink.ts`/`audioDecode.ts` — so it isn't re-shimmed here) plus a
 * `name`.
 */
export interface PickedFileLike extends Blob {
  readonly name: string;
}

export interface FileSystemFileHandleLike {
  getFile(): Promise<PickedFileLike>;
}

export interface OpenFilePickerOptionsLike {
  types?: { description?: string; accept: Record<string, string[]> }[];
  multiple?: boolean;
}

/** The real global surface this file needs from `showOpenFilePicker` — reached through an injectable env, defaulting to `globalThis`, same pattern as `fileSink.ts`'s `FileSystemAccessEnvLike`. */
export interface AudioFileSourceEnvLike {
  showOpenFilePicker?: (options?: OpenFilePickerOptionsLike) => Promise<FileSystemFileHandleLike[]>;
}

function getGlobalEnv(): AudioFileSourceEnvLike {
  return globalThis as unknown as AudioFileSourceEnvLike;
}

/** Pure feature detection — exported so callers can ask without duplicating the check, same as `fileSink.ts`'s `hasFileSystemAccess`. */
export function hasShowOpenFilePicker(env: AudioFileSourceEnvLike = getGlobalEnv()): boolean {
  return typeof env.showOpenFilePicker === "function";
}

/** Extensions offered to `showOpenFilePicker`'s `audio/*` accept filter — a representative, not exhaustive, list; the browser's own audio-file heuristics (MIME sniffing) do the real gating. */
const AUDIO_FILE_EXTENSIONS = [".wav", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".webm", ".flac"];

/**
 * Video containers the picker also accepts (R18). A meeting exported from
 * Teams or Zoom arrives as video, and refusing it at the file picker would
 * leave the user with no on-device path at all — the reader takes the primary
 * audio track and never touches the video one. `.webm` appears only in the
 * audio list above; it is one container either way.
 */
const VIDEO_FILE_EXTENSIONS = [".mp4", ".mov", ".m4v", ".mkv"];

/** The `<input type="file">` fallback's filter, matching the two lists above. */
export const IMPORT_ACCEPT = "audio/*,video/*";

async function pickViaFileSystemAccess(
  env: AudioFileSourceEnvLike,
): Promise<PickedAudioFile | null> {
  try {
    const handles = await env.showOpenFilePicker!({
      types: [
        {
          description: "Audio or video file",
          accept: { "audio/*": AUDIO_FILE_EXTENSIONS, "video/*": VIDEO_FILE_EXTENSIONS },
        },
      ],
      multiple: false,
    });
    const handle = handles[0];
    if (!handle) return null; // defensive — a real picker never resolves an empty array on success
    const file = await handle.getFile();
    return { blob: file, name: file.name };
  } catch {
    // AbortError (cancel) and any other picker failure both resolve to
    // `null` here — see file header for why no error is ever propagated.
    return null;
  }
}

// --- <input type=file> fallback surface (structural, injectable) ----------

/**
 * The narrow slice of `HTMLInputElement` the fallback needs. A real
 * `<input type="file">` satisfies this structurally; tests inject a plain
 * fake so the `change`/`cancel` → resolve wiring below runs for real without
 * jsdom or a real dialog.
 */
export interface FileInputLike {
  accept: string;
  click(): void;
  addEventListener(type: "change" | "cancel", listener: () => void): void;
  removeEventListener(type: "change" | "cancel", listener: () => void): void;
  readonly files: ArrayLike<PickedFileLike> | null;
  /** Detaches the element again once the pick has resolved — optional because a fake test double has nothing to detach. */
  remove?(): void;
}

/**
 * Real `<input type="file">` access point (manual milestone, not
 * unit-tested). Appended off-screen (not `display: none` — some browsers
 * won't dispatch a click on a display:none element) so `.click()` reliably
 * opens the native dialog; removed again once `pickViaInputFallback` settles.
 */
function createDefaultFileInput(): FileInputLike {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = IMPORT_ACCEPT;
  input.style.position = "fixed";
  input.style.top = "-1000px";
  input.style.left = "-1000px";
  input.style.opacity = "0";
  input.style.pointerEvents = "none";
  document.body.appendChild(input);
  return input as unknown as FileInputLike;
}

function pickViaInputFallback(
  createFileInput: () => FileInputLike,
): Promise<PickedAudioFile | null> {
  return new Promise((resolve) => {
    const input = createFileInput();
    // The filter is a routing decision, not an element-creation detail — set
    // here so it holds for any injected element, not just the real one.
    input.accept = IMPORT_ACCEPT;
    let settled = false;

    const settle = (result: PickedAudioFile | null) => {
      if (settled) return;
      settled = true;
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      input.remove?.();
      resolve(result);
    };

    function onChange() {
      const file = input.files?.[0] ?? null;
      settle(file ? { blob: file, name: file.name } : null);
    }
    function onCancel() {
      settle(null);
    }

    input.addEventListener("change", onChange);
    input.addEventListener("cancel", onCancel);
    input.click();
  });
}

// --- Router (feature-detection decides, same shape as fileSink.ts) --------

export interface AudioFileSourceDeps {
  /** Feature-detection & picker surface — defaults to `globalThis`. */
  env?: AudioFileSourceEnvLike;
  /** Creates the `<input type=file>` fallback element — defaults to a real, off-screen `document.createElement('input')`. Injected for tests. */
  createFileInput?: () => FileInputLike;
}

/**
 * "Datei wählen" ("choose file"): picks one audio file and resolves to its
 * `Blob` + name, or `null` if the user cancels (see file header). Never
 * throws. Feature-detects `showOpenFilePicker` first; falls back to a
 * programmatic `<input type="file">` everywhere else.
 */
export async function pickAudioFile(
  deps: AudioFileSourceDeps = {},
): Promise<PickedAudioFile | null> {
  const env = deps.env ?? getGlobalEnv();
  if (hasShowOpenFilePicker(env)) {
    return pickViaFileSystemAccess(env);
  }
  const createFileInput = deps.createFileInput ?? createDefaultFileInput;
  return pickViaInputFallback(createFileInput);
}
