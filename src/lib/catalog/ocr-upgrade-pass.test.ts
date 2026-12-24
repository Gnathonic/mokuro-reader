import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';

/**
 * The automatic OCR upgrade, end to end over the app's REAL schema: a cached
 * `series.json` names a `mokuro_sha256` per volume, the listing shows the
 * primary sidecars, and `requestOcrUpgradePass` decides per installed volume
 * (equal / different / absent-baseline), downloads at most 4 at a time, and
 * writes through `applyCloudPrimaryOcr`.
 */

vi.mock('#lib/catalog/db.js', async () => {
  const { default: Dexie } = await import('dexie');
  const { declareMokuroSchema } = await import('#lib/catalog/db-schema.js');
  const db: any = new Dexie('ocr-upgrade-pass-test');
  declareMokuroSchema(db);
  return { db };
});
vi.mock('#lib/catalog/thumbnails.js', () => ({ generateThumbnail: vi.fn() }));

const cloud = vi.hoisted(() => {
  const state = {
    bodies: new Map<string, string>(),
    files: [] as Array<{
      provider: string;
      fileId: string;
      path: string;
      modifiedTime: string;
      size: number;
    }>,
    /** Downloads in flight right now, and the most seen at once. */
    inFlight: 0,
    peak: 0,
    /** Resolves pending downloads when a test holds them. */
    gate: null as Promise<void> | null,
    failNext: 0
  };
  const downloadFile = vi.fn(async (file: { path: string }) => {
    state.inFlight++;
    state.peak = Math.max(state.peak, state.inFlight);
    try {
      if (state.gate) await state.gate;
      if (state.failNext > 0) {
        state.failNext--;
        throw new Error('network down');
      }
      const body = state.bodies.get(file.path);
      if (body === undefined) throw new Error(`404 ${file.path}`);
      return new Blob([body]);
    } finally {
      state.inFlight--;
    }
  });
  const provider = { type: 'webdav', downloadFile };
  return { state, provider, downloadFile };
});

vi.mock('#lib/util/sync/provider-manager.js', () => ({
  providerManager: { getActiveProvider: () => cloud.provider }
}));
// The real unified-cloud-manager reads this listing: which folder is a row's own is its answer.
vi.mock('#lib/util/sync/cache-manager.js', async () => {
  const { writable } = await import('svelte/store');
  const getAllFiles = () => [...cloud.state.files];
  return {
    cacheManager: {
      getCache: () => ({ getAllFiles }),
      getAllFiles,
      getBySeries: (title: string) =>
        cloud.state.files.filter((file) => file.path.startsWith(`${title}/`)),
      revision: () => null,
      allFiles: writable(new Map())
    }
  };
});
const showSnackbar = vi.hoisted(() => vi.fn());
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar }));

import { db } from '#lib/catalog/db.js';
import { currentView } from '#lib/util/hash-router.js';
import { getLayerMeta, getLayerPages, putLayerWithPages } from './layer-store';
import { sha256Hex } from './mokuro-hash';
import { contentDigest } from './ocr-provenance';
import { putSeriesIndex } from '#lib/metadata/series-index.js';
import { normalizeSeriesKey } from '#lib/metadata/series-key.js';
import type { SeriesFileVolume } from '#lib/metadata/series-file.js';
import type { Page, VolumeMetadata } from '#lib/types/index.js';
import {
  MAX_CONCURRENT_OCR_DOWNLOADS,
  _lastOcrUpgradeResultForTests,
  _resetOcrUpgradePassForTests,
  requestOcrUpgradePass
} from './ocr-upgrade-pass';
import {
  UPDATED_OCR_LAYER_ID,
  attestationOfListedFile,
  isUntouchedUpgradeLayer,
  upgradeOcrFromSidecarBlob
} from './cloud-ocr-upgrade';
import { buildPrimaryMokuroMetadata } from '#lib/util/mokuro-metadata.js';
import { primaryLayerName } from '#lib/reader/edit/ocr-label.js';

const SERIES = 'Cloud Series';

function page(img_path: string, text: string): Page {
  return {
    version: '0.2.1',
    img_width: 400,
    img_height: 600,
    img_path,
    blocks: [{ box: [250, 50, 310, 250], vertical: true, font_size: 30, lines: [text] } as never]
  };
}

/** A `.mokuro` whose pages carry these texts (image names `001.png`, `002.png`, …). */
function mokuro(texts: string[], uuid = 'vol-1', version = '0.2.1'): string {
  return JSON.stringify({
    version,
    title: SERIES,
    title_uuid: 'series-uuid',
    volume: 'Vol 1',
    volume_uuid: uuid,
    pages: texts.map((t, i) => page(`${String(i + 1).padStart(3, '0')}.png`, t)),
    chars: 0
  });
}

async function hashOf(body: string): Promise<string> {
  return (await sha256Hex(new Blob([body])))!;
}

/** An installed volume whose local pages carry these texts, under its OWN image names. */
async function installVolume(
  texts: string[],
  partial: Partial<VolumeMetadata> = {}
): Promise<VolumeMetadata> {
  const row: VolumeMetadata = {
    volume_uuid: 'vol-1',
    series_uuid: 'series-uuid',
    series_title: SERIES,
    volume_title: 'Vol 1',
    mokuro_version: '0.2.1',
    page_count: texts.length,
    character_count: texts.length,
    page_char_counts: texts.map((_, i) => i + 1),
    ...partial
  };
  await db.volumes.put(row);
  await db.volume_ocr.put({
    volume_uuid: row.volume_uuid,
    pages: texts.map((t, i) => page(`Vol 1/${String(i + 1).padStart(3, '0')}.jpg`, t))
  });
  return row;
}

