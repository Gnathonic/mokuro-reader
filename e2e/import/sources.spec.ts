import type { TestInfo } from '@playwright/test';
import { cpSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  expect,
  expectStored,
  fixture,
  launchImportApp,
  test,
  type ImportApp
} from './support/app';
import { serveFiles } from './support/file-server';
import { readWorkerTraffic } from './support/page-scripts';
import type { FixtureSpec } from './support/volumes';

/**
 * The same volumes, arriving the other ways a volume can arrive: fetched by the
 * reader from somebody's server instead of picked from this device.
 *
 * By link (`#/upload?cbz=…`): the archive and whatever sits beside it are
 * downloaded, then imported like a picked archive.
 * From cloud storage (WebDAV): the reader connects, lists the library and
 * downloads a volume through its download queue and worker.
 * Either way, what is stored must be exactly what the server holds.
 */

const BIG = { pages: 6, pageBytes: 12 * 2 ** 20 };
const LINKED: FixtureSpec[] = [
  { name: 'embedded-store', shape: 'embedded', method: 'store' },
  { name: 'embedded-deflate', shape: 'embedded', method: 'deflate' },
  { name: 'sidecar-store', shape: 'sidecar', method: 'store' },
  { name: 'sidecar-deflate', shape: 'sidecar', method: 'deflate' },
  { name: 'large-embedded-store', shape: 'embedded', method: 'store', ...BIG },
  { name: 'large-sidecar-deflate', shape: 'sidecar', method: 'deflate', ...BIG }
];

for (const spec of LINKED) {
  test(`a linked archive is stored intact: ${spec.name}`, async ({ app }) => {
    const built = await fixture(spec);
    await app.importLink(built);
    expectStored(await app.stored(), built.volumes);
    await app.reload();
    expectStored(await app.stored(), built.volumes);
    expect(app.errors.filter((e) => /crash/i.test(e))).toEqual([]);
  });
}

/**
 * A WebDAV library holding `built`, the way the reader lays one out:
 * `/mokuro-reader/<Series>/<Volume>.cbz`, sidecars beside it.
 */
function webdavLibrary(root: string, sources: string[]): void {
  const series = join(root, 'mokuro-reader', basename(dirname(sources[0])));
  mkdirSync(series, { recursive: true });
  for (const source of sources) cpSync(source, join(series, basename(source)));
}

async function downloadFromWebdav(
  app: ImportApp,
  spec: FixtureSpec,
  testInfo: TestInfo,
  incognito = false
): Promise<void> {
  // Listing and queueing go through the app's own modules, which only the dev server serves.
  const devServer = await app.page.evaluate(() =>
    import(/* @vite-ignore */ `${'/src/lib/util/download-queue.ts'}`).then(
      () => true,
      () => false
    )
  );
  test.skip(!devServer, 'needs the dev server (drives the download queue through app modules)');
  test.skip(app.platform.kind === 'android', 'desktop only');

  const built = await fixture(spec);
  const root = testInfo.outputPath('webdav');
  webdavLibrary(root, built.sources);
  const server = await serveFiles(root);
  try {
    // Connect through the real form.
    await app.page.getByRole('button', { name: /Not connected/ }).click();
    await app.page.getByText('WebDAV', { exact: true }).click();
    await app.page.getByPlaceholder(/Server URL/).fill(server.origin);
    await app.page.getByRole('button', { name: 'Connect to WebDAV' }).click();

    const archive = built.sources.find((path) => /\.cbz$/i.test(path))!;
    const cloudPath = `${basename(dirname(archive))}/${basename(archive)}`;
    await expect
      .poll(
        () =>
          app.page.evaluate(async (path) => {
            const manager = await import(
              /* @vite-ignore */ `${'/src/lib/util/sync/unified-cloud-manager.ts'}`
            );
            await manager.unifiedCloudManager.fetchAllCloudVolumes().catch(() => {});
            const files = manager.unifiedCloudManager.getAllCloudVolumes?.() ?? [];
            return (files as { path: string }[]).some((file) => file.path === path);
          }, cloudPath),
        { timeout: 30_000 }
      )
      .toBe(true);
    await app.page.evaluate(async (path) => {
      const manager = await import(
        /* @vite-ignore */ `${'/src/lib/util/sync/unified-cloud-manager.ts'}`
      );
      const queue = await import(/* @vite-ignore */ `${'/src/lib/util/download-queue.ts'}`);
      const files = manager.unifiedCloudManager.getAllCloudVolumes() as { path: string }[];
      queue.queueVolumesFromCloudFiles([files.find((file) => file.path === path)!]);
    }, cloudPath);

    await expect.poll(async () => (await app.stored()).length, { timeout: 60_000 }).toBe(1);
    expectStored(await app.stored(), built.volumes);
    // Where the archive can be left on disk and imported by reference, no worker
    // message carries pages in bulk; elsewhere the whole volume arrives in one.
    // (Not in an incognito window: pages are copies there, by design.)
    const traffic = await app.page.evaluate(readWorkerTraffic);
    if (app.engine !== 'webkit' && !incognito) {
      expect(traffic.largestMessageBytes).toBeLessThan(2 ** 20);
    }
    await app.reload();
    expectStored(await app.stored(), built.volumes);
    expect(server.requests.some((r) => r === `GET /mokuro-reader/${cloudPath}`)).toBe(true);
  } finally {
    await server.close();
  }
}

for (const spec of LINKED) {
  test(`a volume downloaded from WebDAV storage is stored intact: ${spec.name}`, async ({
    app
  }, testInfo) => {
    await downloadFromWebdav(app, spec, testInfo);
  });
}

/**
 * The same download in an incognito window, where Chromium stores a file-backed
 * Blob as a reference: the downloaded archive's scratch file is released after
 * the save, and pages that pointed into it were gone (the reader showed none).
 */
for (const spec of LINKED.filter((s) => !s.pages)) {
  test(`a volume downloaded from WebDAV storage is stored intact, in an incognito window: ${spec.name}`, async ({
    browserName,
    baseURL
  }, testInfo) => {
    test.skip(browserName === 'webkit', 'a WebKit private window stores no Blob in IndexedDB');
    const app = await launchImportApp(browserName, testInfo.outputPath('profile'), baseURL!, {
      incognito: true
    });
    try {
      await downloadFromWebdav(app, spec, testInfo, true);
    } finally {
      await app.close();
    }
  });
}
