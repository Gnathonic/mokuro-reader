import { afterEach, describe, expect, it, vi } from 'vitest';
import { InflateGate, inflateEntries } from '#lib/import/archive-inflate.js';
import { createScratchWriter, namingNoSpace } from '#lib/import/archive-scratch.js';
import { ArchiveBlobReader } from '#lib/import/archive-limits.js';
import { ZipReader } from '@zip.js/zip.js';
import Dexie from 'dexie';
import { CHROME_NO_SPACE, fullDisk, type Answer } from './helpers/full-disk';
import { zipBytes } from './helpers/raw-zip';

function stubDisk(...answers: Answer[]) {
  const disk = fullDisk(...answers);
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => disk.directory } });
  return disk;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('writing a scratch file', () => {
  const open = async () => (await createScratchWriter('d', 4)).create('f');

  it('finishes a short write', async () => {
    const { wrote } = stubDisk(3, Infinity);
    (await open()).write(new Uint8Array([1, 2, 3, 4]), 10);
    expect(wrote).toEqual([
      { bytes: [1, 2, 3, 4], at: 10 },
      { bytes: [4], at: 13 }
    ]);
  });

  it.each<[string, Answer[]]>([
    ['an error', ['throws']],
    ["Chrome's error code", [CHROME_NO_SPACE]],
    ["Chrome's error code after a short write", [1, CHROME_NO_SPACE]],
    ['more than was left to write', [3, 2]],
    ['nothing written', [0]]
  ])('fails for want of space when the browser answers with %s', async (_, answers) => {
    stubDisk(...answers);
    const out = await open();
    expect(() => out.write(new Uint8Array(4), 0)).toThrow(
      'Not enough space on this device, so the volume was not added.'
    );
  });
});

describe('a full database', () => {
  const full = new DOMException('', 'QuotaExceededError');

  it.each([
    ['on the write', new Dexie.QuotaExceededError(full)],
    ['on the commit', new Dexie.AbortError(full)]
  ])('is told as a full device when it fails %s', (_, error) => {
    expect(namingNoSpace(error)).toMatchObject({
      message: 'Not enough space on this device, so the volume was not added.',
      cause: error
    });
  });

  it.each([new Dexie.AbortError(), new Error('QuotaExceededError'), 'text', undefined])(
    'leaves any other error as it is: %s',
    (error) => expect(namingNoSpace(error)).toBe(error)
  );
});

it.each<[string, Answer[]]>([
  ['Chrome on Android does', [Infinity, CHROME_NO_SPACE]],
  ['other browsers do', [Infinity, 'throws']]
])(
  'an archive that fills the disk as it is unpacked is not tried again in memory, told as %s',
  async (_, answers) => {
    const { removed } = stubDisk(...answers);
    const blob = new Blob([
      zipBytes(
        ['first page', 'second page', 'third page'].map((text, i) => ({
          name: `${i}.png`,
          data: new TextEncoder().encode(text)
        }))
      )
    ]);
    const entries = (await new ZipReader(new ArchiveBlobReader(blob)).getEntries()).map(
      ({ filename, offset }) => ({ filename, offset })
    );
    const posted: string[] = [];
    await expect(
      inflateEntries(
        { fileId: 'f', blob, scratch: 'd', entries },
        (message) => void posted.push(message.type),
        new InflateGate()
      )
    ).rejects.toThrow('Not enough space on this device, so the volume was not added.');
    expect(posted.filter((type) => type !== 'inflate-progress')).toEqual([]);
    expect(removed).toEqual(['d']);
  }
);
