import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { SeriesIndexRecord } from '#lib/metadata/series-index.js';
import { groupPageFolders } from '#lib/util/sync/page-folders.js';
import type { PageFolder } from '#lib/util/sync/provider-interface.js';
import type { CloudVolumeWithProvider } from '#lib/util/sync/unified-cloud-manager.js';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/cloud-ocr-upgrade.js', () => ({ enqueueCloudOcrUpgrade: vi.fn() }));

import { canOpen } from '#lib/catalog/volume-state.js';
import { downloadSourceOf, isCatalogVisible } from '#lib/util/cloud-fields.js';
import { generateDeterministicUUID } from '#lib/util/series-extraction.js';
import { enqueueCloudOcrUpgrade } from './cloud-ocr-upgrade';
import {
  cloudFieldsForRemovedVolume,
  generatePlaceholders,
  indexCloudFilesByPath,
  indexCoverFilesByArchiveKey,
  indexPageFolders,
  isIndexedPlaceholder
} from './placeholders';

const file = (path: string): CloudVolumeWithProvider =>
  ({
    provider: 'webdav',
    fileId: `/${path}`,
    path,
    modifiedTime: '2026-01-01T00:00:00Z',
    size: 10
  }) as CloudVolumeWithProvider;
const files = (...paths: string[]) => {
  const map = new Map<string, CloudVolumeWithProvider[]>();
  for (const path of paths) {
    const series = path.split('/')[0];
    map.set(series, [...(map.get(series) ?? []), file(path)]);
  }
  return map;
};
const folder = (path: string, extra: Partial<PageFolder> = {}): PageFolder => ({
  provider: 'webdav',
  path,
  folderId: `/${path}/`,
  ...extra
});
const folders = (...paths: string[]) => groupPageFolders(paths.map((path) => folder(path)));
const index = (series: string, ...volumes: object[]) =>
  new Map([
    [series.toLowerCase(), { fetched_at: 'x', file: { volumes } } as unknown as SeriesIndexRecord]
  ]);
const row = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'row',
  series_uuid: 'series-uuid',
  series_title: 'Series',
  volume_title: 'Vol 1',
  mokuro_version: '0.2.0',
  page_count: 3,
  character_count: 3,
  page_char_counts: [],
  ...overrides
});

beforeEach(() => vi.mocked(enqueueCloudOcrUpgrade).mockClear());

