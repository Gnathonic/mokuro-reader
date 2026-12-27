import { rmSync, statSync, truncateSync, utimesSync } from 'node:fs';
import { MiB, expect, fixture, test, type ImportApp } from './support/app';
import { copyFixture, type BuiltFixture, type FixtureSpec } from './support/volumes';

/**
 * A file that changes WHILE it is being imported: something else writes to it,
 * or its disk goes away. The rest of it cannot be read, and the import must say
 * so: it used to save the volume with placeholders for the pages it had not
 * reached yet, and call that finished.
 */

const MESSAGE = /Could not read all pages, so the volume was not added/;

/** When the file changes: once picked, at the worker's first page, or once `reads` pages were looked at. */
type Moment = 'picked' | 'first-page-unpacked' | { reads: number };

async function changeAt(app: ImportApp, moment: Moment, change: () => void): Promise<void> {
  if (moment === 'picked') return change();
  await app.page.exposeFunction('changeSource', change);
  await app.page.evaluate((at) => {
    const page = window as unknown as { changeSource(): Promise<void>; changed?: boolean };
    const once = async () => {
      if (page.changed) return;
      page.changed = true;
      await page.changeSource();
    };
    if (at === 'first-page-unpacked') {
      const Tapped = window.Worker;
      window.Worker = class extends Tapped {
        override set onmessage(handler: ((event: MessageEvent) => void) | null) {
          // One after the other: a message must not overtake the one that waits here.
          let last = Promise.resolve();
          super.onmessage = (event: MessageEvent) => {
            const type = event.data?.type;
            last = last.then(async () => {
              if (type === 'inflate-progress' || type === 'inflate-entry') await once();
              handler?.call(this as unknown as Worker, event);
            });
          };
        }
      } as typeof Worker;
      return;
    }
    // The first bytes of each page are read to learn its format.
    const read = Blob.prototype.arrayBuffer;
    let seen = 0;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      const bytes = await read.call(this);
      if (this.size === 64 && ++seen === at.reads) await once();
      return bytes;
    };
  }, moment);
}

const archiveOf = (built: BuiltFixture) =>
  built.sources.find((path) => /\.(cbz|zip)$/i.test(path)) ??
  built.sources.find((path) => /\.png$/i.test(path))!;

const CHANGES: Record<string, (path: string) => void> = {
  'cut short': (path) => truncateSync(path, Math.floor(statSync(path).size / 3)),
  touched: (path) => {
    const later = new Date(Date.now() + 60_000);
    utimesSync(path, later, later);
  },
  deleted: (path) => rmSync(path)
};

const packed = { method: 'deflate', pages: 48, pageBytes: 1.5 * MiB } as const;
const CASES: { spec: FixtureSpec; moment: Moment; change: keyof typeof CHANGES }[] = [
  {
    spec: { name: 'changed-packed', shape: 'embedded', ...packed },
    moment: 'first-page-unpacked',
    change: 'cut short'
  },
  {
    spec: { name: 'changed-packed', shape: 'embedded', ...packed },
    moment: 'first-page-unpacked',
    change: 'touched'
  },
  {
    spec: { name: 'changed-sidecar', shape: 'sidecar', ...packed },
    moment: 'first-page-unpacked',
    change: 'cut short'
  },
  // Not unpacked but pointed at: read when they are looked at, and copied when saved.
  {
    spec: { name: 'changed-stored', shape: 'embedded', method: 'store', pages: 12 },
    moment: { reads: 1 },
    change: 'cut short'
  },
  {
    spec: { name: 'changed-stored', shape: 'embedded', method: 'store', pages: 12 },
    moment: { reads: 13 },
    change: 'cut short'
  },
  {
    spec: { name: 'changed-stored', shape: 'embedded', method: 'store', pages: 12 },
    moment: { reads: 13 },
    change: 'touched'
  },
  {
    spec: { name: 'changed-folder', shape: 'folder', pages: 12 },
    moment: { reads: 13 },
    change: 'cut short'
  },
  {
    spec: { name: 'changed-folder', shape: 'folder', pages: 12 },
    moment: 'picked',
    change: 'deleted'
  }
];

for (const { spec, moment, change } of CASES) {
  const when = typeof moment === 'string' ? moment : `after ${moment.reads} reads`;
  test(`${spec.name} (${change}, ${when}): nothing incomplete is saved`, async ({
    app
  }, testInfo) => {
    test.skip(app.platform.kind === 'android', 'the file is changed from this machine');
    test.skip(
      app.engine === 'firefox' && typeof moment !== 'string' && change === 'cut short',
      'Firefox copies whatever is left of a file cut short during the save, and reports no error'
    );
    const built = copyFixture(await fixture(spec), testInfo.outputPath('picked'));
    let changed = false;
    await app.pick(built);
    await changeAt(app, moment, () => {
      changed = true;
      CHANGES[change](archiveOf(built));
    });
    await app.page
      .locator('dialog button', { hasText: /^\s*Import\s*$/ })
      .first()
      .click();
    const tasks = app.page.getByTitle('Show background tasks');
    let outcome = '';
    await expect(async () => {
      if (await tasks.isVisible()) await tasks.click({ timeout: 1000 });
      const said = await app.page.getByText(MESSAGE).first().isVisible();
      const volumes = await app.stored();
      outcome = said ? 'refused' : volumes.length > 0 ? 'saved' : '';
      expect(outcome).not.toBe('');
    }).toPass({ timeout: 12_000 });
    expect(changed).toBe(true);
    const stored = await app.stored();
    if (outcome === 'saved') {
      // An engine that does not notice, or had read it all: then every page is there.
      expect(stored[0].pages.map((page) => page.sha256)).toEqual(
        built.volumes[0].pages.map((page) => page.sha256)
      );
    } else {
      expect(stored).toEqual([]);
    }
  });
}
