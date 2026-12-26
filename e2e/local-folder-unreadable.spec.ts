import { expect, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';
import { test } from './helpers/streaming';

/**
 * A Local Folder volume whose file goes away while it is being taken in (a sync
 * client replacing it): the rest cannot be read. The download must fail, leave
 * nothing on the device, and work the next time. It used to install the volume
 * with placeholders for the unread pages and say "Download complete".
 *
 * The folder is the origin's private one, so the file is cut short here: Chromium
 * refuses a file that was merely rewritten only outside it, on a real disk
 * (`import/unreadable.spec.ts` does that to a picked file). WebKit has that folder only
 * in a stored profile, hence the `test` of the streaming helpers. It has no Local Folder
 * outside this test, and reads zeros past the new end of the file: a broken archive.
 */

const PAGES = 60;
const PAGE_BYTES = 1_000_000;
const FOLDER = 'Series';
const FILE = 'Series 01.cbz';
const UUID = 'local-folder-unreadable-01';

type Changed = { changeFile?: () => Promise<void> };

async function writeArchive(page: Page): Promise<void> {
  await page.evaluate(
    async ({ pages, pageBytes, folder, file, uuid }) => {
      const { zipBytes } = await import('/src/lib/import/__tests__/helpers/raw-zip.ts');
      const names = Array.from({ length: pages }, (_, i) => `${String(i).padStart(3, '0')}.jpg`);
      const mokuro = {
        version: '0.2.1',
        title: 'Series',
        title_uuid: 'local-folder-unreadable',
        volume: 'Series 01',
        volume_uuid: uuid,
        pages: names.map((img_path) => ({
          version: '0.2.1',
          img_width: 10,
          img_height: 14,
          img_path,
          blocks: []
        }))
      };
      const image = new Uint8Array(pageBytes).fill(7);
      image.set([0xff, 0xd8, 0xff]);
      const bytes = zipBytes([
        { name: 'Series 01.mokuro', data: new TextEncoder().encode(JSON.stringify(mokuro)) },
        ...names.map((name) => ({ name, data: image }))
      ]);
      const root = await navigator.storage.getDirectory();
      const library = await root.getDirectoryHandle('library', { create: true });
      const dir = await library.getDirectoryHandle(folder, { create: true });
      const out = await (await dir.getFileHandle(file, { create: true })).createWritable();
      await out.write(bytes);
      await out.close();
    },
    { pages: PAGES, pageBytes: PAGE_BYTES, folder: FOLDER, file: FILE, uuid: UUID }
  );
}

/** Queue the volume; how its download ended, or null while the folder is not listed yet. */
const download = (page: Page) =>
  page.evaluate(async (path) => {
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    const { queueVolumesFromCloudFiles } = await import('/src/lib/util/download-queue.ts');
    const { progressTrackerStore } = await import('/src/lib/util/progress-tracker.ts');
    const file = unifiedCloudManager.getAllCloudVolumes().find((f) => f.path === path);
    if (!file) return null;
    return new Promise<string>((resolve) => {
      queueVolumesFromCloudFiles([file]);
      const stop = progressTrackerStore.subscribe(({ processes }) => {
        const end = processes.find((p) => /^Error|^Download complete/.test(p.status));
        if (!end) return;
        resolve(end.status);
        queueMicrotask(() => stop());
      });
    });
  }, `${FOLDER}/${FILE}`);

const installed = (page: Page) =>
  page.evaluate(async (uuid) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    const row = await db.volumes.get(uuid);
    return row ? { pages: row.page_count, missing: row.missing_pages ?? 0 } : null;
  }, UUID);

test('a file that goes away during a Local Folder download installs nothing, and downloads whole the next time', async ({
  page,
  browserName
}) => {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).showDirectoryPicker = async () => {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getDirectoryHandle('library', { create: true });
      const patched = handle as unknown as Record<string, unknown>;
      patched.queryPermission ??= async () => 'granted';
      patched.requestPermission ??= async () => 'granted';
      return handle;
    };
    // The file changes as soon as the worker has it.
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      (post as (...args: unknown[]) => void).call(this, message, ...rest);
      const { changeFile } = window as unknown as Changed;
      if ((message as { mode?: string })?.mode === 'download-and-decompress') void changeFile?.();
    } as typeof post;
  });
  await gotoApp(page);
  await writeArchive(page);
  await page.evaluate(() => (location.hash = '#/cloud'));
  await page.getByRole('button', { name: /Local Folder/ }).click({ timeout: 20_000 });

  await page.evaluate(
    ([folder, file]) => {
      (window as unknown as Changed).changeFile = async () => {
        const root = await navigator.storage.getDirectory();
        const library = await root.getDirectoryHandle('library');
        const handle = await (await library.getDirectoryHandle(folder)).getFileHandle(file);
        const out = await handle.createWritable();
        await out.write('PK');
        await out.close();
      };
    },
    [FOLDER, FILE]
  );
  let status: string | null = null;
  await expect
    .poll(async () => (status = await download(page)), { timeout: 40_000 })
    .not.toBeNull();
  expect({ status, installed: await installed(page) }).toEqual({
    status:
      browserName === 'webkit'
        ? expect.stringMatching(/^Error/)
        : 'Error: Could not read all pages, so the volume was not added. Try again.',
    installed: null
  });

  await page.evaluate(() => delete (window as unknown as Changed).changeFile);
  await writeArchive(page);
  void download(page).catch(() => {});
  await expect
    .poll(() => installed(page), { timeout: 40_000 })
    .toEqual({ pages: PAGES, missing: 0 });
});
