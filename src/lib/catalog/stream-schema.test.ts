import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import { MOKURO_DB_SCHEMA } from './db-schema';
import { CatalogDexieV3 } from './db-v3';

const NAME = 'mokuro_v3_streaming_schema_test';
const [previous, streaming] = MOKURO_DB_SCHEMA.slice(-2);

describe('the streaming tables', () => {
  afterEach(async () => {
    await Dexie.delete(NAME);
  });

  it('add three stores to the version before, change none, and migrate nothing', () => {
    expect(streaming.version).toBe(previous.version + 1);
    expect(streaming.stores).toMatchObject(previous.stores);
    expect(Object.keys(streaming.stores).filter((name) => !(name in previous.stores))).toEqual([
      'page_folders',
      'page_locations',
      'page_cache'
    ]);
    expect(streaming.upgrade).toBeUndefined();
  });

  it('open over a database of the version before, with its rows', async () => {
    const old = new Dexie(NAME);
    for (const { version, stores } of MOKURO_DB_SCHEMA.slice(0, -1)) {
      old.version(version).stores(stores);
    }
    await old.table('volumes').put({ volume_uuid: 'v1', volume_title: 'Vol 1' });
    old.close();

    const db = new CatalogDexieV3(NAME);
    try {
      expect((await db.volumes.get('v1'))?.volume_title).toBe('Vol 1');
      const key = { account_scope: 'webdav:a', path: 'S/V' };
      await db.page_folders.put({ ...key, verdict: 'pages', looked_at: 1 });
      await db.page_folders.put({
        ...key,
        account_scope: 'webdav:b',
        verdict: 'nested',
        looked_at: 1
      });
      await db.page_locations.put({
        ...key,
        folder_id: 'f',
        provider: 'webdav',
        listed_at: 1,
        pages: []
      });
      await db.page_cache.put({ ...key, bytes: 0, last_opened_at: 5, pages: {} });
      expect((await db.page_folders.get(['webdav:a', 'S/V']))?.verdict).toBe('pages');
      // "All of an account", what a listing reads.
      const own = db.page_folders
        .where('[account_scope+path]')
        .between(['webdav:a', Dexie.minKey], ['webdav:a', Dexie.maxKey]);
      expect(await own.count()).toBe(1);
      expect(await db.page_cache.where('last_opened_at').below(6).count()).toBe(1);
    } finally {
      db.close();
    }
  });
});
