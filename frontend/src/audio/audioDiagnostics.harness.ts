export function ascii(text: string): number[] {
  return [...text].map((c) => c.charCodeAt(0));
}

export function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** One ISO-BMFF box: 4-byte size (header included) + 4-char type + payload. */
export function box(type: string, payload: number[]): number[] {
  return [...u32(payload.length + 8), ...ascii(type), ...payload];
}

/** A box declaring 64-bit largesize — how a >4 GiB `mdat` is written, and a case the walk must not misread. */
export function box64(type: string, payload: number[]): number[] {
  const size = payload.length + 16;
  return [...u32(1), ...ascii(type), ...u32(0), ...u32(size), ...payload];
}

/**
 * An `esds` box for the given `objectTypeIndication` and AudioSpecificConfig
 * bytes, descriptor lengths included — the chain `parseEsds` walks:
 * ES_Descriptor(0x03) → DecoderConfigDescriptor(0x04) → DecSpecificInfo(0x05).
 */
export function esds(objectTypeIndication: number, audioSpecificConfig: number[]): number[] {
  const decSpecific = [0x05, audioSpecificConfig.length, ...audioSpecificConfig];
  const decoderConfig = [
    0x04,
    13 + decSpecific.length,
    objectTypeIndication,
    0x15, // streamType/upStream/reserved
    0x00,
    0x00,
    0x00, // bufferSizeDB
    ...u32(128000), // maxBitrate
    ...u32(128000), // avgBitrate
    ...decSpecific,
  ];
  const esDescriptor = [0x03, 3 + decoderConfig.length, 0x00, 0x01, 0x00, ...decoderConfig];
  return box("esds", [0x00, 0x00, 0x00, 0x00, ...esDescriptor]);
}

/** AAC AudioSpecificConfig: 5-bit audioObjectType, then sampling-frequency index / channel config (irrelevant here). */
export function audioSpecificConfig(audioObjectType: number): number[] {
  if (audioObjectType < 31) return [(audioObjectType << 3) | 0x01, 0x10];
  const escaped = audioObjectType - 32;
  return [(31 << 3) | (escaped >>> 3), ((escaped & 0x07) << 5) | 0x02, 0x10];
}

/**
 * A minimal AudioSampleEntry of the given format, with optional child boxes
 * (an `esds` for `mp4a`). The 28 fixed bytes are laid out for real, because
 * `channelcount` (payload+16) and `samplerate` (payload+24, 16.16 fixed) are
 * now read: reserved(6) dref(2) reserved(8) channelcount(2) samplesize(2)
 * pre_defined(2) reserved(2) samplerate(4).
 */
export function sampleEntry(
  format: string,
  children: number[] = [],
  audio: { channels?: number; sampleRate?: number } = {},
): number[] {
  const channels = audio.channels ?? 0;
  const sampleRate = audio.sampleRate ?? 0;
  const fixedFields = [
    0,
    0,
    0,
    0,
    0,
    0, // reserved
    0,
    1, // data_reference_index
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0, // reserved
    (channels >>> 8) & 0xff,
    channels & 0xff,
    0,
    16, // samplesize
    0,
    0, // pre_defined
    0,
    0, // reserved
    (sampleRate >>> 8) & 0xff,
    sampleRate & 0xff,
    0,
    0, // samplerate as 16.16
  ];
  return box(format, [...fixedFields, ...children]);
}

/**
 * A VisualSampleEntry — needed because its `width`/`height` land at exactly
 * the offsets an AudioSampleEntry keeps `channelcount`/`samplerate` in
 * (payload+24/+26 vs. +16/+24). The sniffer must not mistake 1920×1080 for a
 * 1920-channel track, and only a real video entry proves that.
 */
export function visualSampleEntry(format: string, width: number, height: number): number[] {
  return box(format, [
    0,
    0,
    0,
    0,
    0,
    0, // reserved
    0,
    1, // data_reference_index
    0,
    0,
    0,
    0, // pre_defined + reserved
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0, // pre_defined[3]
    (width >>> 8) & 0xff,
    width & 0xff,
    (height >>> 8) & 0xff,
    height & 0xff,
  ]);
}

function stsd(entries: number[][]): number[] {
  return box("stsd", [0x00, 0x00, 0x00, 0x00, ...u32(entries.length), ...entries.flat()]);
}

/** `moov` → `trak` → `mdia` → `minf` → `stbl` → `stsd`, i.e. the real nesting the walk has to descend. */
export function trak(entries: number[][]): number[] {
  return box("trak", box("mdia", box("minf", box("stbl", stsd(entries)))));
}

/** `mvhd`, the box that carries the media duration — version 0 (32-bit times) or version 1 (64-bit). */
export function mvhd(timescale: number, duration: number, version: 0 | 1 = 0): number[] {
  if (version === 0) {
    return box("mvhd", [
      0x00,
      0x00,
      0x00,
      0x00,
      ...u32(0),
      ...u32(0),
      ...u32(timescale),
      ...u32(duration),
    ]);
  }
  const high = Math.floor(duration / 2 ** 32);
  return box("mvhd", [
    0x01,
    0x00,
    0x00,
    0x00,
    ...u32(0),
    ...u32(0), // creation_time (64-bit)
    ...u32(0),
    ...u32(0), // modification_time (64-bit)
    ...u32(timescale),
    ...u32(high),
    ...u32(duration - high * 2 ** 32),
  ]);
}

export function buildMp4(
  brand: string,
  traks: number[][],
  options: { moovLast?: boolean; mdat?: number[]; moovExtras?: number[] } = {},
): Uint8Array {
  const ftyp = box("ftyp", [...ascii(brand), ...u32(512), ...ascii("isomiso2")]);
  const mdat = options.mdat ?? box("mdat", new Array(64).fill(0x11));
  const moov = box("moov", [...(options.moovExtras ?? []), ...traks.flat()]);
  return new Uint8Array(
    options.moovLast ? [...ftyp, ...mdat, ...moov] : [...ftyp, ...moov, ...mdat],
  );
}
