import { afterAll, afterEach, beforeAll, describe, it, expect, beforeEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { saveRoot, loadRoot, clearRoot } from '../handle-store';

/** A handle as the browser stores one: a copy still knows which folder of the disk it is. */
class FakeHandle {
  kind = 'directory' as const;
  constructor(
    readonly name: string,
    readonly place = name
  ) {}
}
/** A structured clone loses the class, so every object has the method. */
beforeAll(() => {
  Object.defineProperty(Object.prototype, 'isSameEntry', {
    configurable: true,
    value: async function (this: FakeHandle, other: FakeHandle) {
      if (this.place === 'dead') throw new DOMException('gone', 'InvalidStateError');
      return this.place === other.place;
    }
  });
});
afterAll(() => void Reflect.deleteProperty(Object.prototype, 'isSameEntry'));
const makeFakeHandle = (name: string, place?: string) =>
  new FakeHandle(name, place) as unknown as FileSystemDirectoryHandle;

/** What a released version stores: the folder, and nothing of its id. */
function saveWithoutId(handle: FileSystemDirectoryHandle): Promise<void> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open('mokuro-filesystem-provider', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('handles');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const tx = opening.result.transaction('handles', 'readwrite');
      tx.objectStore('handles').put(handle, 'root');
      tx.oncomplete = () => {
        opening.result.close();
        resolve();
      };
    };
  });
}

describe('handle-store', () => {
  beforeEach(async () => {
    // Reset the fake IDB for each test
    const { IDBFactory } = await import('fake-indexeddb');
    globalThis.indexedDB = new IDBFactory();
  });

  it('returns null when no folder has been saved', async () => {
    expect(await loadRoot()).toBeNull();
  });

  it('round-trips a saved folder with its id', async () => {
    await saveRoot({ handle: makeFakeHandle('Pictures'), id: 'a' });
    const loaded = await loadRoot();
    expect(loaded?.handle.name).toBe('Pictures');
    expect(loaded?.id).toBe('a');
  });

  it('overwrites the previous folder on re-save, its id too', async () => {
    await saveRoot({ handle: makeFakeHandle('First'), id: 'a' });
    await saveRoot({ handle: makeFakeHandle('Second'), id: 'b' });
    const loaded = await loadRoot();
    expect([loaded?.handle.name, loaded?.id]).toEqual(['Second', 'b']);
  });

  it('never leaves one folder with the id of another, whenever another tab reads', async () => {
    await saveRoot({ handle: makeFakeHandle('First'), id: 'First' });
    const [, ...seen] = await Promise.all([
      saveRoot({ handle: makeFakeHandle('Second'), id: 'Second' }),
      loadRoot(),
      loadRoot(),
      loadRoot()
    ]);
    for (const root of seen) expect(root?.id).toBe(root?.handle.name);
  });

  it('keeps the folder and its id when another one cannot be stored', async () => {
    await saveRoot({ handle: makeFakeHandle('First'), id: 'a' });
    const notCloneable = { name: 'Second', broken: () => {} };
    await expect(
      saveRoot({ handle: notCloneable as unknown as FileSystemDirectoryHandle, id: 'b' })
    ).rejects.toThrow();
    const loaded = await loadRoot();
    expect([loaded?.handle.name, loaded?.id]).toEqual(['First', 'a']);
  });

  it('gives a folder from before the ids one, the same in every tab and from then on', async () => {
    await saveWithoutId(makeFakeHandle('Pictures'));
    const [here, there] = await Promise.all([loadRoot(), loadRoot()]);
    expect(here?.handle.name).toBe('Pictures');
    expect(here?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(there?.id).toBe(here?.id);
    expect((await loadRoot())?.id).toBe(here?.id);
  });

  it('gives the folder another id that a tab with a released version picked: that one stores none', async () => {
    await saveRoot({ handle: makeFakeHandle('Manga', '/a'), id: 'a' });
    await saveWithoutId(makeFakeHandle('Manga', '/b'));
    const [here, there] = await Promise.all([loadRoot(), loadRoot()]);
    expect(here?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(there?.id).toBe(here?.id);
    expect((await loadRoot())?.id).toBe(here?.id);
    // The same folder, picked there again.
    await saveWithoutId(makeFakeHandle('Manga', '/b'));
    expect((await loadRoot())?.id).toBe(here?.id);
  });

  describe('on a device without space', () => {
    /** Chromium accepts the write and gives up the whole transaction when it is to be finished. */
    function noSpace() {
      const { put } = IDBObjectStore.prototype;
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        const request = put.apply(this, args);
        request.addEventListener('success', () => this.transaction.abort());
        return request;
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    }
    afterEach(() => void vi.restoreAllMocks());

    it('gives a folder from before the ids back, and stores its id at a later start', async () => {
      await saveWithoutId(makeFakeHandle('Pictures'));
      noSpace();
      const now = await loadRoot();
      expect(now?.handle.name).toBe('Pictures');
      expect(now?.id).toMatch(/^[0-9a-f-]{36}$/);
      vi.restoreAllMocks();
      const later = await loadRoot();
      expect(later?.handle.name).toBe('Pictures');
      expect((await loadRoot())?.id).toBe(later?.id);
    });

    it('says when a folder could not be stored', async () => {
      noSpace();
      await expect(saveRoot({ handle: makeFakeHandle('Pictures'), id: 'a' })).rejects.toThrow();
      vi.restoreAllMocks();
      expect(await loadRoot()).toBeNull();
    });
  });

  it('clears the folder and its id: the next one gets its own', async () => {
    await saveRoot({ handle: makeFakeHandle('Pictures'), id: 'a' });
    await clearRoot();
    expect(await loadRoot()).toBeNull();
    await saveWithoutId(makeFakeHandle('Pictures'));
    expect((await loadRoot())?.id).not.toBe('a');
  });

  it('clear is idempotent when nothing is stored', async () => {
    await expect(clearRoot()).resolves.toBeUndefined();
  });
});
