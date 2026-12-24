import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { File as MegaFile } from 'megajs';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('./mega-cache', () => ({ megaCache: { fetch: vi.fn(async () => {}) } }));
vi.mock('../../cache-manager', () => ({
  cacheManager: { clearAll: vi.fn(), registerCache: vi.fn() }
}));

import { megaCore } from '../../core/providers/mega-core';
import { MegaProvider } from './mega-provider';
import { FakeMegaServer } from './mega-fake-server';

// Uploads against REAL megajs over the fake MEGA backend, whose storage servers
// take no chunk. megajs sends a chunk nine times, then gives up on it.

const TRIES = 9;
let server: FakeMegaServer;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  server = new FakeMegaServer().install();
  localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
  // megajs's own limit, without the minutes it waits between the tries.
  vi.spyOn(
    MegaFile as unknown as {
      defaultHandleRetries(tries: number, error: Error, cb: (error?: Error) => void): void;
    },
    'defaultHandleRetries'
  ).mockImplementation((tries, error, cb) => {
    if (tries >= TRIES) cb(error);
    else setTimeout(cb, 0);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  server.uninstall();
});

/** What the server holds: every file's text by path. */
async function held(): Promise<Record<string, string>> {
  const { nodes } = await server.tree();
  const { files } = await server.freshStorage();
  const out: Record<string, string> = {};
  for (const node of nodes) {
    if (node.directory) continue;
    out[node.path] = new TextDecoder().decode(await files[node.handle].downloadBuffer({}));
  }
  return out;
}

describe('MegaProvider.uploadFile', () => {
  const PATH = 'Ippo/Ippo 01.mokuro';
  let provider: MegaProvider;

  beforeEach(async () => {
    provider = new MegaProvider();
    await provider.whenReady();
    await provider.uploadFile(PATH, new Blob(['the old one']));
    server.chunksSent = 0;
  });
  afterEach(() => provider.logout());

  it('fails when MEGA takes no chunk, keeps the old copy, and works when tried again', async () => {
    server.refuseChunksOf = 'files';
    await expect(provider.uploadFile(PATH, new Blob(['the new one']))).rejects.toMatchObject({
      code: 'UPLOAD_FAILED'
    });
    expect(server.chunksSent).toBe(TRIES);
    expect(await held()).toEqual({ [`mokuro-reader/${PATH}`]: 'the old one' });

    server.refuseChunksOf = null;
    await provider.uploadFile(PATH, new Blob(['the new one']));
    expect(await held()).toEqual({ [`mokuro-reader/${PATH}`]: 'the new one' });
  });

  it('fails once when each of several chunks is given up', async () => {
    server.refuseChunksOf = 'files';
    const onProgress = vi.fn();
    await expect(
      provider.uploadFile(PATH, new Uint8Array(3 * 1024 * 1024), undefined, onProgress)
    ).rejects.toMatchObject({ code: 'UPLOAD_FAILED' });
    await vi.waitFor(() => expect(server.chunksSent).toBe(4 * TRIES));
  });

  it('still says that the account is full', async () => {
    server.overQuota = true;
    await expect(provider.uploadFile(PATH, new Blob(['the new one']))).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED'
    });
  });
});

describe('the upload worker', () => {
  // It keeps one tree per session, so each test has a session of its own.
  const upload = (filename: string, blob = new Blob(['bytes'])) =>
    megaCore.uploadFile({
      seriesTitle: 'Ippo',
      filename,
      blob,
      credentials: { megaSession: JSON.stringify({ ...server.sessionBlob(), sid: filename }) }
    });

  it('fails when MEGA takes no chunk', async () => {
    server.refuseChunksOf = 'files';
    await expect(upload('Ippo 01.cbz')).rejects.toThrow('MEGA upload failed');
    expect(server.chunksSent).toBe(TRIES);
  });

  it.each([0, 1])('fails when chunk %i of the file cannot be read', async (unreadable) => {
    const chunk = 1024 * 1024;
    const blob = {
      size: 2 * chunk,
      type: '',
      slice: (start: number) => ({
        arrayBuffer: async () => {
          if (start === unreadable * chunk) throw new Error('the file is gone');
          return new ArrayBuffer(chunk);
        }
      })
    } as unknown as Blob;
    await expect(upload(`Ippo 0${unreadable}.cbz`, blob)).rejects.toThrow('the file is gone');
  });

  it('does not wait for a thumbnail that MEGA does not take', async () => {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 3 }));
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = () => ({ fillRect() {}, drawImage() {} });
        convertToBlob = async () => new Blob(['jpeg']);
      }
    );
    server.refuseChunksOf = 'thumbnails';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The first wait between two tries never ends here.
    vi.mocked(
      (MegaFile as unknown as { defaultHandleRetries(): void }).defaultHandleRetries
    ).mockImplementation(() => {});

    let uploaded: unknown;
    void upload('Ippo 01.webp').then((result) => (uploaded = result));
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1);
      expect(server.chunksSent).toBe(2);
    });
    expect(uploaded).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(uploaded).toMatchObject({ fileId: expect.any(String) });
    vi.useRealTimers();
    expect(await held()).toEqual({ 'mokuro-reader/Ippo/Ippo 01.webp': 'bytes' });
  });
});
