import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { WebDavStub, type StubRequest } from './helpers/webdav-stub';
import {
  ROOT,
  answer as reply,
  archived,
  connect,
  connected,
  expectPage,
  exploded,
  goHash,
  listingsOf,
  openApp,
  openSeries,
  pageImage,
  pageName,
  settled,
  snapshot,
  test,
  volumeLink
} from './helpers/streaming';
import {
  FILES_OF_FOLDER,
  fill,
  fillSource,
  operationsOn,
  runOperation
} from './helpers/page-folder-operations';

/**
 * What page folders cost a library, and what the reader may do to them
 * (docs/agents/streaming.md): scenarios 2, 7 and 8 of section 9.2 of
 * docs/superpowers/specs/2026-12-22-streaming-volumes-design.md.
 */

async function sync(page: Page) {
  await page.evaluate(async () => {
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    await unifiedCloudManager.syncProgress({ silent: true });
  });
}

async function editFact(page: Page, series: string) {
  await page.evaluate(async (title) => {
    const { updateSeriesMetadata } = await import('/src/lib/metadata/store.ts');
    await updateSeriesMetadata(title, { external_ids: { anilist: 98416 } });
  }, series);
}

const bytesOf = (log: StubRequest[]) =>
  log.filter((l) => l.method === 'PROPFIND').reduce((sum, l) => sum + l.resBytes, 0);

const KB = 1000;

test.describe('2. a library of 20 series, 10 volumes each, 50 pages each', () => {
  const SERIES = Array.from({ length: 20 }, (_, i) => `Series ${String(i + 1).padStart(2, '0')}`);
  const VOLUMES = Array.from({ length: 10 }, (_, i) => `Vol ${i + 1}`);

  for (const infinity of [true, false]) {
    const server = infinity ? 'lists whole trees' : 'refuses Depth: infinity';
    test(`stays within the planned requests on a server that ${server}`, async ({ context }) => {
      test.setTimeout(180_000);
      const stub = new WebDavStub();
      stub.infinity = infinity;
      for (const series of SERIES) {
        for (const volume of VOLUMES) exploded(stub, series, volume, { pages: 50, cover: true });
      }
      const walk = [ROOT, ...SERIES.map((series) => `${ROOT}/${series}`)];
      // A sign-in asks for the server's own root, in every library.
      const signIn = ['/'];
      const sorted = (log: StubRequest[], depth: string) =>
        listingsOf(log)
          .filter(([, of]) => of === depth)
          .map(([path]) => path)
          .sort();

      // The start. One answer with every page in it is asked for once at most.
      const page = await connected(context, stub);
      await goHash(page, '#/catalog');
      await settled(page, stub);
      expect(sorted(stub.log, 'infinity')).toEqual([ROOT]);
      expect(sorted(stub.log, '1')).toEqual([...signIn, ...walk]);
      expect(bytesOf(stub.log.filter((l) => l.depth === '1'))).toBeLessThan(400 * KB);
      expect(
        await page.evaluate(async () => {
          const { cacheManager } = await import('/src/lib/util/sync/cache-manager.ts');
          return cacheManager.getPageFolders().length;
        })
      ).toBe(SERIES.length * VOLUMES.length);

      // A later listing: never the whole tree again.
      let from = stub.log.length;
      await page.evaluate(async () => {
        const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
        await unifiedCloudManager.fetchAllCloudVolumes();
      });
      await settled(page, stub);
      expect(sorted(stub.log.slice(from), 'infinity')).toEqual([]);
      expect(sorted(stub.log.slice(from), '1')).toEqual(walk);

      // Two syncs, each with something new to send: no listing at all. The first
      // makes every file there is (scenario 8 holds the same against `develop`).
      for (const [progress, requests] of [
        [2, 17],
        [3, 12]
      ]) {
        from = stub.log.length;
        await page.evaluate(async (progress) => {
          const { updateProgress } = await import('/src/lib/settings/volume-data.ts');
          updateProgress('some-volume', progress, progress * 10);
        }, progress);
        await sync(page);
        await settled(page, stub);
        const log = stub.log.slice(from);
        expect(listingsOf(log)).toEqual([]);
        expect(log.length).toBeLessThanOrEqual(requests);
        expect(bytesOf(log)).toBeLessThan(10 * KB);
      }

      // One fact edit, when no answer is fresh enough to be used again: the
      // root and that series.
      await page.waitForTimeout(31_000);
      from = stub.log.length;
      await editFact(page, SERIES[4]);
      const index = `${ROOT}/${SERIES[4]}/series.json`;
      await expect.poll(() => stub.files.has(index), { timeout: 30_000 }).toBe(true);
      await expect
        .poll(() => stub.files.has(`${ROOT}/catalog.json`), { timeout: 30_000 })
        .toBe(true);
      await settled(page, stub);
      const log = stub.log.slice(from);
      expect(listingsOf(log).sort()).toEqual([
        [ROOT, '1'],
        [`${ROOT}/${SERIES[4]}`, '1']
      ]);
      expect(bytesOf(log)).toBeLessThan(40 * KB);

      // In all of it: no page, no look into a page folder, no other series.json.
      const inside = new RegExp(`^${ROOT}/Series \\d+/Vol \\d+(/|$)`);
      expect(stub.log.filter((l) => inside.test(l.path))).toEqual([]);
      const written = stub.log.filter((l) => l.method === 'PUT').map((l) => l.path);
      expect(written.filter((path) => path.startsWith(`${ROOT}/Series`))).toEqual([index]);
    });
  }
});

