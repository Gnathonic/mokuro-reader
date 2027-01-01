import 'fake-indexeddb/auto';
import type { DBCore, Middleware } from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import { CatalogDexieV3 } from './db-v3';

/**
 * WebKit, modelled: a Blob read from a row reads from a file that goes when the row is
 * written, so that Blob cannot be stored again. The real engine: `e2e/import/durability.spec.ts`
 * ("edited again and again") and `platform.spec.ts` ("written back").
 */
function refuseBlobsReadFromRows(written: unknown[]): Middleware<DBCore> {
  const fromRow = new WeakSet<object>();
  const blobsOf = (row: any): Blob[] =>
    [row?.thumbnail, ...Object.values(row?.files ?? {})].filter((b) => b instanceof Blob);
  const note = (rows: unknown[]) => rows.flatMap(blobsOf).forEach((b) => fromRow.add(b));
  return {
    stack: 'dbcore',
    name: 'webkit',
    level: -10,
    create: (core) => ({
      table(name) {
        const table = core.table(name);
        return {
          ...table,
          get: (req) => table.get(req).then((row) => (note([row]), row)),
          getMany: (req) => table.getMany(req).then((rows) => (note(rows), rows)),
          mutate(req) {
            const rows = req.type === 'put' || req.type === 'add' ? req.values : [];
            written.push(...rows);
            if (name === 'volumes' && rows.flatMap(blobsOf).some((b) => fromRow.has(b))) {
              throw new Error('Error preparing Blob/File data to be stored in object store');
            }
            return table.mutate(req);
          }
        };
      }
    })
  };
}

const volume = (id: string, cover?: File) =>
  ({
    volume_uuid: id,
    series_uuid: 's',
    series_title: 'Series',
    volume_title: id,
    ...(cover ? { thumbnail: cover } : {})
  }) as VolumeMetadata;
const cover = (text: string) =>
  new File([text], 'cover.webp', { type: 'image/webp', lastModified: 1234 });

let db: CatalogDexieV3;
let written: unknown[];
let count = 0;
function open() {
  written = [];
  db = new CatalogDexieV3(`owned-cover-${count++}`);
  db.use(refuseBlobsReadFromRows(written));
}

describe('covers written back with their row', () => {
  beforeEach(open);
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete();
  });

  it('a row can be changed again and again, and its cover stays the same', async () => {
    await db.volumes.add(volume('a', cover('bytes')));
    await db.volumes.update('a', { volume_title: 'once' });
    await db.volumes.update('a', { volume_title: 'twice' });
    await db.volumes.put({ ...(await db.volumes.get('a'))!, volume_title: 'three times' });

    const stored = (await db.volumes.get('a'))!;
    expect(stored.volume_title).toBe('three times');
    expect(await stored.thumbnail!.text()).toBe('bytes');
    expect(stored.thumbnail).toMatchObject({
      name: 'cover.webp',
      type: 'image/webp',
      lastModified: 1234
    });
  });

  it("the caller's transaction goes on after the write, and is still undone as one", async () => {
    await db.volumes.add(volume('a', cover('bytes')));
    await db.transaction('rw', [db.volumes, db.volume_ocr], async () => {
      await db.volumes.update('a', { volume_title: 'once' });
      await db.volume_ocr.put({ volume_uuid: 'a', pages: [] });
    });
    expect(await db.volume_ocr.count()).toBe(1);

    await expect(
      db.transaction('rw', [db.volumes, db.volume_ocr], async () => {
        await db.volumes.update('a', { volume_title: 'undone' });
        await db.volume_ocr.delete('a');
        throw new Error('stop');
      })
    ).rejects.toThrow('stop');
    expect((await db.volumes.get('a'))!.volume_title).toBe('once');
    expect(await db.volume_ocr.count()).toBe(1);
  });

  it('two rows written at once in a transaction, the first cover slower to read', async () => {
    const slow = cover('slow');
    slow.arrayBuffer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new TextEncoder().encode('slow').buffer as ArrayBuffer;
    };
    await db.transaction('rw', db.volumes, () =>
      Promise.all([db.volumes.put(volume('a', slow)), db.volumes.put(volume('b', cover('fast')))])
    );
    expect(await (await db.volumes.get('a'))!.thumbnail!.text()).toBe('slow');
    expect(await (await db.volumes.get('b'))!.thumbnail!.text()).toBe('fast');
  });

  it('a cover whose read does not end holds up no other transaction', async () => {
    const stuck = cover('stuck');
    let release = () => {};
    const began = new Promise<void>((begin) => {
      stuck.arrayBuffer = () => {
        begin();
        return new Promise((resolve) => (release = () => resolve(new ArrayBuffer(0))));
      };
    });
    const waiting = db.volumes.put(volume('a', stuck));
    await began;

    // Another database, because IndexedDB itself lines up the writes of one table.
    const other = new CatalogDexieV3(`owned-cover-${count++}`);
    await other.volumes.put(volume('b', cover('fine')));
    expect(await (await other.volumes.get('b'))!.thumbnail!.text()).toBe('fine');
    await other.delete();

    release();
    await waiting;
  });

  it('page images are never copied', async () => {
    const page = cover('page');
    const read = vi.spyOn(page, 'arrayBuffer');
    await db.volume_files.put({ volume_uuid: 'a', files: { '1.webp': page } });
    expect((written[0] as { files: Record<string, File> }).files['1.webp']).toBe(page);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['Chrome/150.0.0.0 Safari/537.36', 'Firefox/152.0'])(
    'an engine that needs none of it stores the cover it is given: %s',
    async (ua) => {
      await db.delete();
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`Mozilla/5.0 (X11) ${ua}`);
      open();
      const given = cover('bytes');
      await db.volumes.add(volume('a', given));
      expect((written[0] as VolumeMetadata).thumbnail).toBe(given);
    }
  );
});
