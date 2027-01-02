/**
 * The import test harness: one `app` fixture that puts the reader in front of a
 * test in a REAL profile and drives an import the way a person does — the
 * upload dialog, the file picker, the Import button.
 *
 * Why a persistent profile on disk, always: Playwright's default contexts are
 * private-browsing ones. There, IndexedDB and Blob storage live in RAM (so
 * every "memory" number is wrong and every "stored on disk" behaviour is
 * untested), and WebKit refuses to store a Blob in IndexedDB at all.
 */
import {
  test as base,
  chromium,
  firefox,
  webkit,
  expect,
  type Locator,
  type BrowserContext,
  type Page
} from '@playwright/test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { serveFiles, type FileServer } from './file-server';
import { MiB, TreeMemorySampler, toMiB, type MemoryWindow } from './memory';
import {
  readStoredVolumes,
  readWorkerTraffic,
  tapWorkers,
  timeUntilVolumesSaved,
  type StoredVolume,
  type WorkerTraffic
} from './page-scripts';
import { buildFixture, type BuiltFixture, type ExpectedVolume, type FixtureSpec } from './volumes';

export type Engine = 'chromium' | 'firefox' | 'webkit';

/** Where fixtures are built and cached: a real disk, shared by every test of a run. */
export const FIXTURE_ROOT = resolve(
  process.env.IMPORT_FIXTURE_DIR ?? join(import.meta.dirname, '..', '.fixtures')
);

export function fixture(spec: FixtureSpec): Promise<BuiltFixture> {
  if (!existsSync(FIXTURE_ROOT)) {
    mkdirSync(FIXTURE_ROOT, { recursive: true });
    // Regenerable bulk output: declare it, so disk-keeper cleans it up.
    writeFileSync(join(FIXTURE_ROOT, '.retention'), 'scratch 7d\n');
  }
  return buildFixture(FIXTURE_ROOT, spec);
}

export interface ImportRun {
  /** Click on Import → every expected volume's images committed. */
  milliseconds: number;
  traffic: WorkerTraffic;
  /** Linux only; null elsewhere. */
  memory: MemoryWindow | null;
}

export interface ImportOptions {
  /** How many volumes must be saved for the import to count as finished. */
  volumes?: number;
  timeoutMs?: number;
}

/** A point-in-time handle on a memory sampler (see `support/memory.ts`). */
export interface MemoryProbe {
  start(): void;
  stop(): void;
  mark(): number;
  window(from: number): MemoryWindow;
}

/**
 * What differs between a desktop browser this process launched and a browser
 * on a phone reached over adb: how files get in front of a file input, how
 * memory is read, and how everything is cleaned up.
 */
export interface ImportPlatform {
  readonly kind: 'desktop' | 'android';
  /** Answer the next file chooser `trigger` opens with `paths` (host paths; a single directory for a folder pick). */
  chooseFiles(
    page: Page,
    trigger: () => Promise<void>,
    paths: string[],
    directory: boolean
  ): Promise<void>;
  /** Delete what `chooseFiles` made the browser read from. */
  deleteSources(paths: string[]): Promise<void>;
  /** A memory sampler for this browser, or null where none is possible. */
  memory(): MemoryProbe | null;
  /** Make `localhost:<port>` of this machine reachable from the browser under the same name. */
  exposePort(port: number): Promise<void>;
  /** Quit the browser and start it again on the same profile. Not on a phone: the browser is the user's. */
  restart?(): Promise<Page>;
  close(): Promise<void>;
}

export class ImportApp {
  readonly errors: string[] = [];
  crashed = false;
  private sampler: MemoryProbe | null = null;
  private readonly servers: FileServer[] = [];

  constructor(
    readonly engine: Engine,
    readonly context: BrowserContext,
    public page: Page,
    readonly platform: ImportPlatform,
    /** Absolute: a browser reached over DevTools has no context `baseURL`. */
    readonly baseURL: string
  ) {}

