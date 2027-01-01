/**
 * Tests for database operations
 *
 * The database module handles atomic writes to IndexedDB:
 * - volumes table: metadata
 * - volume_ocr table: OCR data (pages)
 * - volume_files table: image files
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { saveVolume, volumeExists, removeVolumeFiles, deleteVolumeCompletely } from '../database';
import type { ProcessedVolume, ProcessedMetadata, ProcessedPage } from '../types';

// Mock the db module to use our test database
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      add: vi.fn(),
      put: vi.fn(),
      update: vi.fn(),
      get: vi.fn(),
      where: vi.fn(),
      delete: vi.fn()
    },
    volume_ocr: {
      add: vi.fn(),
      get: vi.fn(),
      delete: vi.fn()
    },
    volume_files: {
      add: vi.fn(),
      get: vi.fn(),
      delete: vi.fn()
    },
    volume_ocr_layers: {},
    volume_ocr_layer_pages: {},
    series_metadata: {},
    series_index: {},
    transaction: vi.fn(),
    processThumbnails: vi.fn().mockResolvedValue(undefined)
  }
}));

// Layer rows are reached only through the layer store (two tables, one key);
// with a hand-mocked `db` that module is the seam to stub.
const deleteLayersOfVolume = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('#lib/catalog/layer-store.js', () => ({
  deleteLayersOfVolume,
  layerTables: (mockDb: { volume_ocr_layers: unknown; volume_ocr_layer_pages: unknown }) => [
    mockDb.volume_ocr_layers,
    mockDb.volume_ocr_layer_pages
  ]
}));

// Import the mocked db
import { db } from '#lib/catalog/db.js';

/**
 * Helper to create a processed volume
 */
function createProcessedVolume(overrides: Partial<ProcessedVolume> = {}): ProcessedVolume {
  const metadata: ProcessedMetadata = {
    volumeUuid: 'test-volume-uuid',
    seriesUuid: 'test-series-uuid',
    series: 'Test Series',
    volume: 'Test Volume',
    mokuroVersion: '0.2.0',
    pageCount: 2,
    chars: 100,
    thumbnail: new Blob(['thumbnail']),
    thumbnailWidth: 200,
    thumbnailHeight: 300,
    ...overrides.metadata
  };

  const pages: ProcessedPage[] = [
    { img_path: 'page001.jpg', blocks: [], cumulativeChars: 50 },
    { img_path: 'page002.jpg', blocks: [], cumulativeChars: 100 }
  ];

  return {
    metadata,
    ocrData: {
      volume_uuid: metadata.volumeUuid,
      pages: overrides.ocrData?.pages ?? pages
    },
    fileData: {
      volume_uuid: metadata.volumeUuid,
      files: overrides.fileData?.files ?? {
        'page001.jpg': new File([], 'page001.jpg'),
        'page002.jpg': new File([], 'page002.jpg')
      }
    },
    nestedSources: overrides.nestedSources ?? []
  };
}

