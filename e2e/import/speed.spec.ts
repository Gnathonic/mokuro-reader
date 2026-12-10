import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, fixture, launchImportApp, MiB, test, toMiB } from './support/app';
import type { FixtureSpec } from './support/volumes';

/**
 * How long an import takes, here and in other builds of the reader.
 *
 * Opt-in: set IMPORT_BENCH_TARGETS to a comma-separated `label=url` list of
 * running builds (see `scripts/import-bench/serve-ref.sh`), the candidate
 * first:
 *
 *   IMPORT_BENCH_TARGETS="candidate=http://localhost:5190,v1.11.0=http://localhost:5191" \
 *     npx playwright test -c playwright.import.config.ts speed --project=chromium --workers=1
 *
 * Every scenario is imported IMPORT_BENCH_RUNS times (default 5) into each
 * target, round-robin so drift in the machine's state hits all targets alike,
 * each run in a fresh profile. The time is from the click on Import to the
 * volume's images being committed, measured inside the page. The MEDIAN is
 * compared; with IMPORT_BENCH_ASSERT=1 the first target must beat every other
 * in every scenario.
 *
 * Compare production builds only: a dev server loads the worker as hundreds of
 * unbundled modules, which swamps the import itself.
 */

const targets = (process.env.IMPORT_BENCH_TARGETS ?? '')
  .split(',')
  .filter(Boolean)
  .map((pair) => {
    const at = pair.indexOf('=');
    return { label: pair.slice(0, at), url: pair.slice(at + 1) };
  });
const RUNS = Number(process.env.IMPORT_BENCH_RUNS ?? 5);
/** A build that has not saved a volume by now cannot import that shape: recorded, not waited for. */
const BENCH_TIMEOUT = Number(process.env.IMPORT_BENCH_TIMEOUT_S ?? 120) * 1000;

/** A typical volume (200 pages of ~600 kB) and a heavy one, in the shapes people import. */
const SCENARIOS: FixtureSpec[] = [
  {
    name: 'bench-embedded-deflate',
    shape: 'embedded',
    method: 'deflate',
    pages: 200,
    pageBytes: 600_000
  },
  {
    name: 'bench-embedded-store',
    shape: 'embedded',
    method: 'store',
    pages: 200,
    pageBytes: 600_000
  },
  {
    name: 'bench-sidecar-deflate',
    shape: 'sidecar',
    method: 'deflate',
    pages: 200,
    pageBytes: 600_000
  },
  {
    name: 'bench-sidecar-store',
    shape: 'sidecar',
    method: 'store',
    pages: 200,
    pageBytes: 600_000
  },
  {
    name: 'bench-image-only-store',
    shape: 'image-only',
    method: 'store',
    pages: 200,
    pageBytes: 600_000
  },
  { name: 'bench-folder', shape: 'folder', pages: 200, pageBytes: 600_000 },
  {
    name: 'bench-heavy-deflate',
    shape: 'embedded',
    method: 'deflate',
    pages: 250,
    pageBytes: 2 * MiB
  },
  { name: 'bench-heavy-store', shape: 'embedded', method: 'store', pages: 250, pageBytes: 2 * MiB }
];

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

test.skip(targets.length === 0, 'benchmark: set IMPORT_BENCH_TARGETS');

const only = process.env.IMPORT_BENCH_ONLY;
const results: Record<string, Record<string, number[]>> = {};

for (const spec of SCENARIOS.filter((s) => !only || new RegExp(only).test(s.name))) {
  test(`import time: ${spec.name}`, async ({ browserName }, testInfo) => {
    test.setTimeout(60 * 60_000);
    const built = await fixture(spec);
    const times: Record<string, number[]> = Object.fromEntries(targets.map((t) => [t.label, []]));
    const failures: Record<string, string> = {};
    for (let run = 0; run < RUNS; run++) {
      for (const target of targets) {
        if (failures[target.label]) continue; // it cannot: once is enough
        const app = await launchImportApp(
          browserName,
          testInfo.outputPath(`profile-${target.label}-${run}`),
          target.url
        );
        try {
          // The first paint's own work (catalog, service worker install) is not the import's.
          await app.page.waitForTimeout(2500);
          const { milliseconds } = await app.import(built, { timeoutMs: BENCH_TIMEOUT });
          times[target.label].push(Math.round(milliseconds));
        } catch (error) {
          // An old build that cannot import this shape at all is a result, not a broken benchmark.
          failures[target.label] = String(error).slice(0, 200);
        } finally {
          await app.close();
        }
      }
    }
    results[spec.name] = times;
    const row: Record<string, number | null> = Object.fromEntries(
      Object.entries(times).map(([label, ms]) => [
        label,
        ms.length === RUNS ? Math.round(median(ms)) : null
      ])
    );
    console.log(
      '[import-speed]',
      JSON.stringify({
        scenario: spec.name,
        MiB: toMiB(built.pageBytes),
        engine: browserName,
        medianMs: row,
        runs: times,
        failures
      })
    );
    if (process.env.IMPORT_BENCH_ASSERT === '1' && targets.length > 1) {
      const [candidate, ...others] = targets;
      expect(
        row[candidate.label],
        `${spec.name}: ${candidate.label} imported it every time`
      ).not.toBeNull();
      for (const other of others) {
        const theirs = row[other.label];
        if (theirs === null) continue; // it could not import this at all
        expect
          .soft(
            row[candidate.label],
            `${spec.name}: ${candidate.label} vs ${other.label} (median ms)`
          )
          .toBeLessThan(theirs);
      }
    }
  });
}

test.afterAll(async ({ browserName }) => {
  if (Object.keys(results).length === 0) return;
  const dir = join('test-results', 'import-bench');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `speed-${browserName}-${Date.now()}.json`),
    JSON.stringify({ engine: browserName, runs: RUNS, targets, results }, null, 2)
  );
});
