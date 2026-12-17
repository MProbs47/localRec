/**
 * Copy-paste diagnostic report for a failed decode (ADR-0005). Best-effort and
 * must never throw: it runs in an error path. Every fact arrives as a
 * parameter (no `MediaSource` in Node); globals are read only in
 * `collectAudioDecodeDiagnostics()`.
 */

/** What `sniffContainer` found; every field except `container`/`notes` is absent when not carried or the parse gave up. */
export interface ContainerInfo {
  container: string;
  brand?: string;
  /** Sample-entry fourccs of every `stsd`, in file order — the codec truth that extension and MIME type cannot tell. */
  sampleFormats?: string[];
  objectTypeIndication?: number;
  /** MPEG-4 audio object type from `esds`; Chromium decodes 2/5/29 and not 42 (xHE-AAC). */
  audioObjectType?: number;
  /** Seconds from `mvhd`. Load-bearing: decode memory scales with duration, not file size (ADR-0005). */
  durationSeconds?: number;
  audioChannels?: number;
  /** Informational: the decoded buffer comes back at the decoding context's rate, not this one. */
  audioSampleRate?: number;
  /** Parse oddities, reported rather than swallowed: a truncated or misdeclared box is itself a finding. */
  notes: string[];
}

function fourcc(view: DataView, offset: number): string {
  let out = "";
  for (let i = 0; i < 4; i++) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

/** The only boxes the walk descends into; everything else (notably `mdat`) is skipped by declared size. */
const MP4_CONTAINER_BOXES = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "edts",
  "mvex",
  "moof",
  "traf",
]);

/** Skips an MPEG-4 descriptor's size field (≤4 bytes); only fixed offsets from the payload are read after it. */
function afterDescriptorLength(view: DataView, offset: number, end: number): number {
  let next = offset;
  for (let i = 0; i < 4 && next < end; i++) {
    const byte = view.getUint8(next);
    next++;
    if ((byte & 0x80) === 0) break;
  }
  return next;
}

/** `esds` → `objectTypeIndication` and AAC object type: tells "`mp4a`, looks fine" from xHE-AAC, which Chromium rejects. */
function parseEsds(view: DataView, start: number, end: number, info: ContainerInfo): void {
  let offset = start + 4; // FullBox version + flags
  if (offset >= end || view.getUint8(offset) !== 0x03) return; // ES_DescrTag
  offset = afterDescriptorLength(view, offset + 1, end);
  if (offset + 3 > end) return;
  const esFlags = view.getUint8(offset + 2);
  offset += 3; // ES_ID (2) + flags/streamPriority (1)
  if (esFlags & 0x80) offset += 2; // dependsOn_ES_ID
  if (esFlags & 0x40) offset += 1 + view.getUint8(offset); // URL_Flag: length-prefixed URL
  if (esFlags & 0x20) offset += 2; // OCR_ES_Id

  if (offset >= end || view.getUint8(offset) !== 0x04) return; // DecoderConfigDescrTag
  offset = afterDescriptorLength(view, offset + 1, end);
  if (offset >= end) return;
  info.objectTypeIndication = view.getUint8(offset);
  offset += 13; // OTI (1) + streamType/bufferSizeDB (4) + maxBitrate (4) + avgBitrate (4)

  if (offset >= end || view.getUint8(offset) !== 0x05) return; // DecSpecificInfoTag
  offset = afterDescriptorLength(view, offset + 1, end);
  if (offset >= end) return;
  const first = view.getUint8(offset);
  let audioObjectType = first >>> 3; // 5 bits
  if (audioObjectType === 31 && offset + 1 < end) {
    // Escape value: 32 + the next 6 bits (AOT 42 = xHE-AAC/USAC arrives this way).
    audioObjectType = 32 + (((first & 0x07) << 3) | (view.getUint8(offset + 1) >>> 5));
  }
  info.audioObjectType = audioObjectType;
}

/** The fixed AudioSampleEntry fields before `esds` vary by version, so the fourcc is searched for, not computed. */
function findEsds(view: DataView, start: number, end: number, info: ContainerInfo): void {
  for (let offset = start; offset + 4 <= end; offset++) {
    if (fourcc(view, offset) === "esds") {
      parseEsds(view, offset + 4, end, info);
      return;
    }
  }
}

