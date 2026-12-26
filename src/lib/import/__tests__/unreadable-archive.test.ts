/**
 * A picked archive that stops being readable part-way (changed, moved, its disk
 * gone) must fail its import: it used to save a volume whose unread pages were
 * placeholders, and call that finished. A DAMAGED page is still left out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { get } from 'svelte/store';

vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  const db = new CatalogDexieV3('unreadable-archive-test');
  db.processThumbnails = async () => undefined as never;
  return { db };
});
vi.mock('#lib/catalog/thumbnails.js', () => ({
  generateThumbnail: async () => ({
    file: new File([new Uint8Array([1])], 'thumb.webp', { type: 'image/webp' }),
    width: 10,
    height: 14
  })
}));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: vi.fn() }));
vi.mock('#lib/util/progress-tracker.js', () => ({
  progressTrackerStore: { addProcess: vi.fn(), updateProcess: vi.fn(), removeProcess: vi.fn() }
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ scheduleSeriesFileWrite: vi.fn() }));
// As in an ordinary window. Only a test that calls its browser Chrome goes by it.
const browser = vi.hoisted(() => ({ private: false }));
vi.mock('../archive-scratch', async (original) => ({
  ...(await original<object>()),
  storedBlobsOutliveSources: async () => !browser.private
}));
const asked = vi.hoisted(() => vi.fn());
vi.mock('#lib/util/modals.js', () => ({
  promptMissingFiles: (info: unknown, onContinue: () => void) => {
    asked(info);
    onContinue();
  }
}));

import { db } from '#lib/catalog/db.js';
import { importFiles, importQueue, isImporting } from '../import-service';
import { readArchive } from '../archive-reader';
import { saveVolume } from '../database';
import type { ProcessedVolume } from '../types';
import { failingAfter, goneWhen } from './helpers/failing-file';
import { zipBytes, type RawEntry } from './helpers/raw-zip';

const MESSAGE = 'Could not read all pages, so the volume was not added. Try again.';
const PAGES = 6;
const PAGE_BYTES = 5000;

const text = (value: string) => new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;

/** A JPEG by its first bytes: all the import looks at. */
function jpeg(fill: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(PAGE_BYTES).fill(fill);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes;
}

function volumeEntries(name: string): RawEntry[] {
  const paths = Array.from({ length: PAGES }, (_, i) => `${i}.jpg`);
  const mokuro = {
    version: '0.2.1',
    title: 'Series',
    title_uuid: 'series',
    volume: name,
    volume_uuid: name,
    pages: paths.map((img_path) => ({
      version: '0.2.1',
      img_width: 1,
      img_height: 1,
      img_path,
      blocks: []
    }))
  };
  return [
    { name: `${name}.mokuro`, data: text(JSON.stringify(mokuro)) },
    ...paths.map((path, i) => ({
      name: `${name}/${path}`,
      data: jpeg(i + 1)
    }))
  ];
}

const settled = () =>
  vi.waitFor(
    () => {
      expect(get(isImporting)).toBe(false);
      expect(get(importQueue).filter((item) => item.status !== 'error')).toEqual([]);
    },
    { timeout: 10_000 }
  );

/** What an import ended with: the direct result's errors and the queue's. */
async function importArchive(file: File): Promise<string[]> {
  const result = await importFiles([file]);
  await settled();
  return [...result.errors, ...get(importQueue).map((item) => item.errorMessage ?? '')];
}

const saved = async () => (await db.volumes.toArray()).map((row) => row.volume_uuid).sort();

beforeEach(async () => {
  importQueue.set([]);
  asked.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await Promise.all(db.tables.map((table) => table.clear()));
});
afterEach(() => vi.restoreAllMocks());