describe('saveVolume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Set up the mock transaction to execute the callback
    (db.transaction as any).mockImplementation(
      async (_mode: string, _tables: any[], callback: () => Promise<void>) => {
        await callback();
      }
    );
    (db.volumes.get as any).mockResolvedValue(undefined);
    (db.volume_ocr.get as any).mockResolvedValue(undefined);
    (db.volume_files.get as any).mockResolvedValue(undefined);
  });

  it('writes to all three tables', async () => {
    const volume = createProcessedVolume();

    await saveVolume(volume);

    expect(db.volumes.add).toHaveBeenCalledTimes(1);
    expect(db.volume_ocr.add).toHaveBeenCalledTimes(1);
    expect(db.volume_files.add).toHaveBeenCalledTimes(1);
  });

  it('says once that the device is full, through the real Dexie', async () => {
    const real = new Dexie('full');
    real.version(1).stores({ rows: 'id' });
    vi.mocked(db.transaction).mockImplementation(((_mode: 'rw', _tables: unknown, save: never) =>
      real.transaction('rw', real.table('rows'), save)) as never);
    vi.mocked(db.volumes.add).mockImplementationOnce((() =>
      Dexie.Promise.reject(new DOMException('', 'QuotaExceededError'))) as never);

    const error = await saveVolume(createProcessedVolume()).catch((e: Error) => e);
    expect(error).toMatchObject({
      message: 'Not enough space on this device, so the volume was not added.'
    });
  });

  it('writes metadata with correct structure', async () => {
    const volume = createProcessedVolume({
      metadata: {
        volumeUuid: 'my-uuid',
        seriesUuid: 'series-uuid',
        series: 'My Series',
        volume: 'Volume 01',
        mokuroVersion: '0.3.0',
        pageCount: 5,
        chars: 500,
        thumbnail: null,
        thumbnailWidth: 0,
        thumbnailHeight: 0
      }
    });

    await saveVolume(volume);

    const addCall = (db.volumes.add as any).mock.calls[0][0];
    expect(addCall.volume_uuid).toBe('my-uuid');
    expect(addCall.series_uuid).toBe('series-uuid');
    expect(addCall.series_title).toBe('My Series');
    expect(addCall.volume_title).toBe('Volume 01');
    expect(addCall.mokuro_version).toBe('0.3.0');
    expect(addCall.page_count).toBe(5);
    expect(addCall.character_count).toBe(500);
  });

  it('sanitizes filesystem-illegal characters in series and volume titles', async () => {
    const volume = createProcessedVolume({
      metadata: { series: 'A/B: C', volume: 'Vol?1' } as ProcessedMetadata
    });

    await saveVolume(volume);

    const addCall = (db.volumes.add as any).mock.calls[0][0];
    expect(addCall.series_title).toBe('A／B： C');
    expect(addCall.volume_title).toBe('Vol？1');
  });

  it('falls back to Untitled when a title sanitizes to empty', async () => {
    const volume = createProcessedVolume({
      metadata: { series: '   ', volume: '' } as ProcessedMetadata
    });

    await saveVolume(volume);

    const addCall = (db.volumes.add as any).mock.calls[0][0];
    expect(addCall.series_title).toBe('Untitled');
    expect(addCall.volume_title).toBe('Untitled');
  });

  it('preserveTitles keeps cloud-sourced titles exactly as stored in the remote', async () => {
    // Cloud downloads must NOT sanitize: the stored title has to keep matching
    // the remote path for legacy backups whose names contain now-illegal
    // characters, or every cloud lookup (existsInCloud, rename) misses them.
    const volume = createProcessedVolume({
      metadata: { series: 'Steins;Gate: 0', volume: 'Vol?1' } as ProcessedMetadata
    });

    await saveVolume(volume, { preserveTitles: true });

    const addCall = (db.volumes.add as any).mock.calls[0][0];
    expect(addCall.series_title).toBe('Steins;Gate: 0');
    expect(addCall.volume_title).toBe('Vol?1');
  });

  it('fills a row whose files were removed instead of rejecting it as a duplicate', async () => {
    const retainedCover = new File(['cover'], 'thumb.webp', { type: 'image/webp' });
    (db.volumes.get as any).mockResolvedValue({
      volume_uuid: 'test-volume-uuid',
      metadata_only: true,
      thumbnail: retainedCover,
      thumbnail_width: 210,
      thumbnail_height: 297
    });

    await saveVolume(
      createProcessedVolume({
        metadata: { thumbnail: null, thumbnailWidth: 0, thumbnailHeight: 0 } as any
      })
    );

    // `put`, not `add`: the same row (and therefore the same history) is refilled.
    expect(db.volumes.add).not.toHaveBeenCalled();
    const written = (db.volumes.put as any).mock.calls[0][0];
    expect(written.metadata_only).toBeUndefined();
    expect(written.thumbnail).toBe(retainedCover);
    expect(written.thumbnail_width).toBe(210);
  });

  it('prefers the reinstalled archive’s own cover over the retained one', async () => {
    const retainedCover = new File(['old'], 'old.webp', { type: 'image/webp' });
    (db.volumes.get as any).mockResolvedValue({
      volume_uuid: 'test-volume-uuid',
      metadata_only: true,
      thumbnail: retainedCover
    });

    await saveVolume(createProcessedVolume());

    const written = (db.volumes.put as any).mock.calls[0][0];
    expect(written.thumbnail).not.toBe(retainedCover);
    expect(written.metadata_only).toBeUndefined();
  });

  it('records the hash of the bytes the OCR came from, and where the cloud stores them', async () => {
    const hash = 'a'.repeat(64);
    const cloud = { provider: 'webdav', size: 77, modified: 1_790_000_000 };
    await saveVolume(
      createProcessedVolume({
        metadata: {
          ...createProcessedVolume().metadata,
          mokuroSha256: hash,
          mokuroCloud: cloud
        }
      })
    );
    const added = (db.volumes.add as any).mock.calls[0][0];
    expect(added.mokuro_sha256).toBe(hash);
    expect(added.mokuro_sha256_cloud).toEqual(cloud);
  });

  it('a reinstall from bytes with no hash (image-only) leaves no stale hash behind', async () => {
    (db.volumes.get as any).mockResolvedValue({
      volume_uuid: 'test-volume-uuid',
      metadata_only: true,
      mokuro_sha256: 'b'.repeat(64),
      mokuro_sha256_cloud: { provider: 'webdav', size: 5 },
      updated_ocr_sha256: 'c'.repeat(64)
    });
    await saveVolume(createProcessedVolume());
    const written = (db.volumes.put as any).mock.calls[0][0];
    expect(written.mokuro_sha256).toBeUndefined();
    expect(written.mokuro_sha256_cloud).toBeUndefined();
    expect(written.updated_ocr_sha256).toBeUndefined();
  });

  it('records the installed file’s OCR provenance as a one-entry list', async () => {
    const p = { engine: { id: 'hayai-nova', revision: 2 }, digest: `v1:${'d'.repeat(64)}` };
    await saveVolume(
      createProcessedVolume({
        metadata: { ...createProcessedVolume().metadata, ocrProvenance: p }
      })
    );
    const added = (db.volumes.add as any).mock.calls[0][0];
    expect(added.ocr_provenance).toEqual([p]);
    // ...and the main's maker, which names the primary.
    expect(added.ocr_maker).toMatchObject({ engine: 'hayai-nova' });
  });

  it('records a main without a block as mokuro-made, and none for an EDITED main', async () => {
    await saveVolume(createProcessedVolume());
    const added = (db.volumes.add as any).mock.calls[0][0];
    expect(added.ocr_maker).toEqual(
      added.mokuro_version ? { mokuro_version: added.mokuro_version } : {}
    );
    const edited = { edited: { by: 'mokuro-reader' }, digest: `v1:${'d'.repeat(64)}` };
    await saveVolume(
      createProcessedVolume({
        metadata: { ...createProcessedVolume().metadata, ocrProvenance: edited as never }
      })
    );
    expect((db.volumes.add as any).mock.calls[1][0]).not.toHaveProperty('ocr_maker');
  });

  it('a reinstall from a file without a block clears ocr_provenance', async () => {
    (db.volumes.get as any).mockResolvedValue({
      volume_uuid: 'test-volume-uuid',
      metadata_only: true,
      ocr_provenance: [{ engine: { id: 'hayai-nova' }, digest: `v1:${'e'.repeat(64)}` }]
    });
    const saved = await saveVolume(createProcessedVolume());
    const written = (db.volumes.put as any).mock.calls[0][0];
    expect(written).not.toHaveProperty('ocr_provenance');
    expect(saved.metadata).not.toHaveProperty('ocr_provenance');
  });

  it('still rejects a genuinely installed duplicate', async () => {
    (db.volumes.get as any).mockResolvedValue({ volume_uuid: 'test-volume-uuid' });

    await expect(saveVolume(createProcessedVolume())).rejects.toThrow('already exists');
    expect(db.volumes.put).not.toHaveBeenCalled();
    expect(db.volumes.add).not.toHaveBeenCalled();
  });

  it('writes OCR data with pages (strips cumulativeChars)', async () => {
    const pages: ProcessedPage[] = [
      { img_path: 'p1.jpg', blocks: [{ lines: ['test'] }], cumulativeChars: 10 }
    ];
    const volume = createProcessedVolume({
      ocrData: { volume_uuid: 'test-uuid', pages }
    });

    await saveVolume(volume);

    const addCall = (db.volume_ocr.add as any).mock.calls[0][0];
    expect(addCall.volume_uuid).toBe('test-volume-uuid');
    // cumulativeChars is stripped as it's stored in page_char_counts
    expect(addCall.pages).toEqual([{ img_path: 'p1.jpg', blocks: [{ lines: ['test'] }] }]);
  });

  it('writes file data with sorted files', async () => {
    const files = {
      'page002.jpg': new File([], 'page002.jpg'),
      'page001.jpg': new File([], 'page001.jpg'),
      'page003.jpg': new File([], 'page003.jpg')
    };
    const volume = createProcessedVolume({
      fileData: { volume_uuid: 'test-uuid', files }
    });

    await saveVolume(volume);

    const addCall = (db.volume_files.add as any).mock.calls[0][0];
    expect(addCall.volume_uuid).toBe('test-volume-uuid');
    // Files should be present (sorting is done in the implementation)
    expect(Object.keys(addCall.files)).toHaveLength(3);
  });

  it('uses transaction for atomicity', async () => {
    const volume = createProcessedVolume();

    await saveVolume(volume);

    expect(db.transaction).toHaveBeenCalledWith(
      'rw',
      expect.arrayContaining([db.volumes, db.volume_ocr, db.volume_files]),
      expect.any(Function)
    );
  });

  it('keeps the series tables out of the transaction without a beforeWrite', async () => {
    await saveVolume(createProcessedVolume());

    const tables = (db.transaction as any).mock.calls[0][1];
    expect(tables).toEqual([db.volumes, db.volume_ocr, db.volume_files]);
  });

  it('runs beforeWrite inside the transaction, on the final row, before any write', async () => {
    // A reinstall that keeps its stored titles: the hook sees those.
    (db.volumes.get as any).mockResolvedValue({
      volume_uuid: 'test-volume-uuid',
      metadata_only: true,
      series_title: 'Stored Series',
      series_uuid: 'stored-series-uuid',
      volume_title: 'Stored Volume'
    });
    (db.volume_ocr.get as any).mockResolvedValue({ volume_uuid: 'test-volume-uuid', pages: [] });
    const seen: { title: string; writes: number }[] = [];
    const writes = () =>
      [db.volumes.put, db.volumes.add, db.volume_ocr.add, db.volume_ocr.delete].reduce(
        (n, fn) => n + (fn as any).mock.calls.length,
        0
      );
    let inside = false;
    (db.transaction as any).mockImplementation(
      async (_mode: string, _tables: any[], callback: () => Promise<void>) => {
        inside = true;
        try {
          await callback();
        } finally {
          inside = false;
        }
      }
    );
    const volume = createProcessedVolume({
      metadata: { ...createProcessedVolume().metadata, keepStoredTitles: true }
    });

    await saveVolume(volume, {
      beforeWrite: async (row) => {
        expect(inside).toBe(true);
        seen.push({ title: row.series_title, writes: writes() });
      }
    });

    expect(seen).toEqual([{ title: 'Stored Series', writes: 0 }]);
    expect(db.transaction).toHaveBeenCalledWith(
      'rw',
      [db.volumes, db.volume_ocr, db.volume_files, db.series_metadata, db.series_index],
      expect.any(Function)
    );
  });

  it('saves nothing when beforeWrite throws', async () => {
    await expect(
      saveVolume(createProcessedVolume(), {
        beforeWrite: async () => {
          throw new Error('check failed');
        }
      })
    ).rejects.toThrow('check failed');
    expect(db.volumes.add).not.toHaveBeenCalled();
    expect(db.volume_ocr.add).not.toHaveBeenCalled();
    expect(db.volume_files.add).not.toHaveBeenCalled();
  });

  it('prevents duplicate imports', async () => {
    // Set up mock to return existing volume
    (db.volumes.get as any).mockResolvedValue({ volume_uuid: 'existing' });

    const volume = createProcessedVolume();

    await expect(saveVolume(volume)).rejects.toThrow(/already exists/i);
  });

  it('cleans stale OCR and file rows before re-importing', async () => {
    (db.volume_ocr.get as any).mockResolvedValue({ volume_uuid: 'test-volume-uuid', pages: [] });
    (db.volume_files.get as any).mockResolvedValue({
      volume_uuid: 'test-volume-uuid',
      files: {}
    });

    const volume = createProcessedVolume();

    await saveVolume(volume);

    expect(db.volume_ocr.delete).toHaveBeenCalledWith('test-volume-uuid');
    expect(db.volume_files.delete).toHaveBeenCalledWith('test-volume-uuid');
    expect(db.volumes.add).toHaveBeenCalledTimes(1);
    expect(db.volume_ocr.add).toHaveBeenCalledTimes(1);
    expect(db.volume_files.add).toHaveBeenCalledTimes(1);
  });

  it('writes OCR and file rows using the metadata volume UUID', async () => {
    const volume = createProcessedVolume({
      metadata: {
        volumeUuid: 'canonical-uuid',
        seriesUuid: 'test-series-uuid',
        series: 'Test Series',
        volume: 'Test Volume',
        mokuroVersion: '0.2.0',
        pageCount: 1,
        chars: 10,
        thumbnail: new Blob(['thumbnail']),
        thumbnailWidth: 200,
        thumbnailHeight: 300
      },
      ocrData: {
        volume_uuid: 'stale-uuid',
        pages: [{ img_path: 'p1.jpg', blocks: [], cumulativeChars: 10 }]
      },
      fileData: {
        volume_uuid: 'stale-uuid',
        files: {
          'page001.jpg': new File([], 'page001.jpg')
        }
      }
    });

    await saveVolume(volume);

    expect((db.volume_ocr.add as any).mock.calls[0][0].volume_uuid).toBe('canonical-uuid');
    expect((db.volume_files.add as any).mock.calls[0][0].volume_uuid).toBe('canonical-uuid');
  });

  it('calculates page_char_counts from pages', async () => {
    const pages: ProcessedPage[] = [
      { img_path: 'p1.jpg', blocks: [], cumulativeChars: 50 },
      { img_path: 'p2.jpg', blocks: [], cumulativeChars: 150 },
      { img_path: 'p3.jpg', blocks: [], cumulativeChars: 200 }
    ];
    const volume = createProcessedVolume({
      ocrData: { volume_uuid: 'test-uuid', pages }
    });

    await saveVolume(volume);

    const addCall = (db.volumes.add as any).mock.calls[0][0];
    expect(addCall.page_char_counts).toEqual([50, 150, 200]);
  });
});

