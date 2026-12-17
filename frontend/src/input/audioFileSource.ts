/**
 * Picker gesture to `Blob` + name only (no decoding). Audio AND video containers are accepted (R18):
 * a Teams/Zoom export is video and the ranged reader takes its audio track.
 * `showOpenFilePicker` cancel (AbortError) and every other picker failure resolve to `null`, never throw (no import error UI yet).
 * The `<input>` fallback fires `cancel` on dismiss; older browsers fire no event at all, so that promise stays pending.
 */

export interface PickedAudioFile {
  readonly blob: Blob;
  readonly name: string;
}

export interface PickedFileLike extends Blob {
  readonly name: string;
}

export interface FileSystemFileHandleLike {
  getFile(): Promise<PickedFileLike>;
}

interface OpenFilePickerOptionsLike {
  types?: { description?: string; accept: Record<string, string[]> }[];
  multiple?: boolean;
}

export interface AudioFileSourceEnvLike {
  showOpenFilePicker?: (options?: OpenFilePickerOptionsLike) => Promise<FileSystemFileHandleLike[]>;
}

function getGlobalEnv(): AudioFileSourceEnvLike {
  return globalThis as unknown as AudioFileSourceEnvLike;
}

export function hasShowOpenFilePicker(env: AudioFileSourceEnvLike = getGlobalEnv()): boolean {
  return typeof env.showOpenFilePicker === "function";
}

/** Representative, not exhaustive: the browser's MIME sniffing does the real gating. */
const AUDIO_FILE_EXTENSIONS = [".wav", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".webm", ".flac"];

/** R18: refusing video would leave a meeting export with no on-device path. `.webm` is listed above only. */
const VIDEO_FILE_EXTENSIONS = [".mp4", ".mov", ".m4v", ".mkv"];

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
    if (!handle) return null;
    const file = await handle.getFile();
    return { blob: file, name: file.name };
  } catch {
    // AbortError (cancel) and any other failure alike: see header.
    return null;
  }
}

export interface FileInputLike {
  accept: string;
  click(): void;
  addEventListener(type: "change" | "cancel", listener: () => void): void;
  removeEventListener(type: "change" | "cancel", listener: () => void): void;
  readonly files: ArrayLike<PickedFileLike> | null;
  remove?(): void;
}

/** Off-screen, not `display: none`: some browsers won't dispatch a click on a display:none element. Manual milestone, not unit-tested. */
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
    // Set here so the filter also holds for an injected element.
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

export interface AudioFileSourceDeps {
  env?: AudioFileSourceEnvLike;
  createFileInput?: () => FileInputLike;
}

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