describe('a page folder in the listing', () => {
  it('is a volume of its own, that can be opened and has no archive to download', () => {
    const [volume, ...rest] = generatePlaceholders(
      files('Series/Vol 1.mokuro', 'Series/Vol 1.webp'),
      [],
      undefined,
      folders('Series/Vol 1')
    );
    expect(rest).toEqual([]);
    expect(volume).toMatchObject({
      isPlaceholder: true,
      series_title: 'Series',
      volume_title: 'Vol 1',
      volume_uuid: generateDeterministicUUID('Series/Vol 1'),
      mokuro_version: 'unknown',
      cloudProvider: 'webdav',
      cloudPageFolder: folder('Series/Vol 1'),
      cloudThumbnailPath: 'Series/Vol 1.webp'
    });
    expect(volume.cloudFileId).toBeUndefined();
    expect(volume.cloudPath).toBeUndefined();
    expect(isCatalogVisible(volume)).toBe(true);
    expect(canOpen(volume)).toBe(true);
    expect(downloadSourceOf(volume)).toBe('folder');
    expect(isIndexedPlaceholder(volume)).toBe(false);
  });

  it('shows in a library that lists no file at all', () => {
    expect(generatePlaceholders(new Map(), [], undefined, folders('S/V'))).toHaveLength(1);
  });

  it('takes its uuid and counts from series.json, but not the size of an archive that is gone', () => {
    const [volume] = generatePlaceholders(
      files('Series/series.json'),
      [],
      index('Series', {
        volume_uuid: 'real',
        volume_title: 'vol 1',
        page_count: 5,
        character_count: 6,
        mokuro_version: '0.2.0',
        archive_size: 999
      }),
      folders('Series/Vol 1')
    );
    expect(volume).toMatchObject({ volume_uuid: 'real', page_count: 5, character_count: 6 });
    expect(volume.archive_size).toBeUndefined();
    expect(isIndexedPlaceholder(volume)).toBe(true);
  });

  it('is one volume with the archive beside it, however either is spelled', () => {
    const volumes = generatePlaceholders(
      files('Series/Vol 1.cbz'),
      [],
      undefined,
      folders('Series/vol  1')
    );
    expect(volumes).toHaveLength(1);
    expect(volumes[0]).toMatchObject({
      cloudFileId: '/Series/Vol 1.cbz',
      cloudPageFolder: { path: 'Series/vol  1' }
    });
    expect(downloadSourceOf(volumes[0])).toBe('archive');
  });

  it('that was seen to be empty is no part of the archive beside it', () => {
    const [volume] = generatePlaceholders(
      files('Series/Vol 1.cbz'),
      [],
      undefined,
      groupPageFolders([folder('Series/Vol 1', { empty: true })])
    );
    expect(volume.cloudPageFolder).toBeUndefined();
  });

  it('makes nothing beside a row of the same title or uuid', () => {
    expect(generatePlaceholders(new Map(), [row()], undefined, folders('series/VOL 1'))).toEqual(
      []
    );
    expect(
      generatePlaceholders(
        new Map(),
        [row({ volume_title: 'Renamed' })],
        index('Series', { volume_uuid: 'row', volume_title: 'Vol 1' }),
        folders('Series/Vol 1')
      )
    ).toEqual([]);
  });

  it('gives an installed image-only volume its first OCR, like an archive does', () => {
    const local = row({ mokuro_version: '' });
    generatePlaceholders(files('Series/Vol 1.mokuro'), [local], undefined, folders('Series/Vol 1'));
    expect(enqueueCloudOcrUpgrade).toHaveBeenCalledTimes(1);
    expect(enqueueCloudOcrUpgrade).toHaveBeenCalledWith(local, file('Series/Vol 1.mokuro'));
    // Beside an archive it is asked once, not twice.
    vi.mocked(enqueueCloudOcrUpgrade).mockClear();
    generatePlaceholders(
      files('Series/Vol 1.cbz', 'Series/Vol 1.mokuro'),
      [local],
      undefined,
      folders('Series/Vol 1')
    );
    expect(enqueueCloudOcrUpgrade).toHaveBeenCalledTimes(1);
  });
});

describe('a row whose files are not here', () => {
  const removed = row({ metadata_only: true });
  const join = (
    listed: ReturnType<typeof files>,
    held: ReturnType<typeof folders>,
    volume = removed,
    indexes?: ReturnType<typeof index>
  ) =>
    cloudFieldsForRemovedVolume(
      indexCloudFilesByPath(listed),
      volume,
      indexCoverFilesByArchiveKey(listed),
      undefined,
      indexPageFolders(held, indexes)
    );

  it('streams from its page folder, cover included', () => {
    expect(join(files('Series/Vol 1.jpg'), folders('Series/Vol 1'))).toEqual({
      cloudProvider: 'webdav',
      cloudPageFolder: folder('Series/Vol 1'),
      cloudThumbnailFileId: '/Series/Vol 1.jpg',
      cloudThumbnailPath: 'Series/Vol 1.jpg',
      cloudThumbnailSize: 10,
      cloudThumbnailModifiedTime: '2026-01-01T00:00:00Z'
    });
  });

  it('has both when both are there, and nothing when neither is', () => {
    expect(join(files('Series/Vol 1.cbz'), folders('Series/Vol 1'))).toMatchObject({
      cloudPath: 'Series/Vol 1.cbz',
      cloudPageFolder: { path: 'Series/Vol 1' }
    });
    expect(join(new Map(), folders('Series/Vol 2'))).toBeUndefined();
  });

  it('is found by the folder it streams from, then by its uuid, before its title', () => {
    const held = folders('Series/Vol 1', 'New/One', 'New/Two');
    const indexes = index('New', { volume_uuid: 'row', volume_title: 'One' });
    expect(join(new Map(), held, removed, indexes)?.cloudPageFolder?.path).toBe('New/One');
    const streamed = {
      ...removed,
      stream: { account_scope: 's', provider: 'webdav' as const, path: 'New/Two' }
    };
    expect(join(new Map(), held, streamed, indexes)?.cloudPageFolder?.path).toBe('New/Two');
  });
});
