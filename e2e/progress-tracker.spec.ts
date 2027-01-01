import { test, expect, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';

/**
 * E2E for the reading-goals progress tracker (PR #270, integrated onto v1.9.1).
 *
 * Seed-and-render against the REAL app: the actual Dexie catalog rows and the
 * actual `volumes` localStorage map are written, then the real tracker view is
 * asserted on. Nothing here stubs the goals module.
 *
 * The three things worth proving in a browser rather than jsdom:
 *  1. Visiting the tracker does not rescale the rest of the app (the `--spacing`
 *     leak — a computed-style fact, invisible to a unit test).
 *  2. A volume finished on ANOTHER device, whose pages were never downloaded
 *     here, is counted by the goal ring AND listed under Completed. Those two
 *     used to disagree.
 *  3. `completedAt` survives a reload and reaches `volume-data.json`'s shape.
 */

const ALLOWED_CONSOLE = [
  /\[vite\]/i,
  /Unexpected token '<'/,
  /_vercel\/insights/i,
  /Failed to load resource/i,
  /favicon/i
];

function watchConsole(page: Page) {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (ALLOWED_CONSOLE.some((re) => re.test(text))) return;
    errors.push(text);
  });
  page.on('pageerror', (err) => {
    const text = String(err);
    // Same allowlist as the console channel: `@vercel/analytics`' inject()
    // requests a script that only exists on Vercel, and the SPA catchall
    // answers with index.html, which the browser tries to parse as JS.
    if (ALLOWED_CONSOLE.some((re) => re.test(text))) return;
    errors.push(text);
  });
  return errors;
}

async function seedVolumes(
  page: Page,
  rows: Array<{ uuid: string; series: string; title: string; pageCount?: number | null }>
) {
  await page.evaluate(async (specs) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    const { generateDeterministicUUID } = await import('/src/lib/util/series-extraction.ts');

    for (const spec of specs) {
      // `pageCount: null` means "this device has no row at all" — the cloud-only
      // case. Anything else gets a real catalog row.
      if (spec.pageCount === null) continue;
      await db.volumes.put({
        volume_uuid: spec.uuid,
        series_uuid: generateDeterministicUUID(spec.series),
        series_title: spec.series,
        volume_title: spec.title,
        mokuro_version: '0.4.11',
        page_count: spec.pageCount ?? 180,
        character_count: 4000,
        page_char_counts: []
      });
    }
  }, rows);
}

/** Write the reading records the way the app itself serializes them. */
async function seedReadingState(page: Page, map: Record<string, unknown>) {
  await page.evaluate((entries) => {
    window.localStorage.setItem('volumes', JSON.stringify(entries));
  }, map);
}