// ---- 7 ----

/** What a page folder uses in these series: everything but the archives. */
function pageFoldersOf(stub: WebDavStub, series: string) {
  const kept = snapshot(stub, `${ROOT}/${series}/Vol 1`);
  return Object.fromEntries(Object.entries(kept).filter(([path]) => !path.endsWith('.cbz')));
}

test.describe('7. deleting and renaming', () => {
  for (const when of ['listed', 'added after the listing'] as const) {
    for (const { kind, withArchive, operations } of operationsOn('WebDAV')) {
      test(`${kind}, ${when}: the page folder is identical afterwards`, async ({ context }) => {
        test.setTimeout(180_000);
        const stub = new WebDavStub();
        const cases = operations.map((operation, i) => ({ ...operation, series: `S${i}` }));
        for (const { series } of cases) {
          fill(stub, series, { folder: when === 'listed', archive: withArchive });
          fillSource(stub, series);
        }
        const page = await connected(context, stub);
        await settled(page, stub, 1500);
        if (when !== 'listed') {
          for (const { series } of cases)
            fill(stub, series, { folder: true, archive: withArchive });
        }

        for (const { series, name, run, archiveAfter, ...operation } of cases) {
          // This device lists nothing of that name: whatever was shown is gone.
          const unknown = when !== 'listed' && !withArchive && name === 'delete the volume';
          const answer = unknown ? /^'Vol 1' is not there any more in WebDAV\./ : operation.answer;
          const before = pageFoldersOf(stub, series);
          expect(Object.keys(before)).toHaveLength(FILES_OF_FOLDER);
          const from = stub.log.length;
          const refusal = await runOperation(page, run, series);
          if (answer) expect(refusal, name).toMatch(answer);
          else expect(refusal, name).toBeNull();
          await settled(page, stub, 1000);

          expect(pageFoldersOf(stub, series), name).toEqual(before);
          const touched = stub.log
            .slice(from)
            .filter((l) => ['DELETE', 'MOVE', 'PUT', 'COPY', 'MKCOL'].includes(l.method))
            .map((l) => `${l.method} ${l.path}`)
            .filter((line) => / \/mokuro-reader\/S\d+(\/Vol 1(?!\.cbz)|$)/.test(line));
          expect(touched, name).toEqual([]);
          expect(stub.files.has(`${ROOT}/${series}/Vol 1.cbz`), name).toBe(archiveAfter);
          // A refusal changes nothing at all.
          if (answer) {
            expect(stub.files.has(`${ROOT}/${series}/Vol 2.cbz`), name).toBe(true);
            expect(stub.files.has(`${ROOT}/${series}/Vol 2.mokuro`), name).toBe(true);
          }
        }
      });
    }
  }

  for (const [server, infinity] of [
    ['answers in one request', true],
    ['is asked folder by folder', false]
  ] as const) {
    test(`beside an archive a folder without pages is no page folder (${server})`, async ({
      context
    }) => {
      const stub = new WebDavStub();
      stub.infinity = infinity;
      // Archives, a book, a text; and one that holds nothing.
      const inside: Record<string, string | null> = {
        'Vol 1': 'Ch 1.cbz',
        'Vol 2': 'raw.zip',
        'Vol 3': 'notes.txt',
        'Vol 4': null
      };
      for (const series of ['Renamed', 'Deleted', 'Series', 'Gone']) {
        for (const [volume, file] of Object.entries(inside)) {
          archived(stub, series, volume, { pages: 2 });
          const folder = `${ROOT}/${series}/${volume}`;
          stub.dir(folder);
          if (file) stub.file(`${folder}/${file}`, pageImage(0), new Date().toUTCString());
        }
      }
      const page = await connected(context, stub);
      await settled(page, stub, 1500);
      const listed = await page.evaluate(async () => {
        const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
        return unifiedCloudManager.getAllCloudVolumes().map(({ path }) => path);
      });
      expect(listed).toContain('Renamed/Vol 1/Ch 1.cbz');

      for (const [volume, file] of Object.entries(inside)) {
        const rename = (s: string): [string, ...unknown[]] => [
          'renameVolume',
          s,
          volume,
          s,
          `New ${volume}`
        ];
        expect(await runOperation(page, rename, 'Renamed'), volume).toBeNull();
        expect(
          await runOperation(page, (s) => ['deleteManagedVolume', s, volume], 'Deleted'),
          volume
        ).toBeNull();
        for (const series of ['Renamed', 'Deleted']) {
          expect(stub.files.has(`${ROOT}/${series}/${volume}.cbz`)).toBe(false);
          expect(stub.files.has(`${ROOT}/${series}/${volume}.mokuro`)).toBe(false);
          if (file) expect(stub.files.has(`${ROOT}/${series}/${volume}/${file}`)).toBe(true);
        }
        expect(stub.files.has(`${ROOT}/Renamed/New ${volume}.cbz`)).toBe(true);
        expect(stub.files.has(`${ROOT}/Renamed/New ${volume}.mokuro`)).toBe(true);
      }
      const series = (s: string): [string, ...unknown[]] => ['renameSeries', s, `New ${s}`];
      expect(await runOperation(page, series, 'Series')).toBeNull();
      expect(stub.files.has(`${ROOT}/New Series/Vol 1.cbz`)).toBe(true);
      expect(stub.files.has(`${ROOT}/New Series/Vol 1/Ch 1.cbz`)).toBe(true);
      expect(await runOperation(page, (s) => ['deleteSeriesFolder', s], 'Gone')).toBeNull();
      expect([...stub.files.keys()].filter((path) => /\/Gone\/.*\.cbz$/.test(path))).toEqual([]);
    });
  }

  test('nothing is deleted when the series cannot be listed first', async ({ context }) => {
    const stub = new WebDavStub();
    fill(stub, 'S', { folder: true, archive: true });
    const page = await connected(context, stub);
    await settled(page, stub, 1500);
    const before = snapshot(stub, `${ROOT}/S`);
    stub.statuses.set(`${ROOT}/S`, 500);
    const answers = await page.evaluate(async () => {
      const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
      const message = (error: Error) => error.message;
      return [
        await unifiedCloudManager.deleteManagedVolume('S', 'Vol 1').then(() => null, message),
        await unifiedCloudManager.deleteManagedVolume('S', 'Vol 2').then(() => null, message),
        await unifiedCloudManager.deleteSeriesFolder('S').then(() => null, message)
      ];
    });
    expect(answers).toEqual(
      Array(3).fill('Could not check the folder in WebDAV. Nothing was deleted.')
    );
    expect(snapshot(stub, `${ROOT}/S`)).toEqual(before);
  });

  test('the controls: what they offer, and what they say stays', async ({ context }) => {
    test.setTimeout(120_000);
    const stub = new WebDavStub();
    fill(stub, 'Both', { folder: true, archive: true });
    exploded(stub, 'Both', 'Vol 3', { pages: 3, number: 3 });
    const page = await connected(context, stub);
    const before = pageFoldersOf(stub, 'Both');
    const third = snapshot(stub, `${ROOT}/Both/Vol 3`);
    const dialog = page.getByTestId('confirmation-popup');

    // Never opened: nothing on it deletes it.
    await openSeries(page, 'Both');
    await expect(volumeLink(page, 'Vol 3')).toContainText('page folder');
    await expect(page.getByRole('button', { name: /delete/i })).toHaveCount(0);

    // Opened once, it has a row of its own: Shift+Delete says where to delete it.
    await volumeLink(page, 'Vol 3').click();
    await expectPage(page, 0, 3);
    await goHash(page, '#/catalog');
    await openSeries(page, 'Both');
    await volumeLink(page, 'Vol 3').hover();
    await page.keyboard.press('Shift+Delete');
    await expect(
      page.getByText('This volume is a page folder. Delete it in WebDAV itself.')
    ).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // Both copies: the archive goes, the question says what stays.
    await volumeLink(page, 'Vol 1').hover();
    await page.keyboard.press('Shift+Delete');
    await reply(page, 'Its page folder stays in WebDAV.');
    await expect.poll(() => stub.files.has(`${ROOT}/Both/Vol 1.cbz`)).toBe(false);
    await settled(page, stub, 1500);
    expect(pageFoldersOf(stub, 'Both')).toEqual(before);

    // The whole series: the archives go, two page folders stay and the user hears it.
    await page.locator('#series-menu').click();
    await page.getByRole('button', { name: 'Delete from WebDAV' }).click();
    await reply(page, '2 volumes stored as page folders stay in WebDAV.');
    await expect.poll(() => stub.files.has(`${ROOT}/Both/Vol 2.cbz`)).toBe(false);
    await settled(page, stub, 1500);
    expect(pageFoldersOf(stub, 'Both')).toEqual(before);
    expect(snapshot(stub, `${ROOT}/Both/Vol 3`)).toEqual(third);
  });
});

