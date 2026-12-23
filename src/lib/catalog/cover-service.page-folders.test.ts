import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { CloudFileMetadata, PageFolder } from '#lib/util/sync/provider-interface.js';

const SCOPE = 'webdav:https://cloud.example.com/dav/|alice';
const PATH = 'Akira/Akira 01';

const cloud = vi.hoisted(() => ({
  files: [] as unknown[],
  listed: true,
  history: {} as Record<string, unknown>,
  fetch: vi.fn(),
  thumbnail: vi.fn(),
  pull: vi.fn(),
  write: vi.fn()
}));

vi.mock('#lib/catalog/stream-scope.js', () => ({
  streamOf: (volume: VolumeMetadata) =>
    volume.stream?.account_scope === SCOPE
      ? { scope: SCOPE, provider: 'webdav', path: volume.stream.path }
      : null
}));
vi.mock('#lib/util/sync/cache-manager.js', () => ({
  cacheManager: {
    hasListing: () => cloud.listed,
    getBySeries: () => cloud.files,
    getPageFolders: () => [folder]
  }
}));
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: {
    getActiveProvider: () => ({ type: 'webdav', getStatus: () => ({ accountScope: SCOPE }) }),
    resolveCloudFolderTitle: (title: string) => title,
    getCloudVolumesBySeries: () => cloud.files
  }
}));
vi.mock('#lib/catalog/cloud-thumbnails.js', () => ({
  fetchCloudThumbnail: cloud.fetch,
  getCachedCloudThumbnail: () => undefined
}));
vi.mock('#lib/catalog/thumbnails.js', () => ({ generateThumbnail: cloud.thumbnail }));
vi.mock('#lib/metadata/sidecar-pull.js', async (original) => ({
  ...(await original<typeof import('#lib/metadata/sidecar-pull.js')>()),
  pullMokuroEntry: cloud.pull
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ scheduleSeriesFileWrite: cloud.write }));
vi.mock('#lib/catalog/cover-install.js', () => ({ installCoversForSeries: async () => 0 }));
vi.mock('#lib/settings/volume-data.js', () => ({
  volumes: {
    subscribe: (run: (value: unknown) => void) => readable(cloud.history).subscribe(run)
  }
}));

const { db } = await import('./db');
const { _resetCoverPersistForTests } = await import('./cover-persist');
const { _resetCoverServiceForTests, coverFromFirstPage, flushPendingCoverPersists, requestCover } =
  await import('./cover-service');

const picture = (name: string) => ({
  file: new File([name], `${name}.webp`, { type: 'image/webp' }),
  width: 250,
  height: 350
});
const file = (path: string): CloudFileMetadata => ({
  provider: 'webdav',
  fileId: path,
  path,
  size: 10,
  modifiedTime: '2026-01-01T00:00:00.000Z'
});
const folder: PageFolder = {
  provider: 'webdav',
  folderId: PATH,
  path: PATH,
  modifiedTime: '2026-01-01T00:00:00.000Z'
};

/** A page folder as the catalog shows it before anybody opened it. */
const placeholder = (over: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'v1',
  series_uuid: 's1',
  series_title: 'Akira',
  volume_title: 'Akira 01',
  mokuro_version: 'unknown',
  page_count: 0,
  character_count: 0,
  page_char_counts: [],
  isPlaceholder: true,
  cloudProvider: 'webdav',
  cloudPageFolder: folder,
  cloudThumbnailFileId: 'cover-1',
  cloudThumbnailPath: `${PATH}.jpg`,
  ...over
});

/** The row of a volume that was opened once. */
const streamed = (over: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'v1',
  series_uuid: 's1',
  series_title: 'Akira',
  volume_title: 'Akira 01',
  mokuro_version: '0.2.1',
  page_count: 2,
  character_count: 4,
  page_char_counts: [2, 4],
  metadata_only: true,
  stream: { account_scope: SCOPE, provider: 'webdav', path: PATH },
  ...over
});

const cached = async () => {
  await flushPendingCoverPersists();
  const rows = await db.cloud_covers.toArray();
  return rows.map(({ path, thumbnail }) => [path, thumbnail.name]);
};
const page = new File(['page'], '001.jpg', { type: 'image/jpeg' });

beforeEach(async () => {
  _resetCoverServiceForTests();
  _resetCoverPersistForTests();
  await Promise.all([db.volumes.clear(), db.cloud_covers.clear()]);
  Object.assign(cloud, { files: [], listed: true, history: {} });
  for (const mock of [cloud.fetch, cloud.thumbnail, cloud.pull, cloud.write]) mock.mockReset();
  cloud.fetch.mockResolvedValue(picture('listed'));
  cloud.thumbnail.mockResolvedValue(picture('made'));
});

