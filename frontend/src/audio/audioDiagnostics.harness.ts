export function ascii(text: string): number[] {
  return [...text].map((c) => c.charCodeAt(0));
}

export function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}