/** The cloud folder: an archive + primary sidecar per volume title. */
function listSidecar(volumeTitle: string, body: string, opts: { gz?: boolean } = {}) {
  const path = `${SERIES}/${volumeTitle}.mokuro${opts.gz ? '.gz' : ''}`;
  cloud.state.bodies.set(path, body);
  cloud.state.files.push(
    {
      provider: 'webdav',
      fileId: `${volumeTitle}.cbz`,
      path: `${SERIES}/${volumeTitle}.cbz`,
      modifiedTime: '2026-09-30T10:00:00.000Z',
      size: 1000
    },
    {
      provider: 'webdav',
      fileId: path,
      path,
      modifiedTime: '2026-09-30T10:00:00.000Z',
      size: new TextEncoder().encode(body).length
    }
  );
}

async function cacheIndex(entries: Array<Partial<SeriesFileVolume>>): Promise<void> {
  await putSeriesIndex({
    series_key: 'cloud series',
    series_title: SERIES,
    file: {
      version: 2,
      series_title: SERIES,
      external_ids: {},
      titles: {},
      synonyms: [],
      updated_at: '1970-01-01T00:00:00.000Z',
      volumes: entries.map((e) => ({
        volume_uuid: 'vol-1',
        volume_title: 'Vol 1',
        page_count: 2,
        character_count: 2,
        mokuro_version: '0.2.1',
        ...e
      }))
    },
    source: {
      provider: 'webdav',
      path: `${SERIES}/series.json`,
      size: 10,
      modifiedTime: '2026-09-30T10:00:00.000Z'
    },
    fetched_at: '2026-09-30T10:00:00.000Z'
  });
}

async function pass(): Promise<void> {
  await requestOcrUpgradePass('webdav', [{ title: SERIES }]);
}