describe('an archive that stops being readable', () => {
  it.each([['NotReadableError'], ['NotFoundError'], ['NotAllowedError'], [undefined]])(
    'saves nothing and says why (%s)',
    async (error) => {
      const bytes = zipBytes(volumeEntries('A'));
      const errors = await importArchive(failingAfter(bytes, bytes.length / 2, error));
      expect(errors).toEqual([MESSAGE]);
      expect(await saved()).toEqual([]);
      // Not offered as "import without the missing pages" either.
      expect(asked).not.toHaveBeenCalled();
    }
  );

  it('fails a pack although a volume before it was saved, and saves no part of the rest', async () => {
    const first = zipBytes(volumeEntries('A')).length;
    const bytes = zipBytes([...volumeEntries('A'), ...volumeEntries('B'), ...volumeEntries('C')]);
    // Every .mokuro is read up front, before the file changes: only pages fail.
    const file = failingAfter(bytes, first + 2 * PAGE_BYTES, 'NotReadableError', {
      alsoReadable: (start, end) => end - start < PAGE_BYTES && end - start !== 64
    });
    expect(await importArchive(file)).toEqual([MESSAGE]);
    expect(await saved()).toEqual(['A']);
  });

  it('fails for a picked folder too, instead of leaving out the pages it cannot read', async () => {
    const pick = (path: string, file: File) =>
      Object.defineProperty(file, 'webkitRelativePath', { value: path });
    const [mokuro, ...pages] = volumeEntries('A');
    const gone = pick('Lib/A/3.jpg', new File([pages[3].data!], '3.jpg'));
    const arrayBuffer = () => Promise.reject(new DOMException('gone', 'NotReadableError'));
    Object.defineProperties(gone, {
      arrayBuffer: { value: arrayBuffer },
      slice: { value: () => ({ arrayBuffer }) }
    });
    const files = [
      pick('Lib/A.mokuro', new File([mokuro.data!], 'A.mokuro')),
      ...pages.map((page, i) =>
        i === 3 ? gone : pick(`Lib/${page.name}`, new File([page.data!], `${i}.jpg`))
      )
    ];
    const result = await importFiles(files);
    await settled();
    expect([...result.errors, ...get(importQueue).map((item) => item.errorMessage)]).toEqual([
      MESSAGE
    ]);
    expect(await saved()).toEqual([]);
  });

  describe('a picked folder of which a page is written anew while it is saved', () => {
    let anew = false;
    const picked = () => {
      const pick = (path: string, file: File) =>
        Object.defineProperty(file, 'webkitRelativePath', { value: path });
      const [mokuro, ...pages] = volumeEntries('A');
      return [
        pick('Lib/A.mokuro', new File([mokuro.data!], 'A.mokuro')),
        ...pages.map((page, i) =>
          pick(
            `Lib/${page.name}`,
            goneWhen(() => anew && i === 3, page.data!, `${i}.jpg`, 'image/jpeg')
          )
        )
      ];
    };
    beforeEach(() => {
      anew = false;
      const add = db.volume_files.add.bind(db.volume_files);
      vi.spyOn(db.volume_files, 'add').mockImplementation(((...args: Parameters<typeof add>) => {
        anew = true;
        return add(...args);
      }) as never);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      browser.private = false;
    });
    const importOn = async (navigator: Partial<Navigator>) => {
      vi.stubGlobal('navigator', navigator);
      const result = await importFiles(picked());
      await settled();
      expect(anew).toBe(true);
      return [...result.errors, ...get(importQueue).map((item) => item.errorMessage)];
    };

    it.each([
      ['window', false],
      ['private window, which stores copies', true]
    ])('is not stored torn (%s)', async (_, isPrivate) => {
      browser.private = isPrivate;
      expect(await importOn({ userAgent: 'Chrome/150', maxTouchPoints: 0 })).toEqual([MESSAGE]);
      expect(await saved()).toEqual([]);
      expect(await db.volume_files.count()).toBe(0);
    });

    it('is not looked for on Android, where it costs every import a read per page', async () => {
      const tablet = { userAgent: 'Android Chrome/150', maxTouchPoints: 5 };
      expect(await importOn(tablet)).toEqual([]);
      expect(await saved()).toEqual(['A']);
    });
  });

  describe('that is written anew while a volume of it is saved', () => {
    let anew = false;
    beforeEach(() => {
      anew = false;
      const add = db.volume_files.add.bind(db.volume_files);
      vi.spyOn(db.volume_files, 'add').mockImplementation(((...args: Parameters<typeof add>) => {
        anew = true;
        return add(...args);
      }) as never);
    });

    it.each([
      ['its own .mokuro', [...volumeEntries('A')]],
      ['two volumes', [...volumeEntries('A'), ...volumeEntries('B')]]
    ])('stores no torn page (%s)', async (_, entries) => {
      const file = goneWhen(() => anew, zipBytes(entries), 'x.cbz');
      expect(await importArchive(file)).toEqual([MESSAGE]);
      expect(anew).toBe(true);
      expect(await saved()).toEqual([]);
      expect(await db.volume_files.count()).toBe(0);
    });
  });

  it('is not remembered: the same archive, readable again, imports', async () => {
    const bytes = zipBytes(volumeEntries('A'));
    await importArchive(failingAfter(bytes, bytes.length / 2, 'NotReadableError'));
    importQueue.set([]);
    expect(await importArchive(new File([bytes], 'x.cbz'))).toEqual([]);
    expect(await saved()).toEqual(['A']);
    expect((await db.volumes.get('A'))?.missing_pages).toBeUndefined();
  });

  it('leaves the volume already on this device as it was', async () => {
    const bytes = zipBytes(volumeEntries('A'));
    await importArchive(new File([bytes], 'x.cbz'));
    const before = await db.volumes.get('A');
    const errors = await importArchive(failingAfter(bytes, bytes.length / 2, 'NotReadableError'));
    expect(errors).toHaveLength(1);
    expect(await db.volumes.get('A')).toEqual(before);
    expect(Object.keys((await db.volume_files.get('A'))!.files ?? {})).toHaveLength(PAGES);
  });

  it('fails when its text is what cannot be read, instead of passing for pages without OCR', async () => {
    const filler = { name: 'z.txt', data: new Uint8Array(5000) };
    const bytes = zipBytes([...volumeEntries('A').slice(1), volumeEntries('A')[0], filler]);
    const reader = await readArchive(failingAfter(bytes, 40, 'NotReadableError'));
    await expect(reader.read(['A.mokuro'])).rejects.toThrow(MESSAGE);
  });

  it('still leaves out a page that is damaged, and imports the rest', async () => {
    const entries = volumeEntries('A');
    entries[3] = { ...entries[3], method: 8, declared: PAGE_BYTES }; // not deflate at all
    expect(await importArchive(new File([zipBytes(entries)], 'x.cbz'))).toEqual([]);
    expect((await db.volumes.get('A'))?.missing_pages).toBe(1);
  });
});