  /** Watch a page for the failures a test must not sleep through. */
  private watch(page: Page): void {
    page.on('crash', () => {
      this.crashed = true;
      this.errors.push('PAGE CRASHED');
    });
    page.on('pageerror', (error) => {
      // Not the reader's: Vite's dev client inside a worker (dev server), and the
      // hosting platform's analytics script, which a local preview answers with HTML.
      if (
        /document is not defined|expected expression, got '<'|Unexpected token '<'/.test(
          error.message
        )
      ) {
        return;
      }
      this.errors.push(error.message);
    });
    page.on('console', (message) => {
      if (message.type() === 'error') this.errors.push(message.text().slice(0, 400));
      // IMPORT_E2E_DEBUG=1: the page's whole console, for finding out why an import stalls.
      if (process.env.IMPORT_E2E_DEBUG) {
        console.log(`[${this.engine} ${message.type()}] ${message.text().slice(0, 500)}`);
      }
    });
  }

  async open(): Promise<void> {
    // On the page, not the context: on a phone the context is the user's own browser.
    await this.page.addInitScript(tapWorkers);
    this.watch(this.page);
    await this.page.goto(this.baseURL);
    await this.navButtons().first().waitFor({ timeout: 60_000 });
  }

  private navButtons() {
    return this.page.locator('nav div.md\\:order-2 > button');
  }

  /**
   * Open the upload dialog from the navbar. The button has no label, in any
   * release: it is known by its icon (the same upload glyph since 1.0), and,
   * should that ever change, by what it opens.
   */
  async openUploadDialog(): Promise<void> {
    const choose = this.page.locator('dialog button', { hasText: 'choose files' });
    const byIcon = this.page.locator('nav button:has(svg path[d^="M12 3a1 1 0 0 1 .7"])');
    if ((await byIcon.count()) === 1) {
      await byIcon.click({ timeout: 10_000 });
      await choose.waitFor({ state: 'visible', timeout: 10_000 });
      return;
    }
    const buttons = this.navButtons();
    for (let i = (await buttons.count()) - 1; i >= 0; i--) {
      await buttons
        .nth(i)
        .click({ timeout: 3000 })
        .catch(() => {});
      try {
        await choose.waitFor({ state: 'visible', timeout: 800 });
        return;
      } catch {
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(150);
      }
    }
    throw new Error('the upload dialog never opened');
  }

  /** Pick the fixture in the upload dialog (files, or a folder) without importing yet. */
  async pick(built: BuiltFixture): Promise<void> {
    await this.openUploadDialog();
    const directory = 'directory' in built.pick;
    const button = this.page.locator('dialog button', {
      hasText: directory ? 'choose folder' : 'choose files'
    });
    await this.platform.chooseFiles(
      this.page,
      () => button.click(),
      'directory' in built.pick ? [built.pick.directory] : built.pick.files,
      directory
    );
  }

  /** Put the file at `path` into the `<input type=file>` matching `selector`. */
  async setInputFile(selector: string, path: string): Promise<void> {
    const input = this.page.locator(selector);
    await this.platform.chooseFiles(
      this.page,
      () => input.evaluate((el) => (el as HTMLInputElement).click()),
      [path],
      false
    );
  }

  /** Delete the files an import read from (the fixture's own files: use a `copyFixture`). */
  deleteSources(built: BuiltFixture): Promise<void> {
    return this.platform.deleteSources(built.sources);
  }

  /**
   * Import `built` through the dialog and wait until its volumes are saved.
   * Fails fast — with the reason — when the tab dies or nothing is saved.
   */
  async import(built: BuiltFixture, options: ImportOptions = {}): Promise<ImportRun> {
    return this.measure(built, options, async () => {
      await this.pick(built);
      return this.page.locator('dialog button', { hasText: /^\s*Import\s*$/ }).first();
    });
  }

  /**
   * Import `built` by LINK: its files served over HTTP as somebody's server
   * would, fetched by the reader itself (`#/upload?cbz=…`), confirmed in the
   * prompt. For fixtures that are one archive, with or without files beside it.
   */
  async importLink(built: BuiltFixture, options: ImportOptions = {}): Promise<ImportRun> {
    if (!('files' in built.pick)) throw new Error('a link names an archive, not a folder');
    const archive = built.pick.files.find((path) => /\.(cbz|zip)$/i.test(path));
    if (!archive) throw new Error('no archive in this fixture');
    // Two folders up: the reader takes the series from the folder the archive is in.
    const server = await serveFiles(dirname(dirname(archive)));
    this.servers.push(server);
    await this.platform.exposePort(server.port);
    const url = `${server.origin}/${[basename(dirname(archive)), basename(archive)].map(encodeURIComponent).join('/')}`;
    return this.measure(built, options, async () => {
      await this.page.goto(`${this.baseURL}/#/upload?cbz=${encodeURIComponent(url)}`);
      return this.page.locator('[data-testid="confirmation-popup"] button', {
        hasText: /^\s*Import\s*$/
      });
    });
  }

