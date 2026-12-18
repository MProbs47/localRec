/**
 * Copy-paste diagnostic report for a failed decode (ADR-0005). Best-effort and
 * must never throw: it runs in an error path. Every fact arrives as a
 * parameter (no `MediaSource` in Node); globals are read only in
 * `collectAudioDecodeDiagnostics()`.
 */

/** What `sniffContainer` found from the first bytes. */
export interface ContainerInfo {
  container: string;
  brand?: string;
  notes: string[];
}

function fourcc(view: DataView, offset: number): string {
  let out = "";
  for (let i = 0; i < 4; i++) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

/** Magic-byte container sniff. Total: never throws, every giving-up point becomes a note (ADR-0005). */
export function sniffContainer(bytes: Uint8Array): ContainerInfo {
  const info: ContainerInfo = { container: "unknown", notes: [] };
  try {
    if (bytes.byteLength < 12) {
      info.notes.push(`only ${bytes.byteLength} bytes — too short to identify`);
      return info;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const head = fourcc(view, 0);
    if (fourcc(view, 4) === "ftyp") {
      info.container = "mp4";
      info.brand = fourcc(view, 8);
      return info;
    }
    if (head === "RIFF" && fourcc(view, 8) === "WAVE") info.container = "wav";
    else if (head === "OggS") info.container = "ogg";
    else if (head === "fLaC") info.container = "flac";
    else if (view.getUint32(0) === 0x1a45dfa3)
      info.container = "matroska"; // webm/mkv EBML
    else if (head.startsWith("ID3")) info.container = "mp3";
    else if (view.getUint8(0) === 0xff && (view.getUint8(1) & 0xe0) === 0xe0)
      info.container = "mp3-or-adts";
    else
      info.notes.push(
        `unrecognised magic bytes ${[...bytes.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" ")}`,
      );
  } catch (error) {
    info.notes.push(`container sniff failed: ${describeThrown(error)}`);
  }
  return info;
}

/** Probed codec strings, shortest label first so the report line stays one line; `ac-3`/`ec-3` are included because Chromium does not decode them. */
const PROBED_CODECS: readonly (readonly [label: string, mimeType: string])[] = [
  ["aac-lc", 'audio/mp4; codecs="mp4a.40.2"'],
  ["he-aac", 'audio/mp4; codecs="mp4a.40.5"'],
  ["xhe-aac", 'audio/mp4; codecs="mp4a.40.42"'],
  ["ac-3", 'audio/mp4; codecs="ac-3"'],
  ["ec-3", 'audio/mp4; codecs="ec-3"'],
  ["alac", 'audio/mp4; codecs="alac"'],
  ["opus-webm", 'audio/webm; codecs="opus"'],
  ["mp3", "audio/mpeg"],
  ["flac", "audio/flac"],
];

export interface CodecProbeEnvLike {
  MediaSource?: { isTypeSupported(type: string): boolean };
}

/** `null` when there is no `MediaSource` to ask — reported, not guessed. */
export function probeCodecSupport(env: CodecProbeEnvLike): Record<string, boolean> | null {
  const mediaSource = env.MediaSource;
  if (!mediaSource || typeof mediaSource.isTypeSupported !== "function") return null;
  const support: Record<string, boolean> = {};
  for (const [label, mimeType] of PROBED_CODECS) {
    try {
      support[label] = mediaSource.isTypeSupported(mimeType);
    } catch {
      support[label] = false; // a throwing probe counts as "no" — never abort the whole report over one codec string
    }
  }
  return support;
}

/** One readable line; a `DOMException`'s `name` (`EncodingError` vs `NotSupportedError`) is the discriminating part, so it is kept. */
export function describeThrown(error: unknown): string {
  if (error instanceof Error) return error.name ? `${error.name}: ${error.message}` : error.message;
  if (error === undefined) return "(none)";
  return String(error);
}

/** The collector knows the file's name, the report is pasted into a PUBLIC issue (C-3): it must not appear in the cause. */
function withoutFileName(text: string, fileName: string | undefined): string {
  return fileName ? text.split(fileName).join("(file)") : text;
}

/** `h:mm:ss`, as a player shows it. */
export function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const minutes = Math.floor((total % 3600) / 60);
  return `${Math.floor(total / 3600)}:${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function formatBytes(size: number): string {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GB`;
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${size} bytes`;
}

export interface DiagnosticsInput {
  code: string;
  cause: unknown;
  /** Only to strip it from `cause`; never written into the report. */
  fileName?: string;
  /** Dot-prefixed extension, never the file name: the report is pasted into a PUBLIC issue (C-3). */
  fileExtension?: string;
  fileSize?: number;
  /** `File.type` as the OS reported it, kept so a disagreement with the sniffed container is visible. */
  fileType?: string;
  container?: ContainerInfo;
  codecSupport?: Record<string, boolean> | null;
  audioContext?: string;
  userAgent?: string;
}

/** The audio block of the report. Pure. */
function formatAudioFacts(input: DiagnosticsInput): string[] {
  return [
    ...fileLines(input),
    ...(input.container ? containerLines(input.container) : []),
    ...(input.audioContext ? [`audio context: ${input.audioContext}`] : []),
    ...codecLines(input.codecSupport),
  ];
}

function fileLines(input: DiagnosticsInput): string[] {
  const fileParts = [input.fileExtension ?? "(no extension)"];
  if (input.fileSize !== undefined) fileParts.push(formatBytes(input.fileSize));
  fileParts.push(input.fileType ? input.fileType : "(no MIME type)");
  return [`file: ${fileParts.join(" | ")}`];
}

function containerLines(container: ContainerInfo): string[] {
  return [
    `container: ${[container.container, ...(container.brand ? [`brand ${container.brand.trim()}`] : [])].join(" | ")}`,
    ...container.notes.map((note) => `note: ${note}`),
  ];
}

function codecLines(codecSupport: DiagnosticsInput["codecSupport"]): string[] {
  if (codecSupport === null) return ["codecs: no MediaSource to probe"];
  if (codecSupport === undefined) return [];
  const flags = Object.entries(codecSupport).map(([label, ok]) => `${label}=${ok ? "yes" : "no"}`);
  return [`codecs: ${flags.join(" ")}`];
}

/** Plain lines, not JSON: it is pasted into an e-mail or chat and must survive that readable. Pure. */
export function formatDiagnosticsReport(input: DiagnosticsInput): string {
  const lines: string[] = [
    "localRec audio decode report",
    `code: ${input.code}`,
    `cause: ${withoutFileName(describeThrown(input.cause), input.fileName)}`,
  ];
  lines.push(...formatAudioFacts(input));
  if (input.userAgent) lines.push(`browser: ${input.userAgent}`);
  return lines.join("\n");
}

// Real-globals access point: `MediaSource` and `navigator` are read only in
// `collectAudioDecodeDiagnostics`; everything above takes parameters.

interface DiagnosticsEnvLike extends CodecProbeEnvLike {
  navigator?: { userAgent?: string };
}

// The `audio context:` line comes from the reader as `failure.audioContext`:
// only it knows the context that decodes. Do not look it up here (ADR-0005).

/**
 * CLOSED allowlist, not a shape pattern: a shape check let a surname
 * (`notes.Meier` → `.Meier`) through (C-3, ADR-0005). Unknown → "(no extension)".
 */
const KNOWN_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp3",
  ".m4a",
  ".m4b",
  ".mp4",
  ".aac",
  ".wav",
  ".wave",
  ".flac",
  ".ogg",
  ".oga",
  ".opus",
  ".webm",
  ".weba",
  ".mka",
  ".mkv",
  ".mov",
  ".avi",
  ".wma",
  ".amr",
  ".3gp",
  ".3g2",
  ".caf",
  ".aiff",
  ".aif",
  ".aifc",
  ".ts",
]);

/**
 * Only a member of `KNOWN_AUDIO_EXTENSIONS` (lowercased) comes out, never a
 * slice of the name. `dotIndex > 0` rejects a dotfile, whose only dot is at 0.
 */
export function fileExtensionOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0) return undefined; // no dot, or a dotfile's leading dot
  const candidate = name.slice(dotIndex).toLowerCase();
  return KNOWN_AUDIO_EXTENSIONS.has(candidate) ? candidate : undefined;
}

/** Production collector, wired into `App.tsx`'s decode seam. The caller passes the container it sniffed from a bounded head slice. */
export async function collectAudioDecodeDiagnostics(
  blob: Blob,
  failure: {
    code: string;
    cause: unknown;
    container: ContainerInfo;
    /** Supplied by the reader — see the note above `DiagnosticsEnvLike`. */
    audioContext?: string;
  },
): Promise<string> {
  const env = globalThis as unknown as DiagnosticsEnvLike;
  return formatDiagnosticsReport({
    code: failure.code,
    cause: failure.cause,
    fileName: (blob as Blob & { name?: string }).name,
    // Closed-allowlist extension only, never free text from the name (C-3).
    fileExtension: fileExtensionOf((blob as Blob & { name?: string }).name),
    fileSize: blob.size,
    fileType: blob.type,
    container: failure.container,
    codecSupport: probeCodecSupport(env),
    audioContext: failure.audioContext,
    userAgent: env.navigator?.userAgent,
  });
}
