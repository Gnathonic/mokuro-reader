/** What jsdom lacks and streaming needs: Cache Storage, Web Locks, a provider with pages. */
import { vi } from 'vitest';
import type { PageFile, PageFolder, ProviderType } from '#lib/util/sync/provider-interface.js';

export class FakeCache {
  readonly entries = new Map<string, Blob>();
  /** What the next `put` calls reject with, until cleared. */
  putError: unknown = null;

  private static pathOf(key: string | Request): string {
    return new URL(typeof key === 'string' ? key : key.url, 'https://reader.test').pathname;
  }
  async put(key: string | Request, response: Response): Promise<void> {
    if (this.putError) throw this.putError;
    const bytes = await response.arrayBuffer();
    const type = response.headers.get('content-type') ?? '';
    this.entries.set(FakeCache.pathOf(key), new Blob([bytes], { type }));
  }
  async match(key: string | Request): Promise<Response | undefined> {
    const blob = this.entries.get(FakeCache.pathOf(key));
    return blob && new Response(blob);
  }
  async delete(key: string | Request): Promise<boolean> {
    return this.entries.delete(FakeCache.pathOf(key));
  }
  async keys(): Promise<{ url: string }[]> {
    return [...this.entries.keys()].map((path) => ({ url: `https://reader.test${path}` }));
  }
}

export function fakeCacheStorage() {
  const caches = new Map<string, FakeCache>();
  return {
    open: vi.fn(async (name: string) => {
      if (!caches.has(name)) caches.set(name, new FakeCache());
      return caches.get(name)!;
    }),
    has: vi.fn(async (name: string) => caches.has(name)),
    /** The pages' cache, as the code under test sees it. */
    pages(): FakeCache {
      if (!caches.has('streamed-pages-v1')) caches.set('streamed-pages-v1', new FakeCache());
      return caches.get('streamed-pages-v1')!;
    }
  };
}

/** Web Locks as this code uses them: held until the callback's promise settles. */
export class FakeLocks {
  private readonly held = new Map<string, { shared: number; exclusive: boolean }>();

  async request(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
    callback: (lock: object | null) => unknown
  ): Promise<unknown> {
    const state = this.held.get(name) ?? { shared: 0, exclusive: false };
    const shared = options.mode === 'shared';
    const free = shared ? !state.exclusive : !state.exclusive && state.shared === 0;
    if (!free) {
      if (options.ifAvailable) return callback(null);
      throw new Error(`FakeLocks does not queue: ${name}`);
    }
    if (shared) state.shared++;
    else state.exclusive = true;
    this.held.set(name, state);
    try {
      return await callback({ name });
    } finally {
      if (shared) state.shared--;
      else state.exclusive = false;
    }
  }
}

const JPEG = [0xff, 0xd8, 0xff, 0xe0];

/** Bytes that sniff as a JPEG of `size` bytes; `mark` tells two of them apart. */
export function jpeg(size = 100, mark = 0): Blob {
  const bytes = new Uint8Array(size);
  bytes.set(JPEG);
  bytes[size - 1] = mark;
  return new Blob([bytes], { type: 'application/octet-stream' });
}

/** A PNG header that `readImageSize` can measure. */
export function png(width: number, height: number): Blob {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 2, 0, 0, 0], 24);
  return new Blob([bytes]);
}

export const folderOf = (path = 'S/V', provider: ProviderType = 'webdav'): PageFolder => ({
  provider,
  folderId: `id:${path}`,
  path
});

export function pageFile(n: number, over: Partial<PageFile> = {}): PageFile {
  const name = over.name ?? `${String(n).padStart(3, '0')}.jpg`;
  return { name, id: `f/${name}`, size: 100, modifiedTime: '2026-01-01T00:00:00Z', ...over };
}

export const pageFiles = (count: number): PageFile[] =>
  Array.from({ length: count }, (_, i) => pageFile(i + 1));
