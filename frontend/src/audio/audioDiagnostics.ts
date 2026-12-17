/**
 * The copy-paste diagnostic report a failed decode attaches to its
 * `AudioDecodeError`. Everything here is best-effort and must never throw —
 * it runs inside an error path, where a diagnostics bug masking the real
 * failure would be worse than no diagnostics.
 *
 * The container is sniffed from the bytes rather than trusted from
 * `File.type`: a remuxed track keeps its original codec, so an `.m4a` whose
 * `stsd` says `ac-3` still reports `audio/mp4`. `moov` may sit at the END of
 * the file (ffmpeg's default without `+faststart`), so the walk is a
 * whole-`ArrayBuffer` walk rather than a header peek. `MediaSource
 * .isTypeSupported` is the codec probe, not WebCodecs: `AudioDecoder
 * .isConfigSupported()` needs a full config a failed decode never produced.
 *
 * Reached through injected structural envs — `MediaSource` doesn't exist in
 * Node/Vitest — so the report builder takes every fact as a parameter and
 * the real `globalThis` lookup happens only in
 * `collectAudioDecodeDiagnostics()` at the bottom.
 */

/** What `sniffContainer` could work out from the bytes. Every field except `container`/`notes` is absent when the format doesn't carry it (or the parse gave up). */
export interface ContainerInfo {
  /** Best guess from the magic bytes: `'mp4'`, `'wav'`, `'ogg'`, `'matroska'`, `'flac'`, `'mp3'`, `'adts-aac'`, or `'unknown'`. */
  container: string;
  /** The mp4 `ftyp` brand (e.g. `isom`, `M4A `) — mp4 family only. */
  brand?: string;
  /** Every sample-entry fourcc found in the file's `stsd` boxes, in file order (e.g. `['avc1', 'mp4a']`) — mp4 family only. This is the codec truth the extension and MIME type can't tell us. */
  sampleFormats?: string[];
  /** `objectTypeIndication` from an `mp4a` entry's `esds` (0x40 = MPEG-4 audio, 0xA5 = AC-3, 0xA6 = E-AC-3). */
  objectTypeIndication?: number;
  /** MPEG-4 audio object type from the same `esds` — 2 = AAC-LC, 5 = HE-AAC, 29 = HE-AACv2, 42 = xHE-AAC/USAC. Chromium decodes 2/5/29 and not 42. */
  audioObjectType?: number;
  /**
   * Media duration in seconds from `mvhd` (`duration / timescale`) — mp4 family
   * only. **The single most load-bearing number in this report.** A whole-file
   * `decodeAudioData` costs memory proportional to the DURATION, and a
   * recording's file size says nothing about it: a screen-share-heavy meeting
   * varies tenfold in bitrate, so 95 MB is fifteen minutes or three hours. A
   * report without this number cannot tell "codec unsupported" from "far too
   * long to fit in memory", which is exactly the confusion that cost one
   * support case several rounds.
   */
  durationSeconds?: number;
  /** Channel count from the audio sample entry — a multiplier on the decode cost, since `decodeAudioData` keeps the source channels. */
  audioChannels?: number;
  /** Sample rate from the audio sample entry. Informational: the decoded buffer comes back at the decoding context's rate, not this one. */
  audioSampleRate?: number;
  /** Anything that went wrong or looked odd while parsing — a truncated/misdeclared box is itself a finding, so it is reported rather than swallowed. */
  notes: string[];
}