describe('saving over an installed volume', () => {
  const processed = (mokuroVersion: string, page: string): ProcessedVolume =>
    ({
      metadata: {
        volumeUuid: 'A',
        series: 'Series',
        seriesUuid: 'series',
        volume: 'A',
        mokuroVersion,
        pageCount: 1,
        chars: 0,
        thumbnail: null,
        thumbnailWidth: 1,
        thumbnailHeight: 1
      },
      ocrData: { volume_uuid: 'A', pages: [] },
      fileData: { volume_uuid: 'A', files: { [page]: new File(['x'], page) } },
      nestedSources: []
    }) as unknown as ProcessedVolume;
  const files = async () => Object.keys((await db.volume_files.get('A'))?.files ?? {});

  it('replaces it whole', async () => {
    await saveVolume(processed('', 'old.jpg'));
    await saveVolume(processed('0.4.11', 'new.jpg'), { replaceInstalled: true });
    expect(await files()).toEqual(['new.jpg']);
    expect((await db.volumes.get('A'))?.mokuro_version).toBe('0.4.11');
  });

  it('keeps the old one when the new one cannot be saved', async () => {
    await saveVolume(processed('', 'old.jpg'));
    vi.spyOn(db.volume_files, 'add').mockRejectedValue(
      new DOMException('The file could not be read', 'NotReadableError')
    );
    await expect(
      saveVolume(processed('0.4.11', 'new.jpg'), { replaceInstalled: true })
    ).rejects.toThrow();
    expect(await files()).toEqual(['old.jpg']);
    expect((await db.volumes.get('A'))?.mokuro_version).toBe('');
  });

  it('refuses to unless told to', async () => {
    await saveVolume(processed('', 'old.jpg'));
    await expect(saveVolume(processed('0.4.11', 'new.jpg'))).rejects.toThrow(/already exists/);
  });
});