/** `mvhd` version 1 widens both times AND the duration to 64 bits; a wrong offset gives a garbage duration, worse than none. */
function parseMvhd(view: DataView, start: number, end: number, info: ContainerInfo): void {
  if (start + 4 > end) return;
  const version = view.getUint8(start);
  const timescaleOffset = version === 1 ? start + 20 : start + 12;
  const durationOffset = version === 1 ? start + 24 : start + 16;
  if ((version === 1 ? durationOffset + 8 : durationOffset + 4) > end) return;

  const timescale = view.getUint32(timescaleOffset);
  const duration =
    version === 1
      ? view.getUint32(durationOffset) * 2 ** 32 + view.getUint32(durationOffset + 4)
      : view.getUint32(durationOffset);

  // All-ones is the "duration unknown" sentinel of a fragmented mp4: absent is honest, ~49 days is not.
  const unknown = version === 1 ? duration >= 2 ** 64 - 1 : duration === 0xffffffff;
  if (timescale > 0 && duration > 0 && !unknown) info.durationSeconds = duration / timescale;
}

/** A plausibility window, not a fourcc allow-list, tells audio from a VisualSampleEntry (video reads 0 channels), so unlisted audio codecs still work. Layout: reserved(6) dref(2) reserved(8) channelcount(2) samplesize(2) pre_defined(2) reserved(2) samplerate(4, 16.16). */
function parseAudioSampleEntry(
  view: DataView,
  payloadStart: number,
  end: number,
  info: ContainerInfo,
): void {
  if (payloadStart + 28 > end) return;
  const channels = view.getUint16(payloadStart + 16);
  const sampleRate = view.getUint16(payloadStart + 24); // integer part of the 16.16 fixed-point value
  if (channels < 1 || channels > 32) return;
  if (sampleRate < 3000 || sampleRate > 384000) return;
  // First plausible track wins: `decodeAudioData` only ever decodes the first.
  if (info.audioChannels === undefined) {
    info.audioChannels = channels;
    info.audioSampleRate = sampleRate;
  }
}

function parseStsd(view: DataView, start: number, end: number, info: ContainerInfo): void {
  if (start + 8 > end) return;
  const entryCount = view.getUint32(start + 4);
  let offset = start + 8;
  for (let i = 0; i < entryCount && offset + 8 <= end; i++) {
    const entrySize = view.getUint32(offset);
    const format = fourcc(view, offset + 4);
    info.sampleFormats!.push(format);
    if (entrySize < 8) {
      info.notes.push(`stsd entry ${i} declares ${entrySize} bytes (invalid)`);
      return;
    }
    const entryEnd = Math.min(offset + entrySize, end);
    parseAudioSampleEntry(view, offset + 8, entryEnd, info);
    if (format === "mp4a") findEsds(view, offset + 8, entryEnd, info);
    offset += entrySize;
  }
}

function walkMp4Boxes(ctx: Mp4Walk, start: number, end: number, depth: number): void {
  let offset = start;
  while (offset + 8 <= end) {
    const box = readBoxHeader(ctx, offset, end);
    if (!box) return;
    const payloadStart = offset + box.headerSize;
    const boxEnd = offset + box.size;
    if (box.type === "stsd") parseStsd(ctx.view, payloadStart, boxEnd, ctx.info);
    else if (box.type === "mvhd") parseMvhd(ctx.view, payloadStart, boxEnd, ctx.info);
    else if (MP4_CONTAINER_BOXES.has(box.type) && depth < 8) {
      walkMp4Boxes(ctx, payloadStart, boxEnd, depth + 1);
    }
    offset = boxEnd;
  }
}

/** `sliced`: `end` is a bounded head slice, so a box running past it is not corruption — calling it so would be a false claim in a public report. */
type Mp4Walk = { view: DataView; info: ContainerInfo; sliced: boolean };
type Mp4Box = { type: string; size: number; headerSize: number };