  /** `prepare` brings up the button that starts the import; this clicks it and waits for the volumes. */
  private async measure(
    built: BuiltFixture,
    options: ImportOptions,
    prepare: () => Promise<Locator>
  ): Promise<ImportRun> {
    const expected = options.volumes ?? built.volumes.length;
    const before = await this.savedVolumeCount();
    const importButton = await prepare();
    await importButton.waitFor({ state: 'visible', timeout: 30_000 });

    const from = this.sampler?.mark() ?? null;
    const timed = this.page.evaluate(timeUntilVolumesSaved, before + expected);
    let settled: { ms: number } | { error: unknown } | null = null;
    timed.then(
      (ms) => (settled = { ms }),
      (error) => (settled = { error })
    );
    await importButton.click();

    // Image-only volumes stop at a review step: approve it, as a user would. Only an
    // ENABLED button: clicking a disabled one waits, silently, for the rest of the test.
    const approve = this.page
      .locator('[data-testid="image-only-review"] button:not([disabled])')
      .filter({ hasText: /^\s*Import\s*$/ });
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    while (settled === null) {
      if (this.crashed) throw new Error('the tab crashed during the import (out of memory?)');
      if (Date.now() > deadline) {
        throw new Error(
          `import did not save ${expected} volume(s) in time; page errors: ${this.errors.slice(-5).join(' | ') || 'none'}`
        );
      }
      if (
        await approve
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        await approve
          .first()
          .click({ timeout: 2_000 })
          .catch(() => {});
      }
      await this.page.waitForTimeout(100);
    }
    const done = settled as { ms: number } | { error: unknown };
    if ('error' in done) {
      throw this.crashed
        ? new Error('the tab crashed during the import (out of memory?)')
        : done.error;
    }
    // Let the tail of the work (thumbnail, catalog refresh, garbage) show up in the peak.
    await this.page.waitForTimeout(750);
    return {
      milliseconds: done.ms,
      traffic: await this.page.evaluate(readWorkerTraffic),
      memory: from === null ? null : this.sampler!.window(from)
    };
  }

  private savedVolumeCount(): Promise<number> {
    return this.page.evaluate(
      () =>
        new Promise<number>((done) => {
          const open = indexedDB.open('mokuro_v3');
          open.onupgradeneeded = () => open.transaction?.abort();
          open.onerror = () => done(0);
          open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains('volume_files')) {
              db.close();
              return done(0);
            }
            const request = db.transaction('volume_files').objectStore('volume_files').count();
            request.onsuccess = () => {
              db.close();
              done(request.result);
            };
            request.onerror = () => {
              db.close();
              done(0);
            };
          };
        })
    );
  }

  /** What is stored, read back from IndexedDB with every page hashed. */
  stored(): Promise<StoredVolume[]> {
    return this.page.evaluate(readStoredVolumes);
  }

  /** A full page load in the same profile: what is read afterwards came from disk. */
  async reload(): Promise<void> {
    await this.page.reload();
    await this.navButtons().first().waitFor({ timeout: 60_000 });
  }

  /**
   * The browser itself quit and started again, same profile. More than `reload`:
   * WebKit serves a stored Blob from its source for as long as the source lives,
   * which can be past a page load.
   */
  async restart(): Promise<void> {
    if (!this.platform.restart) throw new Error('this browser cannot be restarted');
    this.page = await this.platform.restart();
    await this.open();
  }

  /** Start sampling the browser's memory. Call before the first measured import. */
  startMemory(): void {
    this.sampler = this.platform.memory();
    this.sampler?.start();
  }

  stopMemory(): void {
    this.sampler?.stop();
  }

  /** Close the browser (or tab) and delete everything the test stored. */
  async close(): Promise<void> {
    this.stopMemory();
    await Promise.all(this.servers.map((server) => server.close()));
    await this.platform.close();
  }
}

