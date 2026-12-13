#!/usr/bin/env node
/**
 * Seeds a throwaway mokuro-bunko library directory with the two valid volumes
 * expected by `e2e/bunko-tokens.spec.ts` (`TokenSeries/TokenSeries 01.cbz` and
 * `TokenSeries 02.cbz` with matching `.mokuro` sidecars).
 *
 * Usage:
 *   node scripts/seed-bunko-tokens-library.mjs /path/to/library
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const libraryDir = process.argv[2];
if (!libraryDir) {
  console.error('Usage: node scripts/seed-bunko-tokens-library.mjs <library-dir>');
  process.exit(1);
}

// Valid 1×1 white PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const crc = crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0x21, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const seriesDir = join(libraryDir, 'TokenSeries');
mkdirSync(seriesDir, { recursive: true });

for (const num of ['01', '02']) {
  const volumeTitle = `TokenSeries ${num}`;
  const cbz = makeZip([{ name: '001.png', data: PNG }]);
  writeFileSync(join(seriesDir, `${volumeTitle}.cbz`), cbz);
  writeFileSync(
    join(seriesDir, `${volumeTitle}.mokuro`),
    JSON.stringify({
      version: '0.2.1',
      title: 'TokenSeries',
      title_uuid: 'e2e-token-series-uuid',
      volume: volumeTitle,
      volume_uuid: `e2e-token-vol-${num}`,
      chars: 2,
      pages: [
        {
          version: '0.2.1',
          img_width: 1,
          img_height: 1,
          img_path: '001.png',
          blocks: [{ box: [0, 0, 1, 1], vertical: true, font_size: 12, lines: ['あい'] }]
        }
      ]
    })
  );
}

console.log(`Seeded TokenSeries 01 & 02 in ${seriesDir}`);