function fourcc(view: DataView, offset: number): string {
  let out = "";
  for (let i = 0; i < 4; i++) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

/** mp4 boxes whose payload is more boxes — the only ones the walk descends into. Anything else (notably `mdat`) is skipped by its declared size. */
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

/**
 * Skips an MPEG-4 descriptor's variable-length size field (7 payload bits per
 * byte, high bit = "another byte follows", at most 4 bytes) and returns the
 * offset of the descriptor's payload. The declared length itself is never
 * needed here — every field this module reads is at a fixed offset from the
 * payload start, and the enclosing box already bounds the walk.
 */
function afterDescriptorLength(view: DataView, offset: number, end: number): number {
  let next = offset;
  for (let i = 0; i < 4 && next < end; i++) {
    const byte = view.getUint8(next);
    next++;
    if ((byte & 0x80) === 0) break;
  }
  return next;
}

/**
 * Pulls `objectTypeIndication` and the AAC audio object type out of an
 * `esds` box's ES_Descriptor → DecoderConfigDescriptor → DecoderSpecificInfo
 * chain. This is the difference between "the track says `mp4a`, looks fine,
 * why did it fail" and "it is xHE-AAC, which Chromium does not decode".
 */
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

/** Scans an `mp4a` sample entry's child boxes for `esds`. The fixed AudioSampleEntry fields before them vary by version, so the fourcc is searched for rather than computed. */
function findEsds(view: DataView, start: number, end: number, info: ContainerInfo): void {
  for (let offset = start; offset + 4 <= end; offset++) {
    if (fourcc(view, offset) === "esds") {
      parseEsds(view, offset + 4, end, info);
      return;
    }
  }
}

/**
 * `mvhd`: version/flags (4), then creation/modification times, `timescale` and
 * `duration`. Version 1 widens both times AND the duration to 64 bits, shifting
 * every following field — get that wrong and the duration is garbage rather
 * than absent, which is worse than not reading it at all.
 */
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

  // All-ones is the "duration unknown" sentinel a fragmented or
  // still-being-written mp4 leaves here. Taken literally it reads as ~49 days
  // and would trip any length guard downstream — an absent duration is honest,
  // a fabricated one is not.
  const unknown = version === 1 ? duration >= 2 ** 64 - 1 : duration === 0xffffffff;
  if (timescale > 0 && duration > 0 && !unknown) info.durationSeconds = duration / timescale;
}

/**
 * Channel count and sample rate out of an AudioSampleEntry's fixed fields:
 * reserved(6) dref(2) reserved(8) **channelcount(2)** samplesize(2)
 * pre_defined(2) reserved(2) **samplerate(4, 16.16 fixed)**.
 *
 * A VisualSampleEntry keeps `width`/`height` in overlapping territory, so a
 * plausibility window does the discriminating rather than a fourcc allow-list:
 * a video entry reads back 0 channels (its `pre_defined` zeros land on the
 * channelcount field) and is rejected, while 1920 would never pass anyway. That
 * keeps this working for audio codecs nobody thought to list.
 */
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
  // First plausible audio track wins — a second one would not change the
  // decode cost estimate, since `decodeAudioData` only ever decodes the first.
  if (info.audioChannels === undefined) {
    info.audioChannels = channels;
    info.audioSampleRate = sampleRate;
  }
}

/** `stsd` payload: version/flags (4) + entry_count (4), then one length-prefixed sample entry per track format. */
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

/**
 * `sliced` says whether `end` is the real end of the file or just the end of
 * a bounded head slice the caller sniffed. A box whose declared
 * size runs past `end` is genuinely ambiguous when sliced: it might be an
 * interrupted recording's misdeclared/truncated box, or it might just be the
 * `mdat` (routinely the largest box, and last) extending past a >1 MiB-style
 * sniff limit on an otherwise perfectly fine file — `sniffContainerHead` only
 * ever reads the first `DIAGNOSTIC_HEAD_BYTES`. Wording the note as file
 * corruption in that case is a false claim the copy-paste support report
 * should never make; `sliced` is what tells the two apart.
 */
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

/** What every level of the box walk shares: the bytes, the findings being collected, and whether `end` is a head slice. */
type Mp4Walk = { view: DataView; info: ContainerInfo; sliced: boolean };
type Mp4Box = { type: string; size: number; headerSize: number };

