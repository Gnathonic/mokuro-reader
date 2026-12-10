import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readImageSize } from '../../src/lib/import/image-size';
import { expect, FIXTURE_ROOT, test } from './support/app';

/**
 * The header-only image size reader against the browser itself.
 *
 * An image-only import takes each page's dimensions from the first bytes of the
 * file (`src/lib/import/image-size.ts`) instead of decoding it. Its contract is
 * "what the browser reports after decoding" — so here real encoder output, in
 * every format and EXIF orientation, is decoded by each engine and compared.
 * A size the reader is unsure of is `null` (the import then decodes that page):
 * allowed. A size that DIFFERS from the browser's is the failure.
 */

const hasMagick = spawnSync('magick', ['-version']).status === 0;
const DIR = join(FIXTURE_ROOT, 'image-size');

/** A JPEG with an EXIF orientation tag put in after its first segment (JFIF's APP0). */
function withExifOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08, // MM, 42, IFD0 at 8
    0x00,
    0x01, // one entry
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation,
    0x00,
    0x00, // Orientation SHORT
    0x00,
    0x00,
    0x00,
    0x00 // no next IFD
  ]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.concat([
    Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]),
    body
  ]);
  // After SOI and, when the first segment is APP0, after that.
  let at = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at = 4 + jpeg.readUInt16BE(4);
  return Buffer.concat([jpeg.subarray(0, at), app1, jpeg.subarray(at)]);
}

interface Sample {
  name: string;
  bytes: Buffer;
}

function samples(): Sample[] {
  mkdirSync(DIR, { recursive: true });
  const out: Sample[] = [];
  const make = (name: string, args: string[]): Buffer | null => {
    const path = join(DIR, name);
    if (!existsSync(path)) {
      // Written beside, then renamed: another engine's worker may be making the same file.
      const partial = join(DIR, `${process.pid}-${name}`);
      const run = spawnSync('magick', [...args, partial]);
      if (run.status !== 0 || !existsSync(partial)) return null;
      renameSync(partial, path);
    }
    return readFileSync(path);
  };
  // A gradient with noise: every encoder has real work to do, and nothing is square.
  const source = (w: number, h: number) => [
    '-size',
    `${w}x${h}`,
    'gradient:red-blue',
    '+noise',
    'Gaussian'
  ];
  for (const [w, h] of [
    [37, 53],
    [1200, 1700],
    [1, 1]
  ]) {
    const variants: [string, string[]][] = [
      ['png', []],
      ['gray.png', ['-colorspace', 'Gray']],
      ['jpg', []],
      ['progressive.jpg', ['-interlace', 'JPEG']],
      ['gray.jpg', ['-colorspace', 'Gray']],
      ['webp', []],
      ['lossless.webp', ['-define', 'webp:lossless=true']],
      ['alpha.webp', ['-alpha', 'set', '-channel', 'A', '-evaluate', 'set', '50%']],
      ['gif', []],
      ['bmp', []],
      ['avif', []],
      ['jxl', []],
      ['tiff', []]
    ];
    for (const [suffix, extra] of variants) {
      const bytes = make(`${w}x${h}.${suffix}`, [...source(w, h), ...extra]);
      if (bytes) out.push({ name: `${w}x${h}.${suffix}`, bytes });
    }
  }
  const jpeg = make('40x90.jpg', source(40, 90));
  if (jpeg) {
    for (let orientation = 1; orientation <= 8; orientation++) {
      const name = `40x90.orient${orientation}.jpg`;
      const bytes = withExifOrientation(jpeg, orientation);
      writeFileSync(join(DIR, name), bytes);
      out.push({ name, bytes });
    }
  }
  // Orientation as each container's own encoder writes it.
  for (const format of ['avif', 'jxl', 'webp', 'tiff']) {
    const bytes = make(`40x90.orient6.${format}`, [...source(40, 90), '-orient', 'RightTop']);
    if (bytes) out.push({ name: `40x90.orient6.${format}`, bytes });
  }
  return out;
}

test('page sizes read from the header are the sizes the browser decodes to', async ({ app }) => {
  test.skip(!hasMagick, 'needs ImageMagick (`magick`) to make real images');
  const all = samples();
  expect(all.length, 'ImageMagick produced samples').toBeGreaterThan(30);

  const decoded = await app.page.evaluate(
    async (files) => {
      const out: Record<string, string> = {};
      for (const { name, base64 } of files) {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        try {
          const bitmap = await createImageBitmap(new Blob([bytes]));
          out[name] = `${bitmap.width}x${bitmap.height}`;
          bitmap.close();
        } catch {
          out[name] = 'undecodable';
        }
      }
      return out;
    },
    all.map(({ name, bytes }) => ({ name, base64: bytes.toString('base64') }))
  );

  const wrong: string[] = [];
  const report: string[] = [];
  for (const { name, bytes } of all) {
    const size = await readImageSize(new Blob([new Uint8Array(bytes)]));
    const header = size ? `${size.width}x${size.height}` : 'unsure';
    report.push(`${name}: header ${header}, ${app.engine} ${decoded[name]}`);
    // Unsure → the import decodes. Undecodable → no page to be wrong about.
    if (size && decoded[name] !== 'undecodable' && header !== decoded[name]) {
      wrong.push(`${name}: header says ${header}, ${app.engine} decodes ${decoded[name]}`);
    }
  }
  console.log(`[image-size ${app.engine}]\n  ${report.join('\n  ')}`);
  expect(wrong).toEqual([]);
});
