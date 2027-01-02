import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateRawSync } from 'node:zlib';
import {
  deflatedZeros,
  zipBytes,
  type RawEntry
} from '../../src/lib/import/__tests__/helpers/raw-zip';
import { expect, test, type ImportApp } from './support/app';
import type { BuiltFixture } from './support/volumes';

/**
 * Archives built to cost more than they weigh (`src/lib/import/archive-limits.ts`),
 * dropped on the real thing: each ends in an error that names the file, saves
 * nothing, and leaves no scratch space behind.
 */
const MiB = 2 ** 20;
const GiB = 2 ** 30;
const run = new Uint8Array(
  deflateRawSync(new Uint8Array(16 * MiB), { finishFlush: constants.Z_FULL_FLUSH })
);
const page = (i: number) => `${String(i).padStart(7, '0')}.png`;

const BOMBS: { name: string; entries: () => RawEntry[]; cut?: number; error: RegExp }[] = [
  {
    name: 'zeros-10gb',
    entries: () => [
      { name: page(0), data: deflatedZeros(10 * GiB, run), method: 8, declared: 10 * GiB }
    ],
    error: /Unpacks to far too much/
  },
  {
    // Large enough together for the scratch-file lane, where there is one.
    name: 'lying-headers',
    entries: () => {
      const data = deflatedZeros(2 * GiB, run);
      return Array.from({ length: 5 }, (_, i) => ({
        name: page(i),
        data,
        method: 8,
        declared: 20 * MiB
      }));
    },
    error: /No readable pages/
  },
  {
    name: 'overlapping',
    entries: () => [
      { name: page(0), data: deflatedZeros(16 * MiB, run), method: 8, declared: 16 * MiB },
      ...Array.from({ length: 999 }, (_, i) => ({ name: page(i + 1), sameAs: 0 }))
    ],
    error: /Unpacks to far too much/
  },
  {
    // Under what an archive may grow by, but all of it would be held in memory at once.
    name: 'ocr-files',
    entries: () => {
      const data = deflatedZeros(96 * MiB, run);
      return Array.from({ length: 10 }, (_, i) => ({
        name: `vol ${i}.mokuro`,
        data,
        method: 8,
        declared: 96 * MiB
      }));
    },
    error: /Too much text/
  },
  {
    name: 'million-entries',
    entries: () => Array.from({ length: 1_000_000 }, (_, i) => ({ name: page(i) })),
    error: /Too many files/
  },
  {
    name: 'encrypted',
    entries: () => [{ name: page(0), data: new Uint8Array(5000), encrypted: true }],
    error: /Protected with a password/
  },
  {
    name: 'unsupported-method',
    entries: () => [{ name: page(0), data: new Uint8Array(5000), method: 14, declared: 9000 }],
    error: /Unsupported compression/
  },
  {
    name: 'truncated',
    entries: () =>
      Array.from({ length: 9 }, (_, i) => ({ name: page(i), data: new Uint8Array(9e4) })),
    cut: 0.6,
    error: /Damaged or not a ZIP archive/
  }
];

/** Directories left in the import's scratch space. */
const scratchLeft = (app: ImportApp) =>
  app.page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const scratch = await root.getDirectoryHandle('import-scratch');
      const names: string[] = [];
      const keys = (scratch as unknown as { keys(): AsyncIterable<string> }).keys();
      for await (const name of keys) names.push(name);
      return names;
    } catch {
      return [];
    }
  });

for (const bomb of BOMBS) {
  test(`refuses ${bomb.name}, by name, and cleans up`, async ({ app }, testInfo) => {
    const bytes = zipBytes(bomb.entries());
    const dir = testInfo.outputPath('bomb');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${bomb.name}.cbz`);
    writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length * (bomb.cut ?? 1))));
    const picked: BuiltFixture = {
      spec: { name: bomb.name, shape: 'image-only' },
      pick: { files: [file] },
      sources: [file],
      pageBytes: 0,
      pickedBytes: bytes.length,
      volumes: []
    };

    await app.pick(picked);
    const memory = app.platform.memory();
    memory?.start();
    const mark = memory?.mark() ?? 0;
    const started = Date.now();
    await app.page
      .locator('dialog button', { hasText: /^\s*Import\s*$/ })
      .first()
      .click();
    const error = app.page.getByText(bomb.error).first();
    const approve = app.page
      .locator('[data-testid="image-only-review"] button:not([disabled])')
      .filter({ hasText: /^\s*Import\s*$/ })
      .first();
    const tasks = app.page.getByTitle('Show background tasks');
    await expect(async () => {
      if (await approve.isVisible()) await approve.click({ timeout: 1000 });
      // The task list says why, once it is opened; the pill alone does not.
      if (await tasks.isVisible()) await tasks.click({ timeout: 1000 });
      await expect(error).toBeVisible({ timeout: 200 });
    }).toPass({ timeout: 90_000 });
    const seconds = (Date.now() - started) / 1000;
    await expect(error).toContainText(`${bomb.name}.cbz`);
    const window = memory?.window(mark);
    memory?.stop();
    console.log('[import-limits]', bomb.name, `${seconds.toFixed(1)} s`, JSON.stringify(window));

    expect(app.crashed).toBe(false);
    // Whole gigabytes are what these ask for; listing a hundred thousand entries is the dearest.
    if (window) expect(window.growth.tree).toBeLessThan(GiB);
    expect(await app.stored()).toEqual([]);
    await expect.poll(() => scratchLeft(app)).toEqual([]);
  });
}
