import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commitLocalSeriesRename,
  executeRenameSeries,
  generateRenameSeriesPreview
} from './series-rename';

vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      where: vi.fn(),
      update: vi.fn()
    },
    transaction: vi.fn(async (_mode: string, _tables: unknown[], callback: () => Promise<void>) => {
      await callback();
    })
  }
}));

vi.mock('#lib/settings/volume-data.js', () => ({
  volumes: {
    subscribe: vi.fn()
  },
  updateVolumeSeriesTitle: vi.fn()
}));

vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: {
    renameSeries: vi.fn()
  }
}));

vi.mock('svelte/store', () => ({
  get: vi.fn()
}));

const moveSeriesMetadataKey = vi.fn();
vi.mock('#lib/metadata/store.js', () => ({
  moveSeriesMetadataKey: (...args: unknown[]) => moveSeriesMetadataKey(...args)
}));

const moveSeriesReadingStateKey = vi.fn();
vi.mock('#lib/settings/series-data.js', () => ({
  moveSeriesReadingStateKey: (...args: unknown[]) => moveSeriesReadingStateKey(...args)
}));

describe('Series rename cloud propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('includes matching local storage rows in the preview', async () => {
    const { db } = await import('#lib/catalog/db.js');
    const { get } = await import('svelte/store');

    vi.mocked(db.volumes.where).mockReturnValue({
      toArray: vi.fn().mockResolvedValue([
        {
          volume_uuid: 'vol-1',
          series_uuid: 'series-1',
          series_title: 'Old Series'
        }
      ])
    } as any);
    vi.mocked(get).mockReturnValue({
      'vol-1': {
        series_uuid: 'series-1',
        series_title: 'Old Series'
      },
      'vol-2': {
        series_uuid: 'series-2',
        series_title: 'Other Series'
      }
    });

    const preview = await generateRenameSeriesPreview('Old Series', 'New Series', 'series-1');

    expect(preview.indexedDbChanges).toHaveLength(1);
    expect(preview.localStorageChanges).toEqual([
      {
        volumeUuid: 'vol-1',
        field: 'series_title',
        oldValue: 'Old Series',
        newValue: 'New Series'
      }
    ]);
  });

  it('renames the cloud series before updating local metadata', async () => {
    const { db } = await import('#lib/catalog/db.js');
    const { get } = await import('svelte/store');
    const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');
    const { updateVolumeSeriesTitle } = await import('#lib/settings/volume-data.js');

    vi.mocked(db.volumes.where).mockReturnValue({
      toArray: vi.fn().mockResolvedValue([
        {
          volume_uuid: 'vol-1',
          volume_title: 'Volume 1',
          series_uuid: 'series-1',
          series_title: 'Old Series'
        }
      ])
    } as any);
    vi.mocked(get).mockReturnValue({
      'vol-1': {
        series_uuid: 'series-1',
        series_title: 'Old Series'
      }
    });
    vi.mocked(unifiedCloudManager.renameSeries).mockResolvedValue({
      changed: 3,
      renamedVolumeUuids: ['vol-1'],
      failures: []
    });

    const result = await executeRenameSeries('Old Series', 'New Series', 'series-1');

    // Passes the volume list so each .mokuro's series title can be regenerated.
    expect(unifiedCloudManager.renameSeries).toHaveBeenCalledWith('Old Series', 'New Series', [
      { volumeUuid: 'vol-1', volumeTitle: 'Volume 1' }
    ]);
    expect(db.volumes.update).toHaveBeenCalledWith('vol-1', { series_title: 'New Series' });
    expect(updateVolumeSeriesTitle).toHaveBeenCalledWith('vol-1', 'New Series');
    expect(result).toEqual({ finalTitle: 'New Series', renamedCount: 1, failures: [] });
  });

  it('commits ONLY the volumes whose cloud rename succeeded, and reports the rest', async () => {
    const { db } = await import('#lib/catalog/db.js');
    const { get } = await import('svelte/store');
    const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');
    const { updateVolumeSeriesTitle } = await import('#lib/settings/volume-data.js');

    vi.mocked(db.volumes.where).mockReturnValue({
      toArray: vi.fn().mockResolvedValue([
        {
          volume_uuid: 'vol-1',
          volume_title: 'Volume 1',
          series_uuid: 'series-1',
          series_title: 'Old Series'
        },
        {
          volume_uuid: 'vol-2',
          volume_title: 'Volume 2',
          series_uuid: 'series-1',
          series_title: 'Old Series'
        }
      ])
    } as any);
    vi.mocked(get).mockReturnValue({
      'vol-1': { series_uuid: 'series-1', series_title: 'Old Series' },
      'vol-2': { series_uuid: 'series-1', series_title: 'Old Series' }
    });
    vi.mocked(unifiedCloudManager.renameSeries).mockResolvedValue({
      changed: 3,
      renamedVolumeUuids: ['vol-2'],
      failures: [{ volumeUuid: 'vol-1', volumeTitle: 'Volume 1', error: new Error('network') }]
    });

    const result = await executeRenameSeries('Old Series', 'New Series', 'series-1');

    // vol-1's cloud rename failed → it keeps the old title locally too.
    expect(db.volumes.update).toHaveBeenCalledTimes(1);
    expect(db.volumes.update).toHaveBeenCalledWith('vol-2', { series_title: 'New Series' });
    expect(updateVolumeSeriesTitle).toHaveBeenCalledTimes(1);
    expect(updateVolumeSeriesTitle).toHaveBeenCalledWith('vol-2', 'New Series');
    expect(result.renamedCount).toBe(1);
    // The reason travels with the failure: some of them ("not on this device")
    // cannot be fixed by the retry the UI otherwise suggests.
    expect(result.failures).toEqual([
      { volumeUuid: 'vol-1', volumeTitle: 'Volume 1', reason: 'network' }
    ]);
  });

  it('sanitizes the new series title before cloud rename and DB write', async () => {
    const { db } = await import('#lib/catalog/db.js');
    const { get } = await import('svelte/store');
    const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');

    vi.mocked(db.volumes.where).mockReturnValue({
      toArray: vi.fn().mockResolvedValue([
        {
          volume_uuid: 'vol-1',
          volume_title: 'Volume 1',
          series_uuid: 'series-1',
          series_title: 'Old Series'
        }
      ])
    } as any);
    vi.mocked(get).mockReturnValue({
      'vol-1': { series_uuid: 'series-1', series_title: 'Old Series' }
    });
    vi.mocked(unifiedCloudManager.renameSeries).mockResolvedValue({
      changed: 3,
      renamedVolumeUuids: ['vol-1'],
      failures: []
    });

    const result = await executeRenameSeries('Old Series', 'New/Series', 'series-1');

    expect(unifiedCloudManager.renameSeries).toHaveBeenCalledWith('Old Series', 'New／Series', [
      { volumeUuid: 'vol-1', volumeTitle: 'Volume 1' }
    ]);
    expect(db.volumes.update).toHaveBeenCalledWith('vol-1', { series_title: 'New／Series' });
    expect(result.finalTitle).toBe('New／Series');
  });

  it('throws when the new title sanitizes to empty', async () => {
    const { db } = await import('#lib/catalog/db.js');
    vi.mocked(db.volumes.where).mockReturnValue({
      toArray: vi.fn().mockResolvedValue([])
    } as any);

    await expect(executeRenameSeries('Old Series', '', 'series-1')).rejects.toThrow();
  });

  it.each(['PAGE_FOLDER', 'LISTING_FAILED'])(
    'a refusal over a page folder (%s) keeps its own words and changes nothing here',
    async (code) => {
      const { db } = await import('#lib/catalog/db.js');
      const { get } = await import('svelte/store');
      const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');
      const { ProviderError } = await import('#lib/util/sync/provider-interface.js');
      const row = { volume_uuid: 'vol-1', series_uuid: 's', series_title: 'Old Series' };
      vi.mocked(db.volumes.where).mockReturnValue({
        toArray: vi.fn().mockResolvedValue([{ ...row, volume_title: 'V1' }])
      } as any);
      vi.mocked(get).mockReturnValue({});
      vi.mocked(unifiedCloudManager.renameSeries).mockRejectedValueOnce(
        new ProviderError('Said for the user.', 'webdav', code)
      );
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(executeRenameSeries('Old Series', 'New Series')).rejects.toThrow(
        'Said for the user.'
      );
      expect(db.volumes.update).not.toHaveBeenCalled();
      vi.mocked(console.error).mockRestore();
    }
  );

  it('moves the series metadata record to the new title after a successful rename', async () => {
    const { db } = await import('#lib/catalog/db.js');
    const { get } = await import('svelte/store');
    const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');
    vi.mocked(db.volumes.where).mockReturnValue({
      toArray: vi.fn().mockResolvedValue([
        {
          volume_uuid: 'vol-1',
          series_uuid: 'series-1',
          series_title: 'Old Series',
          volume_title: 'V1'
        }
      ])
    } as any);
    vi.mocked(get).mockReturnValue({});
    vi.mocked(unifiedCloudManager.renameSeries).mockResolvedValue({
      renamedVolumeUuids: ['vol-1'],
      failures: []
    } as any);

    await executeRenameSeries('Old Series', 'New Series');
    expect(moveSeriesMetadataKey).toHaveBeenCalledWith('Old Series', 'New Series');
    // The reading state is keyed the same way and has to follow the same rename,
    // or "Read N times" and the AniList bookkeeping stay behind on the old key.
    expect(moveSeriesReadingStateKey).toHaveBeenCalledWith('Old Series', 'New Series');
  });
});