/** Reads one box header at `offset`; `undefined` (after noting why) when the walk cannot continue past this box. */
function readBoxHeader(ctx: Mp4Walk, offset: number, end: number): Mp4Box | undefined {
  const { view, info } = ctx;
  let size = view.getUint32(offset);
  const type = fourcc(view, offset + 4);
  let headerSize = 8;
  if (size === 1) {
    // 64-bit largesize — a >4 GiB `mdat` uses this, so it must be handled
    // or the walk would misread every following box.
    if (offset + 16 > end) {
      info.notes.push(`64-bit header of box '${type}' is truncated`);
      return undefined;
    }
    size = view.getUint32(offset + 8) * 2 ** 32 + view.getUint32(offset + 12);
    headerSize = 16;
  } else if (size === 0) size = end - offset; // "extends to end of file"
  if (size < headerSize) {
    // An invalid declared size, regardless of whether `end` is sliced —
    // this is never explained by "we only read the head".
    info.notes.push(`box '${type}' declares an invalid size (${size} bytes)`);
    return undefined;
  }
  if (offset + size > end) {
    // Sliced: the head slice ends mid-box, which is not corruption. Otherwise a
    // box claiming more bytes than the file holds is exactly what an aborted
    // mp4 writer leaves behind, and exactly what a browser demuxer rejects.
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
 * Identifies the container from its magic bytes and, for the mp4 family,
 * walks the box tree for the real per-track codec fourccs. Pure and
 * total — never throws, reports every giving-up point as a note instead.
 *
 * `sliced`: true when `bytes` is a bounded head slice, not the
 * whole file — the caller (`sniffContainerHead`) already knows this from
 * comparing the slice length against the real file size, and passing it
 * through is what keeps `walkMp4Boxes`'s "box extends past `end`" note from
 * reading as file corruption when it is really just "past the sniffed head".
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

// --- Codec support probe ---------------------------------------------------

/** The codec strings probed, shortest-label-first so the report line stays one line. Chosen to cover every codec that plausibly ends up in a meeting recording plus the two (`ac-3`/`ec-3`) Chromium does not decode. */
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

/** The narrow slice of `MediaSource` the probe needs — absent in Node, so injected (see file header). */
export interface CodecProbeEnvLike {
  MediaSource?: { isTypeSupported(type: string): boolean };
}

/** Which codecs this browser installation admits to supporting. `null` when there is no `MediaSource` to ask — itself worth reporting rather than guessing. */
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

// --- Report assembly ------------------------------------------------------

/** Turns anything a `catch` can hand over into one readable line. A `DOMException`'s `name` is the discriminating part (`EncodingError` vs. `NotSupportedError`), so it is kept. */
export function describeThrown(error: unknown): string {
  if (error instanceof Error) return error.name ? `${error.name}: ${error.message}` : error.message;
  if (error === undefined) return "(none)";
  return String(error);
}

function formatBytes(size: number): string {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GB`;
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${size} bytes`;
}

/** `h:mm:ss` — the shape a player shows, so the number in the report can be compared against what the user sees without arithmetic. */
function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** Human names for the `esds` object types worth calling out by name — the ones that explain a rejected decode. */
const AUDIO_OBJECT_TYPE_NAMES: Record<number, string> = {
  2: "AAC-LC",
  5: "HE-AAC",
  29: "HE-AACv2",
  42: "xHE-AAC/USAC (not decodable by Chromium)",
};

export interface DiagnosticsInput {
  /** The `AudioDecodeErrorCode` of the failure being explained. */
  code: string;
  /** Whatever the failing step threw. */
  cause: unknown;
  /**
   * Dot-prefixed extension (e.g. `.m4a`), never the file name. This report is
   * built to be pasted into a PUBLIC issue — a file name is user data, an
   * extension is not (carve-out C-3). `collectAudioDecodeDiagnostics` below
   * derives this from the blob and must never pass the name itself onward.
   */
  fileExtension?: string;
  fileSize?: number;
  /** `File.type` as the OS reported it — kept alongside the sniffed container precisely so a disagreement between them is visible. */
  fileType?: string;
  container?: ContainerInfo;
  codecSupport?: Record<string, boolean> | null;
  /** One line about the audio context: its rate/state, or why one could not be opened. */
  audioContext?: string;
  userAgent?: string;
}

/**
 * The audio-specific facts — file/container/duration/notes/audio-context/
 * codecs — split out from the title/code/cause/browser head so the
 * generalized report (`src/diagnostics/report.ts`) can reuse exactly this
 * block as its `AUDIO_*` appendix instead of duplicating
 * it. Pure, same discipline as `formatDiagnosticsReport` below.
 */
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
  const { audioChannels, audioSampleRate, objectTypeIndication: oti } = container;
  if (audioChannels !== undefined) parts.push(`${audioChannels} ch @ ${audioSampleRate} Hz`);
  if (oti !== undefined) parts.push(`oti 0x${oti.toString(16)}`);
  if (container.audioObjectType !== undefined) {
    const name = AUDIO_OBJECT_TYPE_NAMES[container.audioObjectType];
    parts.push(`aot ${container.audioObjectType}${name ? ` (${name})` : ""}`);
  }
  return parts;
}

function codecLines(codecSupport: DiagnosticsInput["codecSupport"]): string[] {
  if (!codecSupport) return codecSupport === null ? ["codecs: no MediaSource to probe"] : [];
  const flags = Object.entries(codecSupport).map(([label, ok]) => `${label}=${ok ? "yes" : "no"}`);
  return [`codecs: ${flags.join(" ")}`];
}

/**
 * Assembles the report the user copies. Deliberately plain lines rather than
 * JSON: it is pasted into an e-mail or a chat by someone who cannot open a
 * console, and it has to survive that trip readable. Pure — every fact is
 * passed in, so the whole format is unit-testable.
 */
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

// --- Real-globals access point (manual milestone, not unit-tested) ---------
//
// `MediaSource` and `navigator` are browser-only, so the `globalThis` lookups
// live in exactly this one place and everything above is reachable from Vitest
// through plain parameters.

interface DiagnosticsEnvLike extends CodecProbeEnvLike {
  navigator?: { userAgent?: string };
}

// The `audio context:` line is NOT built here: it has to describe the context
// that actually decodes, and only the reader (`fileRangeReader.ts`) knows
// that — it passes the finished line in as `failure.audioContext`. Do not
// reintroduce a lookup here: a report line describing a context nothing uses
// is worse than no line.

/**
 * Dot-prefixed, lowercase audio/av container extensions the importer
 * plausibly sees. Deliberately a CLOSED set, not a shape pattern: an earlier
 * version of `fileExtensionOf` accepted anything shaped like an extension
 * (short, alphanumeric) and that let a short surname (`notes.Meier` →
 * `.Meier`) through unchanged, because nothing about ITS shape distinguishes
 * it from a real extension. A closed allowlist can't make that mistake —
 * only a string already ON this list can ever come out, by construction. An
 * unknown real extension deliberately falls to "(no extension)" in the
 * report; size and duration still identify the file (C-3's own tradeoff).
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
 * Extracts a dot-prefixed extension from a file name — ONLY when it is
 * (case-insensitively) a member of `KNOWN_AUDIO_EXTENSIONS`. Everything else
 * is `undefined`, never a fallback slice of the name.
 *
 * `lastIndexOf('.')` alone was not enough: a dotfile (`.hidden`) has its
 * ONLY dot at index 0, so slicing from there returned the whole name — a
 * real bug in an earlier version of this function. `dotIndex > 0` rejects
 * that. The allowlist lookup (rather than a shape check) is what makes this
 * the only derivation that can never emit free text: the result is always
 * one of finitely many known strings, never anything the input happened to
 * contain. The candidate is lowercased before the lookup and returned
 * lowercased — case is diagnostically irrelevant, and normalizing also stops
 * an all-caps name sneaking through as "a different case".
 */
export function fileExtensionOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0) return undefined; // no dot, or a dotfile's leading dot
  const candidate = name.slice(dotIndex).toLowerCase();
  return KNOWN_AUDIO_EXTENSIONS.has(candidate) ? candidate : undefined;
}

/**
 * The production diagnostics collector wired into `App.tsx`'s decode seam.
 *
 * **Prefers the container the caller already sniffed.** `fileRangeReader.ts`
 * sniffs a BOUNDED HEAD SLICE before it fails, so passing that result in avoids
 * re-reading the whole file — which matters most in exactly the case that
 * motivated this report, where the whole-file allocation is what failed. When
 * no container is supplied the blob is re-read instead.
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
  // A closed-allowlist extension only, never free text from the name (C-3):
  // this report is built to be pasted into a PUBLIC issue. `fileExtensionOf`
  // can only ever return one of its finitely many known extensions or
  // `undefined` — never a slice of the name itself, so the report builder
  // never receives it.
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
