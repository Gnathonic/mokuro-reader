import { expect, expectStored, fixture, test } from './support/app';
import type { FixtureSpec } from './support/volumes';

/**
 * Whatever shape a volume is picked in, and however its ZIP container is laid
 * out, the import stores exactly the pages that went in — byte for byte — on
 * every engine. This is the compatibility net: a faster or leaner import path
 * that mangles, drops or swaps a page on ONE browser fails here by name.
 */

const SHAPES: FixtureSpec[] = [
  { name: 'embedded-store', shape: 'embedded', method: 'store' },
  { name: 'embedded-deflate', shape: 'embedded', method: 'deflate' },
  { name: 'sidecar-store', shape: 'sidecar', method: 'store' },
  { name: 'sidecar-deflate', shape: 'sidecar', method: 'deflate' },
  { name: 'root-store', shape: 'root', method: 'store' },
  { name: 'image-only-store', shape: 'image-only', method: 'store' },
  { name: 'image-only-deflate', shape: 'image-only', method: 'deflate' },
  { name: 'multi-volume-store', shape: 'multi-volume', method: 'store', count: 3 },
  { name: 'multi-volume-deflate', shape: 'multi-volume', method: 'deflate', count: 3 },
  { name: 'nested-store', shape: 'nested', method: 'store', count: 2 },
  { name: 'nested-deflate', shape: 'nested', method: 'deflate', count: 2 },
  { name: 'folder', shape: 'folder' }
];

/** Container layouts, each on the shape most imports take. */
const QUIRKS: FixtureSpec[] = [
  {
    name: 'descriptor-store',
    shape: 'embedded',
    method: 'store',
    quirks: { dataDescriptor: true }
  },
  {
    name: 'descriptor-deflate',
    shape: 'embedded',
    method: 'deflate',
    quirks: { dataDescriptor: true }
  },
  { name: 'zip64-store', shape: 'embedded', method: 'store', quirks: { zip64: true } },
  { name: 'zip64-deflate', shape: 'embedded', method: 'deflate', quirks: { zip64: true } },
  { name: 'extra-store', shape: 'embedded', method: 'store', quirks: { mismatchedExtra: true } },
  { name: 'extra-deflate', shape: 'sidecar', method: 'deflate', quirks: { mismatchedExtra: true } },
  { name: 'prefix-store', shape: 'embedded', method: 'store', quirks: { prefixBytes: 4096 } },
  {
    name: 'comment-store',
    shape: 'embedded',
    method: 'store',
    quirks: { comment: 'made by a test' }
  },
  { name: 'junk-store', shape: 'embedded', method: 'store', quirks: { systemFiles: true } },
  { name: 'junk-sidecar', shape: 'sidecar', method: 'deflate', quirks: { systemFiles: true } },
  {
    name: 'everything',
    shape: 'embedded',
    method: 'deflate',
    quirks: {
      dataDescriptor: true,
      zip64: true,
      mismatchedExtra: true,
      systemFiles: true,
      comment: 'x'
    }
  }
];

/**
 * Volumes past the size under which entries are simply handed over in memory
 * (`SMALL_SET_BYTES`, 64 MiB): these are the ones that go through scratch
 * space on disk, in whichever layout the engine gets.
 */
const BIG = { pages: 6, pageBytes: 12 * 2 ** 20 };
const LARGE: FixtureSpec[] = [
  { name: 'large-embedded-store', shape: 'embedded', method: 'store', ...BIG },
  { name: 'large-embedded-deflate', shape: 'embedded', method: 'deflate', ...BIG },
  { name: 'large-sidecar-deflate', shape: 'sidecar', method: 'deflate', ...BIG },
  { name: 'large-nested-deflate', shape: 'nested', method: 'deflate', count: 2, ...BIG },
  {
    name: 'large-descriptor-zip64',
    shape: 'embedded',
    method: 'deflate',
    quirks: { dataDescriptor: true, zip64: true },
    ...BIG
  }
];

for (const spec of [...SHAPES, ...QUIRKS, ...LARGE]) {
  test(`stores every page intact: ${spec.name}`, async ({ app }) => {
    test.skip(
      spec.shape === 'folder' && app.platform.kind === 'android',
      'a phone cannot pick a folder'
    );
    const built = await fixture(spec);
    await app.import(built);
    expectStored(await app.stored(), built.volumes);
  });
}

/**
 * Which way the pages travelled. Every lane stores the right bytes — the tests
 * above say so — but only these say an engine is ON the lane it is meant to be
 * on, and that a change (a user-agent string, a threshold) did not quietly move
 * it onto the one that copies everything through memory.
 */
test.describe('the lane an import takes', () => {
  /** Engines whose IndexedDB stores what a Blob designates (`storesBlobsFaithfully`). */
  const faithful = (engine: string) => engine !== 'webkit';

  test('stored pages are never sent through a worker where they can be referenced', async ({
    app
  }) => {
    const run = await app.import(
      await fixture({ name: 'embedded-store', shape: 'embedded', method: 'store' })
    );
    if (faithful(app.engine)) {
      expect(run.traffic.posted, 'no extraction worker at all').not.toContain('inflate-entries');
      expect(run.traffic.messages['inflate-entry'] ?? 0).toBe(0);
    } else {
      expect(run.traffic.messages['inflate-entry'], 'every page handed over in memory').toBe(6);
    }
  });

  test('a large packed volume goes to scratch space, not through memory', async ({ app }) => {
    const run = await app.import(
      await fixture({
        name: 'large-embedded-deflate',
        shape: 'embedded',
        method: 'deflate',
        ...BIG
      })
    );
    expect(run.traffic.posted).toContain('inflate-entries');
    if (faithful(app.engine)) {
      expect(run.traffic.messages['inflate-entry'] ?? 0, 'no page crosses as an ArrayBuffer').toBe(
        0
      );
      expect(run.traffic.largestMessageBytes).toBeLessThan(2 ** 20);
    } else {
      expect(run.traffic.messages['inflate-entry']).toBe(6);
    }
  });

  test('a small packed volume is simply handed over', async ({ app }) => {
    const run = await app.import(
      await fixture({ name: 'embedded-deflate', shape: 'embedded', method: 'deflate' })
    );
    expect(run.traffic.messages['inflate-entry']).toBe(6);
  });
});

// Known gap on develop (2026-12): a `.mokuro.gz` picked beside its archive is not
// read as that volume's OCR (it imports image-only). Cloud downloads do read it.
test.fixme('stores every page intact: sidecar-gz', async ({ app }) => {
  const built = await fixture({ name: 'sidecar-gz', shape: 'sidecar-gz', method: 'deflate' });
  await app.import(built);
  expectStored(await app.stored(), built.volumes);
});

test('pages are still there, intact, after a reload', async ({ app }) => {
  const built = await fixture({ name: 'reload', shape: 'embedded', method: 'store' });
  await app.import(built);
  await app.reload();
  expectStored(await app.stored(), built.volumes);
});