async function goHash(page: Page, hash: string) {
  const expected = hash.replace(/^#\//, '').split(/[/?]/)[0] || 'catalog';
  await expect
    .poll(
      async () => {
        await page.evaluate((h) => {
          if (window.location.hash === h) window.dispatchEvent(new HashChangeEvent('hashchange'));
          else window.location.hash = h;
        }, hash);
        return page.evaluate(async () => {
          const { currentView } = await import('/src/lib/util/hash-router.ts');
          let view: { type?: string } | undefined;
          currentView.subscribe((v: { type?: string }) => (view = v))();
          return view?.type ?? null;
        });
      },
      { timeout: 20000, message: `the router never navigated to ${hash}` }
    )
    .toBe(expected);
  if (expected === 'progress-tracker') {
    // The store names the view before its lazy chunk (and its CSS) has
    // mounted; wait for the view itself, not a fixed time.
    await expect(page.getByRole('heading', { name: 'Progress Tracker', level: 1 })).toBeVisible({
      timeout: 20000
    });
  }
  await page.waitForTimeout(900);
}

// A date the goal counts on any day of the year: `month` twelfths of the way from
// 1 January to now. A real calendar month would still lie ahead early in the year,
// and the app does not count a completion dated in the future.
const YEAR_START = new Date(new Date().getFullYear(), 0, 1).getTime();
const inThisYear = (month: number) =>
  new Date(YEAR_START + ((Date.now() - YEAR_START) * month) / 12).toISOString();

test.describe('progress tracker', () => {
  test('visiting the tracker does not rescale the rest of the app', async ({ page }) => {
    // The tracker's lazy chunk used to inject `:root { --spacing: 5px }`.
    // Svelte does not scope `:root`, and Tailwind v4 compiles every numeric
    // spacing utility to `calc(var(--spacing) * N)`, so every padding, margin,
    // gap and icon in the app grew 25% for the rest of the session.
    const errors = watchConsole(page);
    await gotoApp(page);

    const before = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--spacing').trim()
    );
    expect(before).toBe('0.25rem');

    await goHash(page, '#/progress-tracker');

    const after = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--spacing').trim()
    );
    expect(after, 'the tracker chunk redefined the global spacing scale').toBe('0.25rem');

    // And still 0.25rem after navigating away — the stylesheet stays loaded.
    await goHash(page, '#/catalog');
    expect(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--spacing').trim()
      )
    ).toBe('0.25rem');

    expect(errors).toEqual([]);
  });

  test('a user who never opens the tracker gets no goals state at all', async ({ page }) => {
    // The three goals stores evaluate at boot (+layout.svelte imports the barrel
    // for initGoalsLifecycle) and each used to write its just-loaded value
    // straight back, because Svelte calls a subscriber synchronously on
    // subscribe. That is a JSON.stringify plus a synchronous localStorage write
    // per store, on the boot path, for everyone — and it minted goals state for
    // users who have no goals.
    const errors = watchConsole(page);
    await gotoApp(page);

    const keys = await page.evaluate(() =>
      ['goalsData', 'goalSettings', 'goalSnapshots'].filter(
        (k) => window.localStorage.getItem(k) !== null
      )
    );
    expect(keys, 'boot wrote goals keys for a user with no goals').toEqual([]);
    expect(errors).toEqual([]);
  });

  test('opening the tracker is what creates the goal, and it persists', async ({ page }) => {
    const errors = watchConsole(page);
    await gotoApp(page);
    await goHash(page, '#/progress-tracker');

    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem('goalsData')), {
        timeout: 10000,
        message: 'opening the tracker did not mint the default goal'
      })
      .not.toBeNull();
    const stored = await page.evaluate(() =>
      JSON.parse(window.localStorage.getItem('goalsData') || 'null')
    );

    const target = stored.targets[Object.keys(stored.targets)[0]];
    expect(target.targetVolumes).toBe(52);
    // Stamped at the epoch: a placeholder must lose to a real goal set on any
    // other device, or the first sync silently overwrites it.
    expect(target.lastUpdated).toBe('1970-01-01T00:00:00.000Z');

    expect(errors).toEqual([]);
  });

  test('a volume finished on another device is both counted and listed', async ({ page }) => {
    const errors = watchConsole(page);
    await gotoApp(page);

    // `cloud-only` has NO catalog row: pages never downloaded here, so its page
    // count is unknown. Its reading record says it was finished in March.
    await seedVolumes(page, [
      { uuid: 'local-done', series: 'Local Series', title: 'Volume 1' },
      { uuid: 'cloud-only', series: 'Cloud Series', title: 'Volume 1', pageCount: null },
      { uuid: 'in-progress', series: 'Local Series', title: 'Volume 2' }
    ]);
    await seedReadingState(page, {
      'local-done': {
        progress: 180,
        completed: true,
        completedAt: inThisYear(2),
        lastProgressUpdate: inThisYear(2),
        series_title: 'Local Series',
        volume_title: 'Volume 1'
      },
      'cloud-only': {
        progress: 200,
        completed: true,
        completedAt: inThisYear(3),
        lastProgressUpdate: inThisYear(3),
        series_title: 'Cloud Series',
        volume_title: 'Volume 1'
      },
      'in-progress': {
        progress: 90,
        lastProgressUpdate: inThisYear(6),
        series_title: 'Local Series',
        volume_title: 'Volume 2'
      }
    });

    // A fresh boot of the seeded state, waited for until the router owns the
    // URL: a fixed sleep after reload() raced SvelteKit's start(), whose
    // replaceState could wipe the hash set right after it.
    await gotoApp(page);
    await goHash(page, '#/progress-tracker');

    const counts = await page.evaluate(async () => {
      const { activeGoalProgress } = await import('/src/lib/goals/index.ts');
      let value: Record<string, number> | undefined;
      activeGoalProgress.subscribe((v: Record<string, number>) => (value = v))();
      return value!;
    });

    // Both completions count, including the one this device has no pages for.
    expect(counts.completedVolumes).toBe(2);

    const body = await page.locator('body').innerText();
    expect(body).toContain('Completed Volumes');
    // The header's number and the list below it agree: both titles are listed.
    expect(body).toContain('Currently Reading');

    const listed = await page.evaluate(async () => {
      const mod = await import('/src/lib/views/progress-tracker-helpers.ts');
      const { volumes } = await import('/src/lib/settings/volume-data.ts');
      const { volumesWithPlaceholders } = await import('/src/lib/catalog/index.ts');
      const { activeGoalPeriod } = await import('/src/lib/goals/index.ts');

      const read = <T>(store: { subscribe: (fn: (v: T) => void) => () => void }): T => {
        let v!: T;
        store.subscribe((x: T) => (v = x))();
        return v;
      };

      const vols = read<Record<string, never>>(volumes);
      const catalog = read<Record<string, { page_count?: number }> | undefined>(
        volumesWithPlaceholders
      );
      const entries = Object.entries(vols) as [string, never][];
      const stats = mod.computeVolumeStats(entries, catalog ?? {}, {});
      const buckets = mod.bucketVolumes(entries, stats, read(activeGoalPeriod), null);
      return {
        completed: buckets.completedVolumes.map(([id]: [string, unknown]) => id).sort(),
        reading: buckets.currentlyReading.map(([id]: [string, unknown]) => id).sort()
      };
    });

    expect(listed.completed).toEqual(['cloud-only', 'local-done']);
    expect(errors).toEqual([]);
  });

  test('a not-on-device volume is listed but does not link into the reader', async ({ page }) => {
    // It has progress and it counts toward the goal, so it belongs on the page.
    // What it cannot do is open — the reader has no pages for it. The card used
    // to link straight into the reader and dead-end.
    const errors = watchConsole(page);
    await gotoApp(page);

    await page.evaluate(async () => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { generateDeterministicUUID } = await import('/src/lib/util/series-extraction.ts');
      await db.volumes.put({
        volume_uuid: 'removed-1',
        series_uuid: generateDeterministicUUID('Removed Series'),
        series_title: 'Removed Series',
        volume_title: 'Volume 1',
        mokuro_version: '0.4.11',
        page_count: 180,
        character_count: 4000,
        page_char_counts: [],
        // "Remove from device": the row survives for its history.
        metadata_only: true
      });
    });
    await seedReadingState(page, {
      'removed-1': {
        progress: 90,
        lastProgressUpdate: inThisYear(6),
        series_title: 'Removed Series',
        volume_title: 'Volume 1'
      }
    });

    // A fresh boot of the seeded state, waited for until the router owns the
    // URL: a fixed sleep after reload() raced SvelteKit's start(), whose
    // replaceState could wipe the hash set right after it.
    await gotoApp(page);
    await goHash(page, '#/progress-tracker');

    const card = page.locator('.volume-card', { hasText: 'Not on device' });
    await expect(card).toHaveCount(1);

    const href = await card.locator('a').first().getAttribute('href');
    expect(href, 'a not-on-device volume still linked into the reader').not.toContain('#/reader/');

    expect(errors).toEqual([]);
  });

  test('synced progress with no catalog row does not become a wall of empty cards', async ({
    page
  }) => {
    // The shape a fresh device is in after a sync: hundreds of reading records
    // for series it has never opened, so no rows, no page counts, no covers.
    // Each one used to render a card reading "0% (0p)" in Currently Reading.
    const errors = watchConsole(page);
    await gotoApp(page);

    // One volume WITH a row, to prove the lists still work.
    await seedVolumes(page, [{ uuid: 'known', series: 'Known', title: 'Volume 1' }]);

    const records: Record<string, unknown> = {
      known: {
        progress: 90,
        lastProgressUpdate: inThisYear(6),
        series_title: 'Known',
        volume_title: 'Volume 1'
      }
    };
    for (let i = 0; i < 40; i += 1) {
      records[`ghost-${i}`] = {
        progress: 12,
        lastProgressUpdate: inThisYear(5),
        series_title: `Never Opened ${i}`,
        volume_title: 'Volume 1'
      };
    }
    await seedReadingState(page, records);

    // A fresh boot of the seeded state, waited for until the router owns the
    // URL: a fixed sleep after reload() raced SvelteKit's start(), whose
    // replaceState could wipe the hash set right after it.
    await gotoApp(page);
    await goHash(page, '#/progress-tracker');

    const cards = await page.locator('.volume-card').count();
    expect(cards, 'a card was rendered for every unresolvable progress record').toBeLessThan(5);

    const body = await page.locator('body').innerText();
    expect(body).toContain('Volume 1');
    expect(body).not.toContain('Never Opened 0');

    expect(errors).toEqual([]);
  });

  test('the reading-speed page counts and lists the volumes the tracker lists as completed', async ({
    page
  }) => {
    // The stats page asked only for the `completed` flag, so a volume finished
    // and then paged back in, or finished and restarted, was on the tracker's
    // list and missing from the stats; and its table dropped every finished
    // volume without a usable speed.
    const errors = watchConsole(page);
    await gotoApp(page);

    // Minutes ago, so every completion falls in the tracker's default period.
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const read = (minutes: number, chars: number) => ({
      chars,
      legacyStats: { time_ms: minutes * 60_000, chars, before: 1 }
    });
    const finished = (at: number) => ({
      progress: 180,
      completed: true,
      completedAt: ago(at),
      lastProgressUpdate: ago(at)
    });
    const records: Record<string, Record<string, unknown>> = {
      Flagged: { ...finished(10), ...read(100, 10_000) },
      'Paged back': {
        ...read(100, 20_000),
        progress: 44,
        completedAt: ago(20),
        lastProgressUpdate: ago(5)
      },
      'Last page': { ...read(100, 30_000), progress: 180, lastProgressUpdate: ago(30) },
      'Second to last': { ...read(100, 30_000), progress: 179, lastProgressUpdate: ago(35) },
      Restarted: {
        progress: 0,
        lastProgressUpdate: ago(5),
        legacyStats: { time_ms: 100 * 60_000, chars: 20_000, before: 1 },
        archivedReads: [
          { at: Date.now(), pages: 180, chars: 20_000, completed: true, completedAt: ago(40) }
        ]
      },
      'Image only': {
        ...finished(50),
        legacyStats: { time_ms: 30 * 60_000, chars: 0, before: 1 }
      },
      'Marked read': { ...finished(60), ...read(0, 5000) },
      'Too fast': { ...finished(70), ...read(2, 9000) },
      'Half read': { ...read(100, 5000), progress: 44, lastProgressUpdate: ago(5) }
    };
    const titles = Object.keys(records);
    await seedVolumes(
      page,
      titles.map((title) => ({ uuid: `both-${title}`, series: 'Both Views', title }))
    );
    await seedReadingState(
      page,
      Object.fromEntries(
        titles.map((title) => [
          `both-${title}`,
          {
            ...records[title],
            series_uuid: 'both-views',
            series_title: 'Both Views',
            volume_title: title
          }
        ])
      )
    );
    const completed = titles.filter((title) => title !== 'Half read').sort();

    await gotoApp(page);
    await goHash(page, '#/progress-tracker');
    const cards = page
      .getByRole('heading', { name: 'Completed Volumes', exact: true })
      .locator('xpath=../..')
      .locator('.volume-card');
    await expect(cards).toHaveCount(completed.length);
    const trackerText = (await cards.allInnerTexts()).join('\n');
    for (const title of completed) expect(trackerText).toContain(title);
    expect(trackerText).not.toContain('Half read');

    await goHash(page, '#/reading-speed');
    const card = page.getByText('Volumes Completed', { exact: true }).locator('..');
    await expect(card).toContainText(`${completed.length}`);
    await expect(card).toContainText('(5 tracked)');

    const table = page
      .getByRole('heading', { name: 'Completed Volumes', exact: true })
      .locator('..')
      .getByRole('table');
    const listed = async () =>
      (await table.locator('tbody tr td:nth-child(2)').allInnerTexts()).map((t) => t.trim());
    await expect.poll(async () => (await listed()).sort()).toEqual(completed);

    // No usable speed: a dash and why, never a number.
    const row = (title: string) => table.locator('tbody tr', { hasText: title });
    await expect(row('Image only')).toContainText('No characters recorded');
    await expect(row('Marked read')).toContainText('No reading time recorded');
    await expect(row('Too fast')).toContainText('Too fast to count');
    await expect(row('Too fast')).not.toContainText('cpm');
    await expect(row('Paged back')).toContainText('200 cpm');

    // They stay below the known speeds whichever way the column is sorted.
    const noSpeed = ['Image only', 'Marked read', 'Too fast'];
    const speedHeader = table.getByRole('columnheader', { name: /Speed/ });
    for (const first of ['Last page', 'Flagged']) {
      await speedHeader.click();
      await expect.poll(async () => (await listed())[0]).toBe(first);
      expect((await listed()).slice(-3).sort()).toEqual(noSpeed);
    }

    expect(errors).toEqual([]);
  });

  test('completedAt survives a reload and serializes into the sync shape', async ({ page }) => {
    // The old implementation side-wrote this key behind the volumes store's
    // back and it was stripped by the very next write, so nothing survived a
    // reload and nothing ever reached the cloud file.
    const errors = watchConsole(page);
    await gotoApp(page);

    await seedVolumes(page, [{ uuid: 'v1', series: 'S', title: 'Volume 1', pageCount: 10 }]);

    await page.evaluate(async () => {
      const { updateProgress } = await import('/src/lib/settings/volume-data.ts');
      updateProgress('v1', 10, 500, true);
    });
    await page.waitForTimeout(500);

    const stamped = await page.evaluate(
      () => JSON.parse(window.localStorage.getItem('volumes') || '{}').v1?.completedAt
    );
    expect(stamped, 'completedAt was not written to the volumes map').toBeTruthy();

    // Another write to the same map must not strip it.
    await page.evaluate(async () => {
      const { updateProgress } = await import('/src/lib/settings/volume-data.ts');
      updateProgress('v1', 10, 600, true);
    });
    await page.waitForTimeout(500);

    // A fresh boot of the seeded state, waited for until the router owns the
    // URL: a fixed sleep after reload() raced SvelteKit's start(), whose
    // replaceState could wipe the hash set right after it.
    await gotoApp(page);

    const afterReload = await page.evaluate(
      () => JSON.parse(window.localStorage.getItem('volumes') || '{}').v1?.completedAt
    );
    expect(afterReload, 'completedAt did not survive a reload').toBe(stamped);

    // And it is in what the sync layer would upload.
    const inSyncPayload = await page.evaluate(async () => {
      const { VolumeData } = await import('/src/lib/settings/volume-data.ts');
      const raw = JSON.parse(window.localStorage.getItem('volumes') || '{}').v1;
      return new VolumeData(raw).toJSON().completedAt;
    });
    expect(inSyncPayload).toBe(stamped);

    expect(errors).toEqual([]);
  });
});