describe('commitLocalSeriesRename — the local half, shared with cloud spelling adoption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('moves the rows, their stats, the series metadata and the reading state', async () => {
    const { db } = await import('#lib/catalog/db.js');
    const { updateVolumeSeriesTitle } = await import('#lib/settings/volume-data.js');
    const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');

    await commitLocalSeriesRename('one piece', 'One Piece', ['vol-1', 'vol-2'], ['vol-1', 'gone']);

    expect(db.volumes.update).toHaveBeenCalledTimes(2);
    expect(db.volumes.update).toHaveBeenCalledWith('vol-1', { series_title: 'One Piece' });
    expect(db.volumes.update).toHaveBeenCalledWith('vol-2', { series_title: 'One Piece' });
    expect(vi.mocked(updateVolumeSeriesTitle).mock.calls).toEqual([
      ['vol-1', 'One Piece'],
      ['gone', 'One Piece']
    ]);
    expect(moveSeriesMetadataKey).toHaveBeenCalledWith('one piece', 'One Piece');
    expect(moveSeriesReadingStateKey).toHaveBeenCalledWith('one piece', 'One Piece');
    // Local only: nothing in the cloud moves.
    expect(unifiedCloudManager.renameSeries).not.toHaveBeenCalled();
  });

  it('leaves the series keys alone when no row moved', async () => {
    await commitLocalSeriesRename('Old', 'New', [], ['stats-only']);
    expect(moveSeriesMetadataKey).not.toHaveBeenCalled();
    expect(moveSeriesReadingStateKey).not.toHaveBeenCalled();
  });
});