function readBoxHeader(ctx: Mp4Walk, offset: number, end: number): Mp4Box | undefined {
  const { view, info } = ctx;
  let size = view.getUint32(offset);
  const type = fourcc(view, offset + 4);
  let headerSize = 8;
  if (size === 1) {
    // 64-bit largesize (a >4 GiB `mdat`): handled, or the walk would misread every following box.
    if (offset + 16 > end) {
      info.notes.push(`64-bit header of box '${type}' is truncated`);
      return undefined;
    }
    size = view.getUint32(offset + 8) * 2 ** 32 + view.getUint32(offset + 12);
    headerSize = 16;
  } else if (size === 0) size = end - offset; // "extends to end of file"
  if (size < headerSize) {
    // Invalid whether or not `end` is sliced: never explained by "we only read the head".
    info.notes.push(`box '${type}' declares an invalid size (${size} bytes)`);
    return undefined;
  }
  if (offset + size > end) {
    // Sliced: a head slice ending mid-box is not corruption; otherwise it is what an aborted writer leaves.
    info.notes.push(
      ctx.sliced
        ? `box '${type}' (declared ${size} bytes) extends past the sniffed head slice — not read, not necessarily truncated`
        : `box '${type}' claims ${size} bytes, ${end - offset} left (truncated or misdeclared)`,
    );
    return undefined;
  }
  return { type, size, headerSize };
}

/**
 * Magic-byte container sniff, plus the mp4 box walk for per-track codec
 * fourccs. Total: never throws, every giving-up point becomes a note.
 * `sliced` must be true for a head slice (ADR-0005).
 */
export function sniffContainer(bytes: Uint8Array, sliced = false): ContainerInfo {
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
      info.sampleFormats = [];
      walkMp4Boxes({ view, info, sliced }, 0, bytes.byteLength, 0);
      if (info.sampleFormats.length === 0) {
        info.notes.push("no stsd sample entry found — moov missing or unreadable");
      }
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

function formatBytes(size: number): string {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GB`;
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${size} bytes`;
}

/** `h:mm:ss`, as a player shows it. */
function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

const AUDIO_OBJECT_TYPE_NAMES: Record<number, string> = {
  2: "AAC-LC",
  5: "HE-AAC",
  29: "HE-AACv2",
  42: "xHE-AAC/USAC (not decodable by Chromium)",
};

export interface DiagnosticsInput {
  code: string;
  cause: unknown;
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

/** The audio block, reused as the `AUDIO_*` appendix of `diagnostics/report.ts`. Pure. */
export function formatAudioFacts(input: DiagnosticsInput): string[] {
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
    `container: ${containerParts(container).join(" | ")}`,
    `duration: ${container.durationSeconds !== undefined ? formatDuration(container.durationSeconds) : "unknown"}`,
    ...container.notes.map((note) => `note: ${note}`),
  ];
}

function containerParts(container: ContainerInfo): string[] {
  const parts = [container.container];
  if (container.brand) parts.push(`brand ${container.brand.trim()}`);
  if (container.sampleFormats?.length) parts.push(`tracks ${container.sampleFormats.join(",")}`);
  if (container.audioChannels !== undefined) {
    parts.push(`${container.audioChannels} ch @ ${container.audioSampleRate} Hz`);
  }
  if (container.objectTypeIndication !== undefined) {
    parts.push(`oti 0x${container.objectTypeIndication.toString(16)}`);
  }
  if (container.audioObjectType !== undefined) {
    const name = AUDIO_OBJECT_TYPE_NAMES[container.audioObjectType];
    parts.push(`aot ${container.audioObjectType}${name ? ` (${name})` : ""}`);
  }
  return parts;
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
    `cause: ${describeThrown(input.cause)}`,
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

/**
 * Production collector, wired into `App.tsx`'s decode seam. Prefers the
 * container the caller already sniffed (a bounded head slice): re-reading the
 * whole file is what may have just failed.
 */
export async function collectAudioDecodeDiagnostics(
  blob: Blob,
  failure: {
    code: string;
    cause: unknown;
    container?: ContainerInfo;
    /** Supplied by the reader — see the note above `DiagnosticsEnvLike`. */
    audioContext?: string;
  },
): Promise<string> {
  const env = globalThis as unknown as DiagnosticsEnvLike;
  let container = failure.container;
  if (!container) {
    try {
      container = sniffContainer(new Uint8Array(await blob.arrayBuffer()));
    } catch (error) {
      container = {
        container: "unreadable",
        notes: [`re-reading the file failed: ${describeThrown(error)}`],
      };
    }
  }
  // Closed-allowlist extension only, never free text from the name (C-3).
  const fileExtension = fileExtensionOf((blob as Blob & { name?: string }).name);

  return formatDiagnosticsReport({
    code: failure.code,
    cause: failure.cause,
    fileExtension,
    fileSize: blob.size,
    fileType: blob.type,
    container,
    codecSupport: probeCodecSupport(env),
    audioContext: failure.audioContext,
    userAgent: env.navigator?.userAgent,
  });
}