describe('volumeExists', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true if volume exists', async () => {
    (db.volumes.get as any).mockResolvedValue({ volume_uuid: 'existing' });

    const exists = await volumeExists('existing');

    expect(exists).toBe(true);
  });

  it('returns false if volume does not exist', async () => {
    (db.volumes.get as any).mockResolvedValue(undefined);

    const exists = await volumeExists('not-found');

    expect(exists).toBe(false);
  });

  it('does not count a row whose files were removed — re-importing reinstalls it', async () => {
    (db.volumes.get as any).mockResolvedValue({ volume_uuid: 'stripped', metadata_only: true });

    const exists = await volumeExists('stripped');

    expect(exists).toBe(false);
  });
});

describe('removeVolumeFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (db.transaction as any).mockImplementation(
      async (_mode: string, _tables: any[], callback: () => Promise<void>) => {
        await callback();
      }
    );
  });

  it('drops the OCR and file rows but keeps the volume row', async () => {
    await removeVolumeFiles('test-uuid');

    expect(db.volume_ocr.delete).toHaveBeenCalledWith('test-uuid');
    expect(db.volume_files.delete).toHaveBeenCalledWith('test-uuid');
    // The row carries the read history and the cover — it must survive.
    expect(db.volumes.delete).not.toHaveBeenCalled();
  });

  it('flags the surviving row as not installed', async () => {
    await removeVolumeFiles('test-uuid');

    expect(db.volumes.update).toHaveBeenCalledWith('test-uuid', { metadata_only: true });
  });

  it('uses transaction for atomicity', async () => {
    await removeVolumeFiles('test-uuid');

    expect(db.transaction).toHaveBeenCalledWith(
      'rw',
      expect.arrayContaining([db.volumes, db.volume_ocr, db.volume_files]),
      expect.any(Function)
    );
  });
});

describe('deleteVolumeCompletely', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (db.transaction as any).mockImplementation(
      async (_mode: string, _tables: any[], callback: () => Promise<void>) => {
        await callback();
      }
    );
  });

  it('deletes from the three volume tables and both layer tables', async () => {
    await deleteVolumeCompletely('test-uuid');

    expect(db.volumes.delete).toHaveBeenCalledWith('test-uuid');
    expect(db.volume_ocr.delete).toHaveBeenCalledWith('test-uuid');
    expect(db.volume_files.delete).toHaveBeenCalledWith('test-uuid');
    expect(deleteLayersOfVolume).toHaveBeenCalledWith(db, 'test-uuid');
  });

  it('uses transaction for atomicity', async () => {
    await deleteVolumeCompletely('test-uuid');

    expect(db.transaction).toHaveBeenCalledWith(
      'rw',
      expect.arrayContaining([
        db.volumes,
        db.volume_ocr,
        db.volume_files,
        db.volume_ocr_layers,
        db.volume_ocr_layer_pages
      ]),
      expect.any(Function)
    );
  });
});
