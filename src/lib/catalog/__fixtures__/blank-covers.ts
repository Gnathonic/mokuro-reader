/**
 * Covers as browsers encoded them, 246×350, from a canvas whose pixels all read back
 * as zero (#422), and the near misses that must not be taken for one. Rebuilt from
 * their chunks: every lossy one holds the same 202-byte picture, whatever its alpha.
 */

const PICTURE =
  'EBYAnQEq9gBeAT5RKJJHI6KhoSAoAHAKCWlu4XdhG0AJ7APfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32rAA/v/xP4AAAAAAAAAAAAAAAA==';

function fromBase64(text: string): number[] {
  return Array.from(atob(text), (char) => char.charCodeAt(0));
}

function fromHex(text: string): number[] {
  return text.match(/../g)!.map((byte) => parseInt(byte, 16));
}

function u32(value: number): number[] {
  return [value & 255, (value >> 8) & 255, (value >> 16) & 255, value >>> 24];
}

function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0));
}

function webp(...chunks: [tag: string, data: number[]][]): Uint8Array<ArrayBuffer> {
  const body = chunks.flatMap(([tag, data]) => [
    ...ascii(tag),
    ...u32(data.length),
    ...data,
    ...(data.length % 2 ? [0] : [])
  ]);
  return Uint8Array.from([...ascii('RIFF'), ...u32(body.length + 4), ...ascii('WEBP'), ...body]);
}

const lossy = (alpha: string, extra: [string, number[]][] = []) =>
  webp(
    ['VP8X', fromHex('10000000f500005d0100')],
    ...extra,
    ['ALPH', fromHex(alpha)],
    ['VP8 ', fromBase64(PICTURE)]
  );

/** The cover the fault stored: Firefox, quality 0.85, 268 bytes. */
export const blankCoverBytes = () => lossy('0107101111109024fdff4f46f43fe33fff1713');

export const BLANK_COVERS: Record<string, () => Uint8Array<ArrayBuffer>> = {
  'Firefox, lossy': blankCoverBytes,
  // `convertToWebP` encodes at quality 1, which is lossless.
  'Firefox, lossless': () =>
    webp(['VP8L', fromHex('2ff540571007101111109024fdff4f46f43fe33fff1713')]),
  // Chromium adds a 456-byte colour profile.
  'Chromium, lossy': () =>
    lossy('01071011112c01498aac88080da048ffff5344ff1328107fff5144248022ffff938848fdf75f4c', [
      ['ICCP', new Array(456).fill(0)]
    ]),
  'Chromium, lossless': () => webp(['VP8L', fromHex('2ff5405710071011118888fe07')])
};

export const NOT_BLANK: Record<string, () => Uint8Array<ArrayBuffer>> = {
  'alpha 1 of 255 everywhere, lossy': () => lossy('0107901111109024fdff4f46f43fe33fff1713'),
  'alpha 1 of 255 everywhere, lossless': () =>
    webp(['VP8L', fromHex('2ff540571007101119109024fdff4f46f43fe33fff1713')]),
  'half transparent everywhere': () => lossy('010750c08808084892feff2723fa9ff19fff8b09'),
  'an opaque black page, lossy': () => webp(['VP8 ', fromBase64(PICTURE)]),
  'an opaque black page, lossless': () =>
    webp(['VP8L', fromHex('2ff5405700071011fd0f084892feff2723fa9ff19fff8b09')]),
  // The blank stream, in a picture that declares it has no alpha: black, but opaque.
  'zeros without an alpha channel': () =>
    webp(['VP8L', fromHex('2ff540570007101111109024fdff4f46f43fe33fff1713')])
};
