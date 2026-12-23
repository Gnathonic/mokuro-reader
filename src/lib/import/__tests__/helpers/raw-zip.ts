/**
 * ZIP files written byte by byte, so their headers can say anything. Web
 * platform APIs only: the unit tests and `e2e/import/limits.spec.ts` share it.
 */
const encoder = new TextEncoder();
const MiB = 2 ** 20;

export interface RawEntry {
  name: string;
  /** The bytes in the archive, packed by the caller when `method` says so. */
  data?: Uint8Array<ArrayBuffer>;
  method?: number;
  /** What the headers claim; the truth when left out. */
  declared?: number;
  encrypted?: boolean;
  /** Point at the data of this earlier entry instead of having any. */
  sameAs?: number;
}

/** A ZIP of `entries`, zip64 throughout, headers exactly as told. */
export function zipBytes(entries: RawEntry[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const directory: Uint8Array<ArrayBuffer>[] = [];
  const offsets: number[] = [];
  let at = 0;
  for (const entry of entries) {
    const target = entry.sameAs === undefined ? entry : entries[entry.sameAs];
    const data = target.data ?? new Uint8Array(0);
    const method = target.method ?? 0;
    const declared = entry.declared ?? target.declared ?? data.byteLength;
    const flags = 0x800 | (entry.encrypted ? 1 : 0);
    const path = encoder.encode(entry.name);
    const offset = entry.sameAs === undefined ? at : offsets[entry.sameAs];
    offsets.push(offset);
    if (entry.sameAs === undefined) {
      const local = new Uint8Array(30 + path.length);
      const view = new DataView(local.buffer);
      view.setUint32(0, 0x04034b50, true);
      view.setUint16(6, flags, true);
      view.setUint16(8, method, true);
      view.setUint32(18, data.byteLength, true);
      view.setUint32(22, Math.min(declared, 0xffffffff), true);
      view.setUint16(26, path.length, true);
      local.set(path, 30);
      parts.push(local, data);
      at += local.byteLength + data.byteLength;
    }
    const central = new Uint8Array(46 + path.length + 28);
    const view = new DataView(central.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(8, flags, true);
    view.setUint16(10, method, true);
    view.setUint32(20, 0xffffffff, true);
    view.setUint32(24, 0xffffffff, true);
    view.setUint16(28, path.length, true);
    view.setUint16(30, 28, true);
    view.setUint32(42, 0xffffffff, true);
    central.set(path, 46);
    const extra = 46 + path.length;
    view.setUint16(extra, 1, true);
    view.setUint16(extra + 2, 24, true);
    view.setBigUint64(extra + 4, BigInt(declared), true);
    view.setBigUint64(extra + 12, BigInt(data.byteLength), true);
    view.setBigUint64(extra + 20, BigInt(offset), true);
    directory.push(central);
  }
  const length = directory.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new Uint8Array(56 + 20 + 22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06064b50, true);
  view.setBigUint64(4, 44n, true);
  view.setBigUint64(24, BigInt(entries.length), true);
  view.setBigUint64(32, BigInt(entries.length), true);
  view.setBigUint64(40, BigInt(length), true);
  view.setBigUint64(48, BigInt(at), true);
  view.setUint32(56, 0x07064b50, true);
  view.setBigUint64(64, BigInt(at + length), true);
  view.setUint32(72, 1, true);
  view.setUint32(76, 0x06054b50, true);
  view.setUint16(84, 0xffff, true);
  view.setUint16(86, 0xffff, true);
  view.setUint32(88, 0xffffffff, true);
  view.setUint32(92, 0xffffffff, true);
  const all = new Uint8Array(at + length + end.byteLength);
  let to = 0;
  for (const part of [...parts, ...directory, end]) {
    all.set(part, to);
    to += part.byteLength;
  }
  return all;
}

/** `bytes` zeros as raw deflate, built from one 16 MiB run repeated. */
export function deflatedZeros(
  bytes: number,
  /** One run of 16 MiB of zeros as raw deflate, ended with a full flush. */
  run: Uint8Array
): Uint8Array<ArrayBuffer> {
  const times = bytes / (16 * MiB);
  const out = new Uint8Array(run.byteLength * times + 2);
  for (let i = 0; i < times; i++) out.set(run, i * run.byteLength);
  out.set([0x03, 0x00], out.byteLength - 2); // the final, empty block
  return out;
}