describe('a page folder that was never opened', () => {
  it('gets its listed cover, and neither a row nor a series.json write', async () => {
    cloud.files = [file(`${PATH}.mokuro`), file(`${PATH}.jpg`)];
    expect(await requestCover(placeholder())).toBe('cache');
    expect(await cached()).toEqual([[PATH, 'listed.webp']]);
    expect(await db.volumes.count()).toBe(0);
    expect(cloud.pull).not.toHaveBeenCalled();
    expect(cloud.write).not.toHaveBeenCalled();
  });

  it('asks nobody when no cover is listed', async () => {
    cloud.files = [file(`${PATH}.mokuro`)];
    expect(await requestCover(placeholder({ cloudThumbnailFileId: undefined }))).toBe('none');
    expect(cloud.fetch).not.toHaveBeenCalled();
    expect(cloud.pull).not.toHaveBeenCalled();
    expect(await db.volumes.count()).toBe(0);
  });

  it('takes the cover this device has already', async () => {
    await requestCover(placeholder());
    await cached();
    _resetCoverServiceForTests();
    expect(await requestCover(placeholder())).toBe('cache');
    expect(cloud.fetch).toHaveBeenCalledOnce();
  });
});

describe('a streamed volume', () => {
  const opened = { cloudPageFolder: folder, cloudThumbnailFileId: 'cover-1' };

  it('has its cover under the path of its folder, or of its archive when there is one', async () => {
    await db.volumes.put(streamed());
    await requestCover(streamed(opened));
    expect(await cached()).toEqual([[PATH, 'listed.webp']]);

    await db.cloud_covers.clear();
    _resetCoverServiceForTests();
    await requestCover(streamed({ ...opened, cloudPath: `${PATH}.cbz` }));
    expect((await cached())[0][0]).toBe(`${PATH}.cbz`);
  });

  it('gets the cached cover on its row once it was read', async () => {
    await requestCover(placeholder());
    await cached();
    await db.volumes.put(streamed());
    cloud.history = { v1: { progress: 2 } };
    expect(await requestCover(streamed(opened))).toBe('row');
    await cached();
    expect((await db.volumes.get('v1'))?.thumbnail?.name).toBe('listed.webp');
    expect(cloud.fetch).toHaveBeenCalledOnce();
  });
});

describe('a cover from the first page', () => {
  it('goes where every cover goes: to the row once the volume was read', async () => {
    await db.volumes.put(streamed());
    await coverFromFirstPage('v1', page);
    expect(cloud.thumbnail).toHaveBeenCalledWith(page);
    expect(await cached()).toEqual([[PATH, 'made.webp']]);
    expect((await db.volumes.get('v1'))?.thumbnail).toBeUndefined();

    // Not made again while nobody read on; then it moves to the row.
    await coverFromFirstPage('v1', page);
    cloud.history = { v1: { progress: 2 } };
    await coverFromFirstPage('v1', page);
    await cached();
    expect((await db.volumes.get('v1'))?.thumbnail?.name).toBe('made.webp');
    expect(cloud.thumbnail).toHaveBeenCalledOnce();
  });

  it('has the path of the archive beside the folder', async () => {
    cloud.files = [file(`${PATH}.cbz`)];
    await db.volumes.put(streamed());
    await coverFromFirstPage('v1', page);
    expect((await cached())[0][0]).toBe(`${PATH}.cbz`);
  });

  it.each([
    ['a cover is listed', {}, () => (cloud.files = [file(`${PATH}.jpg`)])],
    ['nobody knows what is listed', {}, () => (cloud.listed = false)],
    ['the row has one', { thumbnail: picture('own').file }, () => {}],
    ['the volume is installed', { metadata_only: undefined }, () => {}],
    ['the volume does not stream', { stream: undefined }, () => {}]
  ])('is not made when %s', async (_, over, arrange) => {
    arrange();
    await db.volumes.put(streamed(over));
    await coverFromFirstPage('v1', page);
    expect(await cached()).toEqual([]);
    expect(cloud.thumbnail).not.toHaveBeenCalled();
    expect((await db.volumes.get('v1'))?.thumbnail?.name).toBe(
      'thumbnail' in over ? 'own.webp' : undefined
    );
  });

  it('never lands on a volume that was installed while it was made', async () => {
    await db.volumes.put(streamed());
    cloud.history = { v1: { progress: 2 } };
    cloud.thumbnail.mockImplementation(async () => {
      await db.volumes.put(streamed({ metadata_only: undefined, stream: undefined }));
      return picture('made');
    });
    await coverFromFirstPage('v1', page);
    await cached();
    expect((await db.volumes.get('v1'))?.thumbnail).toBeUndefined();
  });

  it('leaves the volume as it is when the page is no picture', async () => {
    await db.volumes.put(streamed());
    cloud.thumbnail.mockRejectedValue(new Error('not decoded'));
    await expect(coverFromFirstPage('v1', page)).resolves.toBeUndefined();
    expect(await cached()).toEqual([]);
  });
});