// ---- 8 ----

/**
 * Every request of a library without page folders, phase by phase, as recorded
 * with this very spec on `develop` at 95bb02d6, the last commit without
 * streaming: request → how often. `docs/agents/streaming.md` says how to record
 * it again.
 */
const RECORDED: Record<string, Record<string, Record<string, number>>> = JSON.parse(
  readFileSync(new URL('./fixtures/archive-library-requests.json', import.meta.url), 'utf8')
);

/** Read once or twice on `develop` too: the quick tier and the full sync race for it. */
const RACED = /^(GET|HEAD) \/mokuro-reader\/positions\.json$/;

/**
 * The first look for `history` races the library's listing on `develop` too: it
 * asks deep until the server has refused that once. How it asks says nothing.
 */
const historyListed = (line: string) =>
  line.replace(/^(PROPFIND \/mokuro-reader\/history) (1|infinity)$/, '$1 listed');
const recorded = (server: string) =>
  Object.fromEntries(
    Object.entries(RECORDED[server]).map(([phase, counts]) => [
      phase,
      Object.fromEntries(Object.entries(counts).map(([line, n]) => [historyListed(line), n]))
    ])
  );

test.describe('8. a library of archives', () => {
  function archives(infinity: boolean) {
    const stub = new WebDavStub();
    stub.infinity = infinity;
    for (const [i, series] of ['First', 'Second', 'Third'].entries()) {
      for (const volume of ['Vol 1', 'Vol 2', 'Vol 2.5']) {
        archived(stub, series, volume, { pages: 3, cover: i !== 1, number: i });
      }
    }
    const date = new Date().toUTCString();
    // What a tidy library does not have: a loose image, archives one level
    // down with images beside them, and a volume without text.
    stub.file(`${ROOT}/First/poster.jpg`, pageImage(0), date);
    archived(stub, 'Second/Extra', 'Side story', { pages: 2 });
    stub.file(`${ROOT}/Second/Extra/${pageName(0)}`, pageImage(0), date);
    archived(stub, 'Third', 'Raw', { pages: 2, mokuro: false });
    return stub;
  }

  for (const infinity of [true, false]) {
    const server = infinity ? 'infinity' : 'no infinity';
    test(`sends the requests of develop (${server})`, async ({ context }) => {
      test.setTimeout(180_000);
      const stub = archives(infinity);
      let from = 0;
      const phases: Record<string, Record<string, number>> = {};
      const phase = async (name: string) => {
        await settled(page, stub);
        const counts: Record<string, number> = {};
        for (const { method, path, depth } of stub.log.slice(from)) {
          const named = path.replace(/history\/[^/]+/, 'history/*');
          const line = historyListed([method, named, depth].filter(Boolean).join(' '));
          if (!RACED.test(line)) counts[line] = (counts[line] ?? 0) + 1;
        }
        phases[name] = counts;
        from = stub.log.length;
      };

      const page = await openApp(context, stub);
      await connect(page);
      await goHash(page, '#/catalog');
      await phase('connect');
      await page.reload();
      await phase('start');
      await openSeries(page, 'First');
      await expect(page.getByText('Vol 2.5')).toBeVisible();
      await phase('series page');
      await page.evaluate(async () => {
        const { updateProgress } = await import('/src/lib/settings/volume-data.ts');
        updateProgress('some-volume', 2, 20);
      });
      await sync(page);
      await phase('sync');
      await page.waitForTimeout(31_000);
      await editFact(page, 'First');
      await phase('fact edit');

      if (process.env.RECORD_REQUESTS) console.log(`${server}: ${JSON.stringify(phases, null, 2)}`);
      expect(phases).toEqual(recorded(server));
    });
  }

  test('shows nothing of page folders', async ({ context }) => {
    const page = await connected(context, archives(true));
    const words = /page folder|stream|for offline/i;
    for (const hash of ['#/catalog', '#/series/First', '#/cloud']) {
      await goHash(page, hash);
      await page.waitForTimeout(1500);
      expect(await page.locator('body').innerText()).not.toMatch(words);
    }
  });
});
