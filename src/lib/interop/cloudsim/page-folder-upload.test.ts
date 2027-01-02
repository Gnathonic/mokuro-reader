/**
 * Backing up a volume as a page folder through the real Google Drive, OneDrive
 * and MEGA providers against cloudsim (`CLOUDSIM_URL`): only what is missing is
 * sent, nothing there changes, and no folder or file is made twice. Skipped
 * without a simulator. The suites share one simulator and reset it: run them
 * with `--no-file-parallelism`.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  cloudsimForSuite,
  fetchWithoutForeignSignals,
  refuseNonLocalRequests,
  sendBlobsAsBytes,
  sha256Hex,
  sim,
  useTestFormData,
  type SimProvider
} from '../cloudsim';
import { installGapiRestShim, removeGapiRestShim } from '../gapi-rest-shim';
import type { VolumeMetadata } from '#lib/types/index.js';
import { setCloudTestBases, setCloudTestToken } from '#lib/util/sync/cloud-test-hooks.js';
import type { SyncProvider } from '#lib/util/sync/provider-interface.js';

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false }));
const active = vi.hoisted(() => ({ provider: null as SyncProvider | null }));
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    providerManager: {
      getActiveProvider: () => active.provider,
      updateStatus: () => {},
      status: writable({ hasAnyAuthenticated: true, currentProviderType: null, providers: {} })
    }
  };
});
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
vi.mock('#lib/util/compress-volume.js', async (original) => ({
  ...(await original<object>()),
  generateVolumeSidecarsFromDb: async () => ({
    mokuro: { filename: 'x.mokuro', blob: new Blob(['{"ours":1}']) },
    thumbnail: { filename: 'x.webp', blob: new Blob(['our cover']) }
  })
}));
const ui = vi.hoisted(() => ({
  addProgress: vi.fn(),
  updateProgress: vi.fn(),
  removeProgress: vi.fn(),
  notify: vi.fn(),
  notifyError: vi.fn()
}));
vi.mock('#lib/util/backup-ui.js', () => ({ getBackupUiBridge: () => ui }));

const EMAIL = 'reader@cloudsim.test';
const PASSWORD = 'cloudsim-password';

const page = (seed: number) => {
  const bytes = new Uint8Array(9_000 + seed).map((_, i) => (i * seed) % 251);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes;
};
const NAMES = ['001.jpg', '002.jpg', '003.jpg', '004.jpg', '005.jpg', '006.jpg'];
const PAGES = Object.fromEntries(NAMES.map((name, i) => [name, page(i + 3)]));

interface Cloud {
  sim: SimProvider;
  type: 'google-drive' | 'onedrive' | 'mega';
  signIn(): Promise<SyncProvider>;
}

const CLOUDS: Cloud[] = [
  {
    sim: 'google',
    type: 'google-drive',
    async signIn() {
      installGapiRestShim(sim.bases().driveApi);
      const { googleDriveProvider } =
        await import('#lib/util/sync/providers/google-drive/google-drive-provider.js');
      const token = await sim.token('google');
      setCloudTestToken('google', {
        access_token: token.access_token,
        expires_in: token.expires_in
      });
      await googleDriveProvider.login();
      await vi.waitFor(() => expect(googleDriveProvider.isAuthenticated()).toBe(true));
      return googleDriveProvider;
    }
  },
  {
    sim: 'microsoft',
    type: 'onedrive',
    async signIn() {
      const { onedriveProvider } =
        await import('#lib/util/sync/providers/onedrive/onedrive-provider.js');
      setCloudTestToken('onedrive', (await sim.token('microsoft')).access_token);
      return onedriveProvider;
    }
  },
  {
    sim: 'mega',
    type: 'mega',
    async signIn() {
      localStorage.removeItem('mega_session');
      const { megaProvider } = await import('#lib/util/sync/providers/mega/mega-provider.js');
      await megaProvider.whenReady();
      await megaProvider.login({ email: EMAIL, password: PASSWORD });
      return megaProvider;
    }
  }
];

describe.skipIf(!cloudsimForSuite()).each(CLOUDS)('a page folder on $type', (cloud) => {
  const undo: Array<() => void> = [];

  beforeAll(async () => {
    await sim.reset();
    undo.push(refuseNonLocalRequests(), sendBlobsAsBytes(), fetchWithoutForeignSignals());
    undo.push(useTestFormData());
    setCloudTestBases(sim.bases());
    if (cloud.sim === 'mega') await sim.megaAccount('default', EMAIL, PASSWORD);
    await sim.seed(cloud.sim, [
      { path: 'mokuro-reader/S/Vol 1.cbz', data: 'the archive' },
      { path: 'mokuro-reader/S/Vol 1.mokuro', data: '{"theirs":1}' },
      { path: 'mokuro-reader/S/Vol 1/002.jpg', data: PAGES['002.jpg'] }
    ]);
    active.provider = await cloud.signIn();
    const { cacheManager } = await import('#lib/util/sync/cache-manager.js');
    cacheManager.setActiveProvider(cloud.type);
    await cacheManager.fetchAll();
  });

  afterAll(async () => {
    await active.provider?.logout();
    active.provider = null;
    setCloudTestToken('google', null);
    setCloudTestToken('onedrive', null);
    setCloudTestBases(null);
    removeGapiRestShim();
    for (const restore of undo.reverse()) restore();
    await sim.reset();
  });

  const inCloud = async () =>
    (await sim.files(cloud.sim))
      .map((file) => `${file.path.replace('mokuro-reader/', '')} ${file.sha256}`)
      .sort();

  /** Installed volumes of the series `S`, each with these pages. */
  async function install(pages: Record<string, Uint8Array<ArrayBuffer>>, ...titles: string[]) {
    const { db } = await import('#lib/catalog/db.js');
    const files = Object.fromEntries(
      Object.entries(pages).map(([name, bytes]) => [name, new File([bytes], name)])
    );
    vi.spyOn(db.volume_files, 'get').mockImplementation((async (volume_uuid: string) => ({
      volume_uuid,
      files
    })) as never);
    const volumes = titles.map((volume_title): VolumeMetadata => ({
      volume_uuid: `uuid-${volume_title}`,
      volume_title,
      series_uuid: 'series',
      series_title: 'S',
      mokuro_version: '0.2.0',
      page_count: NAMES.length,
      character_count: 0,
      page_char_counts: []
    }));
    await db.volumes.bulkPut(volumes);
    return volumes;
  }

  it('completes a half upload beside an archive, then a second press sends nothing', async () => {
    const { cacheManager } = await import('#lib/util/sync/cache-manager.js');
    const upload = await import('#lib/util/page-folder-upload.js');
    const volumes = await install(PAGES, 'Vol 1', 'Vol 2');
    upload.queuePageFolderBackup(volumes);
    await upload.pageFolderBackupSettled();
    expect(ui.notifyError.mock.calls).toEqual([]);

    const text = async (content: string) => sha256Hex(new TextEncoder().encode(content));
    const pagesOf = (title: string) =>
      Promise.all(NAMES.map(async (name) => `S/${title}/${name} ${await sha256Hex(PAGES[name])}`));
    const expected = [
      `S/Vol 1.cbz ${await text('the archive')}`,
      `S/Vol 1.mokuro ${await text('{"theirs":1}')}`,
      `S/Vol 1.webp ${await text('our cover')}`,
      `S/Vol 2.mokuro ${await text('{"ours":1}')}`,
      `S/Vol 2.webp ${await text('our cover')}`,
      ...(await pagesOf('Vol 1')),
      ...(await pagesOf('Vol 2'))
    ].sort();
    expect(await inCloud()).toEqual(expected);

    const folders = cacheManager.getPageFolders('S').map((folder) => folder.path);
    expect(folders.sort()).toEqual(['S/Vol 1', 'S/Vol 2']);
    for (const row of volumes) expect(upload.isBackedUpAsPages(row)).toBe(true);
    const { pages } = active.provider!;
    for (const folder of cacheManager.getPageFolders('S')) {
      const listed = await pages!.listPages(folder);
      expect(listed.map((entry) => entry.name)).toEqual(NAMES);
    }

    await sim.clearLog();
    upload.queuePageFolderBackup(volumes);
    await upload.pageFolderBackupSettled();
    expect(ui.notifyError.mock.calls).toEqual([]);
    expect((await sim.log()).filter((entry) => entry.bytes_in > 5_000)).toEqual([]);
    expect(await inCloud()).toEqual(expected);
    // The simulator refuses Drive's query by image type; the listing then does without it.
    const violations = await sim.takeViolations();
    expect(violations.filter((said) => !said.includes('mimeType'))).toEqual([]);
  }, 60_000);

  it('keeps pages that lie in folders of their own in one volume', async () => {
    const { cacheManager } = await import('#lib/util/sync/cache-manager.js');
    const upload = await import('#lib/util/page-folder-upload.js');
    const names = ['a/001.jpg', 'a/002.jpg', 'b/001.jpg', 'b/002.jpg'];
    const nested = Object.fromEntries(names.map((name, i) => [name, page(i + 20)]));
    const [row] = await install(nested, 'Vol 3');
    upload.queuePageFolderBackup([row]);
    await upload.pageFolderBackupSettled();
    expect(ui.notifyError.mock.calls).toEqual([]);
    const own = cacheManager.getPageFolders('S').filter(({ path }) => path === 'S/Vol 3');
    expect(own).toHaveLength(1);
    const listed = await active.provider!.pages!.listPages(own[0]);
    expect(listed.map((entry) => entry.name)).toEqual(names);
    expect(upload.isBackedUpAsPages(row)).toBe(true);
  }, 60_000);
});
