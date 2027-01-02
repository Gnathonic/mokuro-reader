import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';

const h = vi.hoisted(() => ({ afterRead: async () => {} }));
vi.mock('./volumes-by-series', async (original) => {
  const real = await original<typeof import('./volumes-by-series')>();
  return {
    volumesForFoldedSeriesTitle: async (
      ...args: Parameters<typeof real.volumesForFoldedSeriesTitle>
    ) => {
      const rows = await real.volumesForFoldedSeriesTitle(...args);
      await h.afterRead();
      return rows;
    }
  };
});

import { db } from './db';
import { dropStrandedMetadataOnlyRow } from './stranded-rows';

const row = (volume_uuid: string, extra: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid,
  series_uuid: 's',
  series_title: 'Series',
  volume_title: 'Vol 1',
  mokuro_version: '',
  page_count: 1,
  character_count: 0,
  page_char_counts: [],
  ...extra
});

describe('dropStrandedMetadataOnlyRow while another install runs', () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    await db.volumes.bulkPut([row('new'), row('old', { metadata_only: true })]);
  });

  it('keeps a row that was filled after it was read', async () => {
    h.afterRead = async () => {
      await db.volumes.put(row('old'));
      await db.volume_files.put({ volume_uuid: 'old', files: {} });
    };
    await dropStrandedMetadataOnlyRow('new');
    expect(await db.volumes.get('old')).toEqual(row('old'));
    expect(await db.volume_files.get('old')).toBeDefined();
  });

  it('drops it otherwise', async () => {
    h.afterRead = async () => {};
    await dropStrandedMetadataOnlyRow('new');
    expect(await db.volumes.get('old')).toBeUndefined();
  });
});