async function primaryTexts(uuid = 'vol-1'): Promise<string[]> {
  const ocr = await db.volume_ocr.get(uuid);
  return ocr!.pages.map((p) => p.blocks.map((b) => b.lines.join('')).join(''));
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  _resetOcrUpgradePassForTests();
  cloud.state.bodies.clear();
  cloud.state.files = [];
  cloud.state.inFlight = 0;
  cloud.state.peak = 0;
  cloud.state.gate = null;
  cloud.state.failNext = 0;
  currentView.set({ type: 'catalog' } as never);
  await Promise.all([
    db.volumes.clear(),
    db.volume_ocr.clear(),
    db.series_index.clear(),
    db.volume_ocr_layers.clear(),
    db.volume_ocr_layer_pages.clear()
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the OCR upgrade pass', () => {
  it('does nothing — not even a download — when no index entry carries a hash', async () => {
    await installVolume(['あ', 'い']);
    listSidecar('Vol 1', mokuro(['か', 'き']));
    await cacheIndex([{}]);

    await pass();

    expect(cloud.downloadFile).not.toHaveBeenCalled();
    expect(await primaryTexts()).toEqual(['あ', 'い']);
    expect(showSnackbar).not.toHaveBeenCalled();
  });

  it.each([
    ['STRASSE', 'Straße'],
    ['ガンダム'.normalize('NFD'), 'ガンダム'.normalize('NFC')]
  ])('upgrades a local row spelled unlike its folder (%s, %s)', async (folder, local) => {
    const body = mokuro(['か', 'き']);
    await installVolume(['あ', 'い'], { series_title: local });
    listSidecar('Vol 1', body);
    for (const file of cloud.state.files) file.path = file.path.replace(SERIES, folder);
    cloud.state.bodies.set(`${folder}/Vol 1.mokuro`, body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);
    const record = (await db.series_index.toArray())[0];
    await putSeriesIndex({
      ...record,
      series_key: normalizeSeriesKey(folder),
      series_title: folder
    });

    await requestOcrUpgradePass('webdav', [{ title: folder }]);

    expect(await primaryTexts()).toEqual(['か', 'き']);
  });

  describe('two folders of one fold (a store that holds both)', () => {
    /** Each folder's own `Vol 1.mokuro` and `series.json`; the volume installed from `from`. */
    async function twoFolders(folders: [string, string], local: string, from: string) {
      const bodies = new Map(folders.map((f, i) => [f, mokuro([`${i}か`, `${i}き`], `uuid-${i}`)]));
      for (const [folder, body] of bodies) {
        const path = `${folder}/Vol 1.mokuro`;
        cloud.state.bodies.set(path, body);
        cloud.state.files.push({
          provider: 'webdav',
          fileId: path,
          path,
          modifiedTime: '2026-09-30T10:00:00.000Z',
          size: new TextEncoder().encode(body).length
        });
        await cacheIndex([{ volume_uuid: 'server', mokuro_sha256: await hashOf(body) }]);
        const record = (await db.series_index.get('cloud series'))!;
        await db.series_index.delete('cloud series');
        await putSeriesIndex({
          ...record,
          series_key: normalizeSeriesKey(folder),
          series_title: folder,
          file: { ...record.file, series_title: folder }
        });
      }
      const text = [0, 1].map((n) => `${folders.indexOf(from)}${'かき'[n]}`);
      await installVolume(text, {
        series_title: local,
        mokuro_sha256: await hashOf(bodies.get(from)!)
      });
      return text;
    }

    const PAIRS: Array<[string, string]> = [
      ['STRASSE', 'Straße'],
      ['ガンダム'.normalize('NFD'), 'ガンダム'.normalize('NFC')]
    ];
    const cases = PAIRS.flatMap(([a, b]) => [
      { folders: [a, b] as [string, string], own: a },
      { folders: [a, b] as [string, string], own: b }
    ]);

    it.each(cases)('$own keeps the OCR of its own folder, pass after pass', async (c) => {
      const text = await twoFolders(c.folders, c.own, c.own);
      const seen: string[][] = [];
      for (let i = 0; i < 4; i++) {
        await requestOcrUpgradePass(
          'webdav',
          c.folders.map((title) => ({ title }))
        );
        seen.push(await primaryTexts());
      }
      expect(seen).toEqual([text, text, text, text]);
      expect(cloud.downloadFile).not.toHaveBeenCalled();
    });

    it.each(cases)('$own takes new OCR of its own folder, asked for the other first', async (c) => {
      await twoFolders(c.folders, c.own, c.own);
      await db.volumes.update('vol-1', { mokuro_sha256: 'f'.repeat(64) });
      const other = c.folders.find((folder) => folder !== c.own)!;
      await requestOcrUpgradePass('webdav', [{ title: other }]);
      expect(cloud.downloadFile).not.toHaveBeenCalled();
      await requestOcrUpgradePass('webdav', [{ title: c.own }]);
      expect(cloud.downloadFile.mock.calls.map(([file]) => file.path)).toEqual([
        `${c.own}/Vol 1.mokuro`
      ]);
    });

    it('a folder the cache does not list yet, handed over with its files, is still taken', async () => {
      await twoFolders(['STRASSE', 'Straße'], 'Straße', 'Straße');
      const files = cloud.state.files.filter((file) => file.path.startsWith('STRASSE/'));
      cloud.state.files = [];
      await requestOcrUpgradePass('webdav', [{ title: 'STRASSE', files: files as never }]);
      expect(await primaryTexts()).toEqual(['0か', '0き']);
    });

    it('spelled like neither, a volume has the folder its backups go to', async () => {
      const folders: [string, string] = ['STRASSE', 'Straße'];
      const { unifiedCloudManager } = await import('#lib/util/sync/unified-cloud-manager.js');
      const text = await twoFolders(folders, 'straße', 'STRASSE');
      expect(unifiedCloudManager.resolveCloudFolderTitle('straße')).toBe('STRASSE');
      for (let i = 0; i < 4; i++) {
        await requestOcrUpgradePass(
          'webdav',
          folders.map((title) => ({ title }))
        );
        expect(await primaryTexts()).toEqual(text);
      }
      expect(cloud.downloadFile).not.toHaveBeenCalled();
    });
  });

  it('does nothing when the published hash is the one the volume was installed from', async () => {
    const body = mokuro(['か', 'き']);
    const hash = await hashOf(body);
    await installVolume(['あ', 'い'], { mokuro_sha256: hash });
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: hash }]);

    await pass();

    expect(cloud.downloadFile).not.toHaveBeenCalled();
    expect(await primaryTexts()).toEqual(['あ', 'い']);
  });

  it('upgrades an unedited volume whose hash differs: pages, counts, version, hash — uuid kept', async () => {
    const body = mokuro(['かき', 'くけこ'], 'vol-1', '0.3.0');
    const hash = await hashOf(body);
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: hash }]);

    await pass();

    expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    expect(await primaryTexts()).toEqual(['かき', 'くけこ']);
    const ocr = await db.volume_ocr.get('vol-1');
    // The volume's OWN image names, not the sidecar's.
    expect(ocr!.pages.map((p) => p.img_path)).toEqual(['Vol 1/001.jpg', 'Vol 1/002.jpg']);
    const row = (await db.volumes.get('vol-1'))!;
    expect(row).toMatchObject({
      volume_uuid: 'vol-1',
      mokuro_version: '0.3.0',
      page_count: 2,
      character_count: 5,
      page_char_counts: [2, 5],
      mokuro_sha256: hash,
      mokuro_sha256_cloud: {
        provider: 'webdav',
        size: new TextEncoder().encode(body).length,
        modified: Date.parse('2026-09-30T10:00:00.000Z') / 1000
      }
    });
    expect(_lastOcrUpgradeResultForTests()).toMatchObject({ upgraded: 1 });
    expect(showSnackbar).toHaveBeenCalledTimes(1);
    expect(showSnackbar.mock.calls[0][0]).toBe('Updated OCR for 1 volume');

    // Converged: the next pass downloads nothing.
    await pass();
    expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('a server re-OCR under a NEW uuid is matched by title, and the local uuid is kept', async () => {
    const body = mokuro(['新', 'しい'], 'server-new-uuid');
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    listSidecar('Vol 1', body);
    await cacheIndex([{ volume_uuid: 'server-new-uuid', mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(await db.volumes.get('server-new-uuid')).toBeUndefined();
    expect(await primaryTexts('vol-1')).toEqual(['新', 'しい']);
  });

  describe('a volume installed before hashes existed (no local hash): the one-time baseline', () => {
    it('same pages under other bytes → only the hash is recorded, and no notice', async () => {
      await installVolume(['あ', 'い']);
      // Same OCR, different serialization (key order, image names, spacing).
      const body = JSON.stringify(JSON.parse(mokuro(['あ', 'い'])), null, 2);
      const hash = await hashOf(body);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: hash }]);
      const before = await db.volumes.get('vol-1');

      await pass();

      const row = (await db.volumes.get('vol-1'))!;
      expect(row.mokuro_sha256).toBe(hash);
      expect(row.page_char_counts).toEqual(before!.page_char_counts);
      expect(await primaryTexts()).toEqual(['あ', 'い']);
      expect(_lastOcrUpgradeResultForTests()).toMatchObject({ recorded: 1, upgraded: 0 });
      expect(showSnackbar).not.toHaveBeenCalled();

      await pass();
      expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    });

    it('different pages → it is an upgrade', async () => {
      await installVolume(['あ', 'い']);
      const body = mokuro(['か', 'き']);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();

      expect(await primaryTexts()).toEqual(['か', 'き']);
    });
  });

  it('skips a sidecar with another page count (a different archive) and does not re-fetch it', async () => {
    await installVolume(['あ', 'い']);
    const body = mokuro(['か', 'き', 'く']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();
    await pass();

    expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    expect(await primaryTexts()).toEqual(['あ', 'い']);
    expect((await db.volumes.get('vol-1'))!.mokuro_sha256).toBeUndefined();
  });

  it('reads the primary sidecar only — never a layer file — preferring .mokuro over .mokuro.gz', async () => {
    const body = mokuro(['か', 'き']);
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    listSidecar('Vol 1', body);
    // A layer file and a stray gz twin beside it.
    cloud.state.files.push({
      provider: 'webdav',
      fileId: 'layer',
      path: `${SERIES}/Vol 1.paddle-manga.mokuro`,
      modifiedTime: '2026-09-30T10:00:00.000Z',
      size: 5
    });
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(cloud.downloadFile.mock.calls.map((c) => (c[0] as { path: string }).path)).toEqual([
      `${SERIES}/Vol 1.mokuro`
    ]);
  });

  it('leaves metadata-only and placeholder rows alone (installed rows only)', async () => {
    const body = mokuro(['か', 'き']);
    await installVolume(['あ', 'い'], { metadata_only: true });
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(cloud.downloadFile).not.toHaveBeenCalled();
  });

  describe('a volume whose OCR the user edited', () => {
    it('keeps the edited primary and files the server OCR as the updated-ocr layer', async () => {
      await installVolume(['なおした', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        ocr_edited_at: '2026-09-01T00:00:00.000Z'
      });
      const body = mokuro(['か', 'き']);
      const hash = await hashOf(body);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: hash }]);

      await pass();

      expect(await primaryTexts()).toEqual(['なおした', 'い']);
      const layer = await getLayerMeta(db, 'vol-1', UPDATED_OCR_LAYER_ID);
      // Named by what made the cloud's file: mokuro 0.2.1 here (no ocr_engine).
      expect(layer).toMatchObject({
        kind: 'ocr',
        name: 'mokuro 0.2.1',
        mokuro_version: '0.2.1',
        source_sha256: hash
      });
      expect(isUntouchedUpgradeLayer(layer)).toBe(true);
      const pages = (await getLayerPages(db, 'vol-1', UPDATED_OCR_LAYER_ID))!;
      expect(pages.map((p) => p.blocks[0].lines[0])).toEqual(['か', 'き']);
      expect(pages.map((p) => p.img_path)).toEqual(['Vol 1/001.jpg', 'Vol 1/002.jpg']);
      const row = (await db.volumes.get('vol-1'))!;
      // The base revision is unchanged: the primary is still the old file + edits.
      expect(row.mokuro_sha256).toBe('f'.repeat(64));
      expect(row.updated_ocr_sha256).toBe(hash);
      expect(showSnackbar.mock.calls[0][0]).toMatch(/edited volume/);

      // Not refiled by the next listing.
      await pass();
      expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    });

    it('a still newer server OCR REPLACES the untouched layer instead of adding one', async () => {
      await installVolume(['なおした', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        ocr_edited_at: '2026-09-01T00:00:00.000Z'
      });
      const first = mokuro(['か', 'き']);
      listSidecar('Vol 1', first);
      await cacheIndex([{ mokuro_sha256: await hashOf(first) }]);
      await pass();

      const second = mokuro(['さ', 'し']);
      cloud.state.files = [];
      listSidecar('Vol 1', second);
      await cacheIndex([{ mokuro_sha256: await hashOf(second) }]);
      await pass();

      const layers = await db.volume_ocr_layers.where('volume_uuid').equals('vol-1').toArray();
      expect(layers.map((l) => l.layer_id)).toEqual([UPDATED_OCR_LAYER_ID]);
      const pages = (await getLayerPages(db, 'vol-1', UPDATED_OCR_LAYER_ID))!;
      expect(pages.map((p) => p.blocks[0].lines[0])).toEqual(['さ', 'し']);
      expect(layers[0].source_sha256).toBe(await hashOf(second));
    });

    it('an updated-ocr layer the user edited is theirs: left alone, file remembered', async () => {
      await installVolume(['なおした', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        ocr_edited_at: '2026-09-01T00:00:00.000Z'
      });
      await putLayerWithPages(db, {
        volume_uuid: 'vol-1',
        layer_id: UPDATED_OCR_LAYER_ID,
        name: 'Updated OCR',
        kind: 'ocr',
        created_at: 't0',
        updated_at: 't2', // edited after the upgrade wrote it at t1
        source_sha256: 'e'.repeat(64),
        source_at: 't1',
        pages: [page('Vol 1/001.jpg', '私の'), page('Vol 1/002.jpg', '編集')]
      });
      const body = mokuro(['さ', 'し']);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();
      await pass();

      const pages = (await getLayerPages(db, 'vol-1', UPDATED_OCR_LAYER_ID))!;
      expect(pages.map((p) => p.blocks[0].lines[0])).toEqual(['私の', '編集']);
      expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    });

    it('a cloud file equal to the pre-edit original is no news: only the hash is recorded', async () => {
      await installVolume(['なおした', 'い'], { ocr_edited_at: '2026-09-01T00:00:00.000Z' });
      await putLayerWithPages(db, {
        volume_uuid: 'vol-1',
        layer_id: 'original',
        name: 'Original',
        kind: 'original',
        created_at: 't0',
        updated_at: 't0',
        pages: [page('Vol 1/001.jpg', 'あ'), page('Vol 1/002.jpg', 'い')]
      });
      const body = mokuro(['あ', 'い']);
      const hash = await hashOf(body);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: hash }]);

      await pass();

      expect(await getLayerMeta(db, 'vol-1', UPDATED_OCR_LAYER_ID)).toBeUndefined();
      expect((await db.volumes.get('vol-1'))!.mokuro_sha256).toBe(hash);
      expect(await primaryTexts()).toEqual(['なおした', 'い']);
    });
  });

  it('defers the volume open in the reader, and the next pass applies it', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const body = mokuro(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);
    currentView.set({ type: 'reader', seriesId: SERIES, volumeId: 'vol-1' } as never);

    await pass();
    expect(cloud.downloadFile).not.toHaveBeenCalled();
    expect(await primaryTexts()).toEqual(['あ', 'い']);
    expect(_lastOcrUpgradeResultForTests()).toMatchObject({ deferred: 1 });

    // The reader closed; ANY later pass (even one naming no series) retries it.
    currentView.set({ type: 'catalog' } as never);
    await requestOcrUpgradePass('webdav', []);
    expect(await primaryTexts()).toEqual(['か', 'き']);
  });

  it('a failed download is logged, not shown, and retried by the next pass', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const body = mokuro(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);
    cloud.state.failNext = 1;

    await pass();
    expect(_lastOcrUpgradeResultForTests()).toMatchObject({ failed: 1 });
    expect(showSnackbar).not.toHaveBeenCalled();
    expect(await primaryTexts()).toEqual(['あ', 'い']);

    await requestOcrUpgradePass('webdav', []);
    expect(await primaryTexts()).toEqual(['か', 'き']);
  });

  it(`downloads at most ${MAX_CONCURRENT_OCR_DOWNLOADS} at a time, with ONE notice for the run`, async () => {
    const entries: Array<Partial<SeriesFileVolume>> = [];
    for (let i = 1; i <= 7; i++) {
      const title = `Vol ${i}`;
      await installVolume(['あ', 'い'], {
        volume_uuid: `vol-${i}`,
        volume_title: title,
        mokuro_sha256: 'f'.repeat(64)
      });
      const body = mokuro([`か${i}`, 'き'], `vol-${i}`);
      listSidecar(title, body);
      entries.push({
        volume_uuid: `vol-${i}`,
        volume_title: title,
        mokuro_sha256: await hashOf(body)
      });
    }
    await cacheIndex(entries);
    let release!: () => void;
    cloud.state.gate = new Promise<void>((r) => (release = r));

    const run = pass();
    await vi.waitFor(() =>
      expect(cloud.downloadFile).toHaveBeenCalledTimes(MAX_CONCURRENT_OCR_DOWNLOADS)
    );
    // Held at the cap: nothing else starts while four are in flight.
    await new Promise((r) => setTimeout(r, 20));
    expect(cloud.downloadFile).toHaveBeenCalledTimes(MAX_CONCURRENT_OCR_DOWNLOADS);
    release();
    await run;

    expect(cloud.downloadFile).toHaveBeenCalledTimes(7);
    expect(cloud.state.peak).toBe(MAX_CONCURRENT_OCR_DOWNLOADS);
    expect(showSnackbar).toHaveBeenCalledTimes(1);
    expect(showSnackbar.mock.calls[0][0]).toBe('Updated OCR for 7 volumes');
  });

  it('is single-flight: requests during a run merge into ONE follow-up run', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const body = mokuro(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);
    let release!: () => void;
    cloud.state.gate = new Promise<void>((r) => (release = r));

    const first = pass();
    await vi.waitFor(() => expect(cloud.downloadFile).toHaveBeenCalledTimes(1));
    const second = pass();
    const third = pass();
    release();
    cloud.state.gate = null;
    await Promise.all([first, second, third]);

    // The first run applied it; the ONE follow-up found nothing left to fetch.
    expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    expect(await primaryTexts()).toEqual(['か', 'き']);
  });

  it('a stale index hash is not re-fetched every pass once the served bytes were applied', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const served = mokuro(['か', 'き']);
    listSidecar('Vol 1', served);
    // The index names some other file than the one the listing serves.
    await cacheIndex([{ mokuro_sha256: 'a'.repeat(64) }]);

    await pass();
    await pass();

    expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
    // What WAS served is what got installed, under its real hash.
    expect((await db.volumes.get('vol-1'))!.mokuro_sha256).toBe(await hashOf(served));
  });

  it('only trusts an index cached from the provider being asked', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const body = mokuro(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);
    const rec = (await db.series_index.get('cloud series'))!;
    await db.series_index.put({ ...rec, source: { ...rec.source, provider: 'google-drive' } });

    await pass();

    expect(cloud.downloadFile).not.toHaveBeenCalled();
  });

  describe('provenance: an unedited primary is replaced outright, whatever it came from', () => {
    const ATTESTED = { provider: 'webdav', size: 10, modified: 1 };

    async function layerIds(): Promise<string[]> {
      return (await db.volume_ocr_layers.where('volume_uuid').equals('vol-1').toArray())
        .map((l) => l.layer_id)
        .sort();
    }

    it('a sidecar made for images of another size is not applied, and not re-fetched', async () => {
      await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
      const other = JSON.parse(mokuro(['か', 'き']));
      for (const p of other.pages) {
        p.img_width = 800;
        p.img_height = 1200;
      }
      const body = JSON.stringify(other);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();
      await pass();

      expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
      expect(await primaryTexts()).toEqual(['あ', 'い']);
      expect(await layerIds()).toEqual([]);
      expect((await db.volumes.get('vol-1'))!.mokuro_sha256).toBe('f'.repeat(64));
    });

    it('…nor filed as the updated-ocr layer of an edited volume', async () => {
      await installVolume(['なおした', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        ocr_edited_at: '2026-09-01T00:00:00.000Z'
      });
      const other = JSON.parse(mokuro(['か', 'き']));
      other.pages[1].img_height = 999;
      const body = JSON.stringify(other);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();

      expect(await layerIds()).toEqual([]);
    });

    for (const [label, partial] of [
      [
        "a primary attested as THIS cloud's file",
        { mokuro_sha256: 'f'.repeat(64), mokuro_sha256_cloud: ATTESTED }
      ],
      ['a local import (hash, no attestation)', { mokuro_sha256: 'f'.repeat(64) }],
      [
        "an archive's embedded .mokuro (own hash, vouches for no cloud file)",
        { mokuro_sha256: 'e'.repeat(64) }
      ],
      ['a legacy row (no hash at all)', {}],
      [
        'a primary attested for ANOTHER provider',
        {
          mokuro_sha256: 'f'.repeat(64),
          mokuro_sha256_cloud: { provider: 'google-drive', size: 10 }
        }
      ]
    ] as const) {
      it(`${label}: replaced outright, no layer written`, async () => {
        await installVolume(['あ', 'い'], partial as Partial<VolumeMetadata>);
        const body = mokuro(['か', 'き']);
        listSidecar('Vol 1', body);
        const hash = await hashOf(body);
        await cacheIndex([{ mokuro_sha256: hash }]);

        await pass();

        expect(await primaryTexts()).toEqual(['か', 'き']);
        expect(await layerIds()).toEqual([]);
        expect(await db.volume_ocr_layer_pages.where('volume_uuid').equals('vol-1').count()).toBe(
          0
        );
        const row = (await db.volumes.get('vol-1'))!;
        expect(row.mokuro_sha256).toBe(hash);
        expect(row.mokuro_sha256_cloud?.provider).toBe('webdav');
      });
    }

    it('successive replacements write no layer and leave existing ones alone', async () => {
      await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
      // A layer of the user's own, under the retired keepsake id (edited, so the
      // startup cleanup keeps it): the upgrade neither overwrites nor renumbers.
      await putLayerWithPages(db, {
        volume_uuid: 'vol-1',
        layer_id: 'previous-ocr',
        name: 'Previous OCR',
        kind: 'ocr',
        created_at: 't0',
        updated_at: 't2',
        source_at: 't1',
        pages: [page('Vol 1/001.jpg', '私の'), page('Vol 1/002.jpg', '編集')]
      });
      const first = mokuro(['か', 'き']);
      listSidecar('Vol 1', first);
      await cacheIndex([{ mokuro_sha256: await hashOf(first) }]);
      await pass();

      await installVolume(['さ', 'し'], { mokuro_sha256: 'e'.repeat(64) });
      const second = mokuro(['た', 'ち']);
      cloud.state.files = [];
      listSidecar('Vol 1', second);
      await cacheIndex([{ mokuro_sha256: await hashOf(second) }]);
      await pass();

      expect(await primaryTexts()).toEqual(['た', 'ち']);
      expect(await layerIds()).toEqual(['previous-ocr']);
      const kept = (await getLayerPages(db, 'vol-1', 'previous-ocr'))!;
      expect(kept.map((p) => p.blocks[0].lines[0])).toEqual(['私の', '編集']);
      expect((await getLayerMeta(db, 'vol-1', 'previous-ocr'))!.updated_at).toBe('t2');
    });
  });

  describe('snapshots a replaced primary leaves stale', () => {
    async function seedLayer(layer_id: string, extra: Record<string, unknown>, text: string) {
      await putLayerWithPages(db, {
        volume_uuid: 'vol-1',
        layer_id,
        name: layer_id,
        kind: layer_id === 'original' ? 'original' : 'ocr',
        created_at: 't0',
        updated_at: 't1',
        ...extra,
        pages: [page('Vol 1/001.jpg', text), page('Vol 1/002.jpg', text)]
      } as never);
    }

    it('drops the old original (tombstoning its cloud copy) and an untouched updated-ocr', async () => {
      await installVolume(['あ', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        mokuro_sha256_cloud: { provider: 'webdav', size: 10 }
      });
      // Synced with ANOTHER provider: not the base of the file arriving here.
      await seedLayer(
        'original',
        { cloud: { provider: 'google-drive', size: 5, synced_at: 't1' } },
        '古'
      );
      await seedLayer(
        UPDATED_OCR_LAYER_ID,
        { source_sha256: 'e'.repeat(64), source_at: 't1' },
        '旧'
      );
      const body = mokuro(['か', 'き']);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();

      expect(await primaryTexts()).toEqual(['か', 'き']);
      expect(await getLayerMeta(db, 'vol-1', 'original')).toBeUndefined();
      expect(await getLayerPages(db, 'vol-1', 'original')).toBeFalsy();
      expect(await getLayerMeta(db, 'vol-1', UPDATED_OCR_LAYER_ID)).toBeUndefined();
      const tombstones = JSON.parse(localStorage.getItem('layer-sync:pending-deletes') ?? '[]');
      expect(tombstones).toContainEqual({
        volume_uuid: 'vol-1',
        layer_id: 'original',
        provider: 'google-drive'
      });
    });

    it("keeps an original this provider published: it is the incoming edit's base", async () => {
      localStorage.removeItem('layer-sync:pending-deletes');
      await installVolume(['あ', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        mokuro_sha256_cloud: { provider: 'webdav', size: 10 }
      });
      // Device A edited, pushing its pre-edit snapshot; this device pulled it.
      await seedLayer(
        'original',
        { cloud: { provider: 'webdav', size: 5, synced_at: 't1' } },
        'あ'
      );
      const body = mokuro(['か', 'き']); // device A's edited primary
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();

      expect(await primaryTexts()).toEqual(['か', 'き']);
      expect(await getLayerMeta(db, 'vol-1', 'original')).toBeDefined();
      expect(await getLayerPages(db, 'vol-1', 'original')).toBeTruthy();
      expect(localStorage.getItem('layer-sync:pending-deletes') ?? '[]').toBe('[]');
    });

    it('keeps an updated-ocr layer the user edited', async () => {
      await installVolume(['あ', 'い'], {
        mokuro_sha256: 'f'.repeat(64),
        mokuro_sha256_cloud: { provider: 'webdav', size: 10 }
      });
      await seedLayer(
        UPDATED_OCR_LAYER_ID,
        { source_sha256: 'e'.repeat(64), source_at: 't0' }, // edited at t1
        '私の'
      );
      const body = mokuro(['か', 'き']);
      listSidecar('Vol 1', body);
      await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

      await pass();

      expect(await primaryTexts()).toEqual(['か', 'き']);
      expect(await getLayerMeta(db, 'vol-1', UPDATED_OCR_LAYER_ID)).toBeDefined();
    });
  });

  describe('a sidecar the reader cannot parse', () => {
    for (const [label, body] of [
      ['JSON with NaN', '{"version":"0.2.1","title":"S","pages":[],"chars":NaN}'],
      [
        'a file missing title_uuid',
        JSON.stringify((({ title_uuid: _drop, ...rest }) => rest)(JSON.parse(mokuro(['か', 'き']))))
      ]
    ] as const) {
      it(`${label}: recorded as unusable for this hash, never re-downloaded`, async () => {
        await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
        listSidecar('Vol 1', body);
        await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

        await pass();
        await requestOcrUpgradePass('webdav', []); // the retry list, too
        await pass();

        expect(cloud.downloadFile).toHaveBeenCalledTimes(1);
        expect(await primaryTexts()).toEqual(['あ', 'い']);
        expect(_lastOcrUpgradeResultForTests()).toMatchObject({ failed: 0 });
      });
    }

    it('a NEW hash for the volume gets a new look', async () => {
      await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
      const broken = '{"chars":NaN}';
      listSidecar('Vol 1', broken);
      await cacheIndex([{ mokuro_sha256: await hashOf(broken) }]);
      await pass();

      const fixed = mokuro(['か', 'き']);
      cloud.state.files = [];
      listSidecar('Vol 1', fixed);
      await cacheIndex([{ mokuro_sha256: await hashOf(fixed) }]);
      await pass();

      expect(cloud.downloadFile).toHaveBeenCalledTimes(2);
      expect(await primaryTexts()).toEqual(['か', 'き']);
    });
  });

  it('bytes of another size than the listing (a stale HTTP cache) are not judged: retried, no verdict', async () => {
    const old = mokuro(['あ', 'い']);
    await installVolume(['あ', 'い'], { mokuro_sha256: await hashOf(old) });
    const fresh = mokuro(['かき', 'くけ']);
    listSidecar('Vol 1', fresh); // the listing: the NEW file's size
    await cacheIndex([{ mokuro_sha256: await hashOf(fresh) }]);
    // The browser's cache still answers with the OLD bytes.
    cloud.state.bodies.set(`${SERIES}/Vol 1.mokuro`, old);

    await pass();
    expect(_lastOcrUpgradeResultForTests()).toMatchObject({ failed: 1 });
    expect(await primaryTexts()).toEqual(['あ', 'い']);

    // Revalidated: the real bytes arrive, and the upgrade happens.
    cloud.state.bodies.set(`${SERIES}/Vol 1.mokuro`, fresh);
    await pass();
    expect(cloud.downloadFile).toHaveBeenCalledTimes(2);
    expect(await primaryTexts()).toEqual(['かき', 'くけ']);
  });
});