/** Assert that exactly `expected` was stored, page for page, byte for byte. */
export function expectStored(stored: StoredVolume[], expected: ExpectedVolume[]): void {
  const describe = (v: { seriesTitle: string; volumeTitle: string }) =>
    `${v.seriesTitle} / ${v.volumeTitle}`;
  expect(stored.map((v) => v.volumeTitle).sort(), 'volumes stored').toEqual(
    expected.map((v) => v.volumeTitle).sort()
  );
  for (const want of expected) {
    const got = stored.find((v) => v.volumeTitle === want.volumeTitle)!;
    const label = describe(want);
    expect(got.seriesTitle, `${label}: series title`).toBe(want.seriesTitle);
    if (want.volumeUuid) expect(got.volumeUuid, `${label}: uuid`).toBe(want.volumeUuid);
    expect(got.pageCount, `${label}: page_count`).toBe(want.pages.length);
    expect(got.hasThumbnail, `${label}: has a thumbnail`).toBe(true);
    if (want.hasOcr) {
      expect(got.ocrPages, `${label}: OCR pages`).toBe(want.pages.length);
      expect(got.characterCount, `${label}: characters`).toBe(want.characters);
    } else {
      expect(got.mokuroVersion, `${label}: image-only has no mokuro version`).toBe('');
    }
    // Byte-identical pages, by content: a swapped, truncated or empty page fails here.
    const key = (p: { name: string; size: number; sha256: string }) =>
      `${p.name} ${p.size} ${p.sha256}`;
    expect(
      got.pages.map((p) => key({ ...p, name: p.path.split('/').pop()! })).sort(),
      `${label}: stored pages`
    ).toEqual(want.pages.map(key).sort());
  }
}

export interface ImportFixtures {
  app: ImportApp;
}

const browserTypes = { chromium, firefox, webkit };

/**
 * The reader at `baseURL` in a fresh profile at `profileDir` — which must be on
 * a real disk (never the OS temp dir: that is a tmpfs here). `close()` removes it.
 */
export async function launchImportApp(
  engine: Engine,
  profileDir: string,
  baseURL: string,
  options: { incognito?: boolean } = {}
): Promise<ImportApp> {
  if (process.env.IMPORT_ANDROID_SERIAL) {
    const { launchAndroidImportApp } = await import('./android');
    return launchAndroidImportApp(process.env.IMPORT_ANDROID_SERIAL, baseURL);
  }
  rmSync(profileDir, { recursive: true, force: true });
  const executable =
    engine === 'chromium' && process.env.E2E_CHROMIUM
      ? { executablePath: process.env.E2E_CHROMIUM }
      : {};
  const contextOptions = { baseURL, viewport: { width: 1280, height: 900 } };
  // An incognito window, on purpose: storage in memory, and (in Chromium) a stored
  // file-backed Blob kept as a reference to its source. Never for memory numbers.
  const browser = options.incognito ? await browserTypes[engine].launch(executable) : null;
  const launch = () =>
    browserTypes[engine].launchPersistentContext(profileDir, { ...contextOptions, ...executable });
  let context = browser ? await browser.newContext(contextOptions) : await launch();
  const page = context.pages()[0] ?? (await context.newPage());
  const platform: ImportPlatform = {
    kind: 'desktop',
    async chooseFiles(page, trigger, paths, directory) {
      const chooser = page.waitForEvent('filechooser');
      await trigger();
      await (await chooser).setFiles(directory ? paths[0] : paths);
    },
    async deleteSources(paths) {
      for (const path of paths) rmSync(path, { force: true });
    },
    memory: () => (process.platform === 'linux' ? new TreeMemorySampler(profileDir) : null),
    async exposePort() {},
    async restart() {
      await context.close();
      context = await launch();
      return context.pages()[0] ?? (await context.newPage());
    },
    async close() {
      await context.close().catch(() => {});
      await browser?.close().catch(() => {});
      // A profile holds a copy of everything imported: do not leave gigabytes behind.
      rmSync(profileDir, { recursive: true, force: true });
    }
  };
  const app = new ImportApp(engine, context, page, platform, baseURL);
  await app.open();
  return app;
}

export const test = base.extend<ImportFixtures>({
  app: async ({ browserName, baseURL }, use, testInfo) => {
    const app = await launchImportApp(browserName, testInfo.outputPath('profile'), baseURL!);
    try {
      await use(app);
    } finally {
      await app.close();
    }
  }
});

export { expect, MiB, toMiB };
