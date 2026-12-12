import { expect, fixture, launchImportApp, MiB, test, toMiB } from './support/app';
import type { FixtureSpec } from './support/volumes';

/**
 * Importing must not cost memory in proportion to what is imported.
 *
 * Each case imports the same shape at two sizes, each in a fresh browser, and
 * compares how much anonymous memory the browser's whole process tree gained
 * at its peak. Two assertions, because either alone can be fooled:
 *
 *  - SLOPE: the extra memory of the large import over the small one is a small
 *    fraction of the extra bytes imported. A path that holds the archive (or a
 *    decoded copy of every page) scales 1:1 or worse and fails by a wide margin.
 *  - BUDGET: the large import's peak growth stays under a fixed number, so a
 *    path with a big constant cost cannot hide behind a flat slope.
 *
 * A third, structural one catches the cause rather than the symptom: no single
 * worker message carries a large share of the archive.
 *
 * Run alone (`--workers=1`): another browser importing beside it is noise.
 * Linux only (reads /proc). Sizes: IMPORT_MEMORY_SMALL_MB / IMPORT_MEMORY_LARGE_MB.
 */

const SMALL = Number(process.env.IMPORT_MEMORY_SMALL_MB ?? 128) * MiB;
const LARGE = Number(process.env.IMPORT_MEMORY_LARGE_MB ?? 512) * MiB;
const PAGE = 2 * MiB;

/** Peak growth allowed for the large import, whatever its size. */
const BUDGET = Number(process.env.IMPORT_MEMORY_BUDGET_MB ?? 200) * MiB;
/** Extra memory allowed per extra byte imported. */
const SLOPE = 0.1;
/** No worker message may carry more than this. */
const MESSAGE_LIMIT = 64 * MiB;

/**
 * WebKit is the exception, and this is its bound. It is given only pages that
 * own their bytes (`storesBlobsFaithfully`, `src/lib/import/archive-reader.ts`):
 * a stored reference to a file is not safe there. So an import's pages are in
 * memory from extraction until they are saved, and WebKit lets go of a saved
 * volume's only when it next collects garbage: memory follows the size of the
 * import, once over, plus a constant. What must never come back is a multiple
 * of it (an archive held whole beside its pages was 3x).
 */
const OWNED_BYTES_PER_BYTE = 1.5;
const ownsPageBytes = (engine: string) => engine === 'webkit';

const CASES: Omit<FixtureSpec, 'pages' | 'pageBytes'>[] = [
  { name: 'mem-embedded-store', shape: 'embedded', method: 'store' },
  { name: 'mem-embedded-deflate', shape: 'embedded', method: 'deflate' },
  { name: 'mem-sidecar-store', shape: 'sidecar', method: 'store' },
  { name: 'mem-sidecar-deflate', shape: 'sidecar', method: 'deflate' },
  { name: 'mem-image-only-store', shape: 'image-only', method: 'store' },
  { name: 'mem-image-only-deflate', shape: 'image-only', method: 'deflate' },
  { name: 'mem-nested-store', shape: 'nested', method: 'store', count: 2 },
  { name: 'mem-nested-deflate', shape: 'nested', method: 'deflate', count: 2 },
  { name: 'mem-folder', shape: 'folder' }
];

test.skip(process.platform !== 'linux', 'memory is read from /proc');

for (const spec of CASES) {
  test(`memory does not grow with size: ${spec.name}`, async ({
    browserName,
    baseURL
  }, testInfo) => {
    test.setTimeout(15 * 60_000);
    const volumes = spec.count ?? 1;
    const measure = async (label: string, bytes: number) => {
      const built = await fixture({
        ...spec,
        name: `${spec.name}-${toMiB(bytes)}`,
        pages: Math.round(bytes / volumes / PAGE),
        pageBytes: PAGE
      });
      const app = await launchImportApp(
        browserName,
        testInfo.outputPath(`profile-${label}`),
        baseURL!
      );
      try {
        // Let startup work (catalog, service worker, thumbnails) finish before the baseline.
        await app.page.waitForTimeout(3000);
        app.startMemory();
        const run = await app.import(built, { timeoutMs: 10 * 60_000 });
        expect(
          app.errors.filter((e) => /crash/i.test(e)),
          `${label}: tab survived`
        ).toEqual([]);
        expect(await app.page.evaluate(() => 1), `${label}: page still responds`).toBe(1);
        return { built, run, growth: run.memory!.growth };
      } finally {
        await app.close();
      }
    };

    const small = await measure('small', SMALL);
    const large = await measure('large', LARGE);
    const report = {
      case: spec.name,
      engine: browserName,
      smallMiB: toMiB(small.built.pageBytes),
      largeMiB: toMiB(large.built.pageBytes),
      smallGrowthMiB: toMiB(small.growth.tree),
      largeGrowthMiB: toMiB(large.growth.tree),
      largeLargestProcessGrowthMiB: toMiB(large.growth.largest),
      largeRendererGrowthMiB: toMiB(large.growth.renderers),
      largestWorkerMessageMiB: toMiB(large.run.traffic.largestMessageBytes),
      workerModes: [...new Set(large.run.traffic.posted)],
      largeSeconds: +(large.run.milliseconds / 1000).toFixed(1)
    };
    console.log('[import-memory]', JSON.stringify(report));
    await testInfo.attach('import-memory.json', {
      body: JSON.stringify(report, null, 2),
      contentType: 'application/json'
    });

    expect
      .soft(
        large.run.traffic.largestMessageBytes,
        'no worker message carries a large share of the archive'
      )
      .toBeLessThanOrEqual(MESSAGE_LIMIT);
    if (ownsPageBytes(browserName)) {
      expect
        .soft(
          large.growth.tree,
          `peak memory growth importing ${toMiB(large.built.pageBytes)} MiB, pages held in memory once`
        )
        .toBeLessThanOrEqual(OWNED_BYTES_PER_BYTE * large.built.pageBytes + BUDGET);
      return;
    }
    expect
      .soft(
        large.growth.tree - small.growth.tree,
        `memory grew ${toMiB(large.growth.tree - small.growth.tree)} MiB for ${toMiB(large.built.pageBytes - small.built.pageBytes)} MiB more imported`
      )
      .toBeLessThanOrEqual(SLOPE * (large.built.pageBytes - small.built.pageBytes));
    expect
      .soft(large.growth.tree, `peak memory growth importing ${toMiB(large.built.pageBytes)} MiB`)
      .toBeLessThanOrEqual(BUDGET);
  });
}