describe('OCR provenance (ocr_engine) flows from the download to the row', () => {
  const ENGINE = { id: 'hayai-nova', revision: 2, created: '2026-10-29T00:00:00Z' };

  /** `mokuro(texts)` with an `ocr_engine` block, and the digest of its pages. */
  async function stamped(
    texts: string[],
    engine: Record<string, unknown> = ENGINE
  ): Promise<{ body: string; digest: string }> {
    const doc = { ...JSON.parse(mokuro(texts)), ocr_engine: engine };
    return { body: JSON.stringify(doc), digest: (await contentDigest(engine, doc.pages))! };
  }

  const older = (n: number) => ({
    engine: { id: `older-${n}` },
    digest: `v1:${String(n).repeat(64).slice(0, 64)}`
  });

  it('upgraded: the new file’s block goes in front of the list', async () => {
    await installVolume(['あ', 'い'], {
      mokuro_sha256: 'f'.repeat(64),
      ocr_provenance: [older(1)]
    });
    const { body, digest } = await stamped(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(_lastOcrUpgradeResultForTests()).toMatchObject({ upgraded: 1 });
    expect((await db.volumes.get('vol-1'))!.ocr_provenance).toEqual([
      { engine: ENGINE, digest },
      older(1)
    ]);
  });

  it('recorded: the same OCR under other bytes teaches this device its block', async () => {
    await installVolume(['か', 'き']);
    const { body, digest } = await stamped(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    const row = (await db.volumes.get('vol-1'))!;
    expect(row.mokuro_sha256).toBe(await hashOf(body));
    expect(row.ocr_provenance).toEqual([{ engine: ENGINE, digest }]);
  });

  it('layered: an edited volume learns the block of the file filed as updated-ocr', async () => {
    await installVolume(['なおした', 'い'], {
      mokuro_sha256: 'f'.repeat(64),
      ocr_edited_at: '2026-09-01T00:00:00.000Z'
    });
    const { body, digest } = await stamped(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(await getLayerMeta(db, 'vol-1', UPDATED_OCR_LAYER_ID)).toBeDefined();
    expect((await db.volumes.get('vol-1'))!.ocr_provenance).toEqual([{ engine: ENGINE, digest }]);
  });

  it('layered: updated-ocr is named by its engine, kept for the name only (never filed by it)', async () => {
    await installVolume(['なおした', 'い'], {
      mokuro_sha256: 'f'.repeat(64),
      ocr_edited_at: '2026-09-01T00:00:00.000Z',
      ocr_maker: { mokuro_version: '0.2.1' }
    });
    const parts = [
      { role: 'recognizer', name: 'Hayai Nova', version: '2.5' },
      { role: 'detector', name: 'PP-OCR Manga', version: '0.3' }
    ];
    const body = JSON.stringify({
      ...JSON.parse(mokuro(['か', 'き'])),
      ocr_engine: { ...ENGINE, parts }
    });
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    const layer = (await getLayerMeta(db, 'vol-1', UPDATED_OCR_LAYER_ID))!;
    expect(layer).toMatchObject({
      name: 'Hayai Nova 2.5 · PP-OCR Manga 0.3',
      maker_engine: 'hayai-nova',
      ocr_parts: parts,
      mokuro_version: '0.2.1'
    });
    expect(layer.engine).toBeUndefined();
    // The edited main keeps the maker it had.
    expect((await db.volumes.get('vol-1'))!.ocr_maker).toEqual({ mokuro_version: '0.2.1' });
  });

  it('upgraded: the main is named by the file that replaced it, also a file mokuro wrote', async () => {
    // A Bunko main (Hayai Nova parts)...
    await installVolume(['あ', 'い'], {
      mokuro_sha256: 'f'.repeat(64),
      mokuro_version: '0.2.5',
      ocr_provenance: [older(1)],
      ocr_maker: {
        engine: 'hayai-nova',
        parts: [{ role: 'recognizer', name: 'Hayai Nova', version: '2.5' }],
        mokuro_version: '0.2.5'
      }
    });
    // ...replaced by a legacy file: no block, other pages.
    const body = mokuro(['か', 'き'], 'vol-1', '0.2.2');
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    const row = (await db.volumes.get('vol-1'))!;
    expect(row.ocr_maker).toEqual({ mokuro_version: '0.2.2' });
    expect(primaryLayerName(row)).toBe('mokuro 0.2.2');
  });

  it('upgraded: a stamped file records its engine and parts as the main maker', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const parts = [{ role: 'recognizer', name: 'PP-OCR Manga', version: '0.3' }];
    const body = JSON.stringify({
      ...JSON.parse(mokuro(['か', 'き'])),
      ocr_engine: { id: 'ppocr-manga', parts }
    });
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    const row = (await db.volumes.get('vol-1'))!;
    expect(row.ocr_maker).toEqual({ engine: 'ppocr-manga', parts, mokuro_version: '0.2.1' });
    expect(primaryLayerName(row)).toBe('PP-OCR Manga 0.3');
  });

  it('keeps at most 4 entries, newest first', async () => {
    await installVolume(['あ', 'い'], {
      mokuro_sha256: 'f'.repeat(64),
      ocr_provenance: [older(1), older(2), older(3), older(4)]
    });
    const { body, digest } = await stamped(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect((await db.volumes.get('vol-1'))!.ocr_provenance).toEqual([
      { engine: ENGINE, digest },
      older(1),
      older(2),
      older(3)
    ]);
  });

  it('an EDITED main is learned as `edited`; the ocr_engine left in it is not recorded', async () => {
    await installVolume(['あ', 'い'], { mokuro_sha256: 'f'.repeat(64) });
    const edited = { by: 'mokuro-reader', at: '2026-10-01T00:00:00.000Z', base_sha256: null };
    const body = JSON.stringify({
      ...JSON.parse(mokuro(['か', 'き'])),
      ocr_engine: ENGINE,
      edited
    });
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(await primaryTexts()).toEqual(['か', 'き']);
    const list = (await db.volumes.get('vol-1'))!.ocr_provenance!;
    expect(list).toHaveLength(1);
    expect(list[0].edited).toEqual(edited);
    expect('engine' in list[0]).toBe(false);
  });

  it('a file without a block leaves the list as it was', async () => {
    await installVolume(['あ', 'い'], {
      mokuro_sha256: 'f'.repeat(64),
      ocr_provenance: [older(1)]
    });
    const body = mokuro(['か', 'き']);
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();

    expect(await primaryTexts()).toEqual(['か', 'き']);
    expect((await db.volumes.get('vol-1'))!.ocr_provenance).toEqual([older(1)]);
  });
});

describe("an image-only volume's FIRST OCR: one row, whichever installer reaches it first", () => {
  // A server OCRs an image-only upload. Its main names the images as the
  // server stored them (`001.png` here; this device has `Vol 1/001.jpg`),
  // names the series by the server's uuid, and carries a sealed block. Two
  // installers can take it: the image-only queue (`upgradeOcrFromSidecarBlob`,
  // once the listing cache shows the sidecar) and this pass (once `series.json`
  // names its hash). Queue file v2's scoped pull runs this pass before the
  // listing cache has published the sidecar, so the pass gets there first.
  const ENGINE = { id: 'hayai-nova', revision: 2, generator: 'mokuro-bunko', precision: 'fp32' };

  async function serverMain(): Promise<{ body: string; engine: Record<string, unknown> }> {
    const doc = { ...JSON.parse(mokuro(['かき', 'くけこ'])), title_uuid: 'server-series-uuid' };
    const engine = { ...ENGINE, seal: await contentDigest(ENGINE, doc.pages) };
    return { body: JSON.stringify({ ...doc, ocr_engine: engine }), engine };
  }

  /** An imported archive with no OCR: blank pages under its own image names. */
  async function installImageOnly(): Promise<void> {
    await db.volumes.put({
      volume_uuid: 'vol-1',
      series_uuid: 'reader-series-uuid',
      series_title: SERIES,
      volume_title: 'Vol 1',
      mokuro_version: '',
      page_count: 2,
      character_count: 0,
      page_char_counts: [0, 0]
    });
    await db.volume_ocr.put({
      volume_uuid: 'vol-1',
      pages: ['Vol 1/001.jpg', 'Vol 1/002.jpg'].map((p) => ({ ...page(p, ''), blocks: [] }))
    });
  }

  async function installed() {
    return { row: await db.volumes.get('vol-1'), ocr: await db.volume_ocr.get('vol-1') };
  }

  it('the pass writes exactly what the image-only installer writes', async () => {
    const { body } = await serverMain();
    await installImageOnly();
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);

    await pass();
    expect(_lastOcrUpgradeResultForTests()).toMatchObject({ upgraded: 1 });
    const byPass = await installed();

    await Promise.all([db.volumes.clear(), db.volume_ocr.clear()]);
    await installImageOnly();
    const sidecar = cloud.state.files.find((f) => f.path.endsWith('.mokuro'))!;
    expect(
      await upgradeOcrFromSidecarBlob(
        'vol-1',
        sidecar.path,
        new Blob([body]),
        attestationOfListedFile('webdav', sidecar)
      )
    ).toBe(true);

    expect(byPass).toEqual(await installed());
  });

  async function installedByPass(body: string) {
    await installImageOnly();
    listSidecar('Vol 1', body);
    await cacheIndex([{ mokuro_sha256: await hashOf(body) }]);
    await pass();
    return installed();
  }

  it("joins the server's series: the volumes it OCRed are one series to rename", async () => {
    const { body } = await serverMain();
    const { row } = await installedByPass(body);
    expect(row!.series_uuid).toBe('server-series-uuid');
  });

  it('a main rebuilt from it under a new name (a rename) carries the block, seal and all', async () => {
    const { body, engine } = await serverMain();
    const { row, ocr } = await installedByPass(body);
    const main = await buildPrimaryMokuroMetadata(row!, ocr!.pages, {
      volumeTitle: 'Vol 1 renamed'
    });
    expect(main.ocr_engine).toEqual(engine);
  });
});
