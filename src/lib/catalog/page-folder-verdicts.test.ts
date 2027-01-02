import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ removePageFolder: vi.fn() }));
vi.mock('#lib/util/sync/cache-manager.js', () => ({
  cacheManager: { getCache: () => ({ listing: { removePageFolder: h.removePageFolder } }) }
}));

import { storedVerdict } from '#lib/util/sync/page-folders.js';
import { db } from './db';
import { loadVerdicts, noteNestedFolder, saveVerdicts } from './page-folder-verdicts';

beforeEach(async () => {
  vi.restoreAllMocks();
  await db.page_folders.clear();
});

describe('stored verdicts', () => {
  it('come back by path, for their account only', async () => {
    await saveVerdicts('webdav:a', [
      { path: 'S/Vol 1', stamp: '1', verdict: 'pages' },
      { path: 'S/Box', verdict: 'nested' }
    ]);
    await saveVerdicts('webdav:ab', [{ path: 'S/Vol 1', stamp: '9', verdict: 'nested' }]);

    const held = await loadVerdicts('webdav:a');
    expect([...held.keys()].sort()).toEqual(['S/Box', 'S/Vol 1']);
    expect(storedVerdict(held.get('S/Vol 1'), '1')).toBe('pages');
    expect(storedVerdict(held.get('S/Vol 1'), '2')).toBeUndefined();
    expect(held.get('S/Vol 1')?.looked_at).toBeGreaterThan(0);

    await saveVerdicts('webdav:a', [{ path: 'S/Vol 1', stamp: '2', verdict: 'nested' }]);
    expect((await loadVerdicts('webdav:a')).get('S/Vol 1')).toMatchObject({
      stamp: '2',
      verdict: 'nested'
    });
  });

  it('are neither written nor read without a scope, nor for Local Folder', async () => {
    const found = [{ path: 'S/Vol 1', verdict: 'pages' as const }];
    await saveVerdicts(null, found);
    await saveVerdicts('filesystem:mokuro-reader', found);
    expect(await db.page_folders.count()).toBe(0);
    expect((await loadVerdicts(null)).size).toBe(0);
    expect((await loadVerdicts('filesystem:mokuro-reader')).size).toBe(0);
  });

  it('never fail a listing: a database that does not answer costs a look', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(db.page_folders, 'where').mockImplementation(() => {
      throw new Error('closed');
    });
    vi.spyOn(db.page_folders, 'bulkPut').mockRejectedValue(new Error('quota'));
    expect((await loadVerdicts('webdav:a')).size).toBe(0);
    await saveVerdicts('webdav:a', [{ path: 'S/Vol 1', verdict: 'pages' }]);
    expect(quiet).toHaveBeenCalledTimes(2);
  });

  it('a page listing that met an archive takes the folder out and remembers it', async () => {
    const folder = { provider: 'webdav' as const, folderId: 'f', path: 'S/Box', stamp: '3' };
    await noteNestedFolder('webdav:a', folder);
    expect(h.removePageFolder).toHaveBeenCalledWith('S/Box');
    expect((await loadVerdicts('webdav:a')).get('S/Box')).toMatchObject({
      stamp: '3',
      verdict: 'nested'
    });
  });
});
