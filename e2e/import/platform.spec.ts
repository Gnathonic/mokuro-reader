import { writeFileSync } from 'node:fs';
import { expect, test, type ImportApp } from './support/app';
import { noiseBytes } from './support/images';

/**
 * The browser behaviours a copy-free import stands on, each tested on its own.
 *
 * These are not tests of the reader. They are the canary for a NEW browser,
 * browser version or device: when an import misbehaves there, the failing test
 * here names which platform assumption broke — and when all of these pass and
 * an import still fails, the bug is ours.
 *
 * Everything runs on the app's own origin, under its Content-Security-Policy.
 */

const SIZE = 3 * 2 ** 20;

/**
 * WebKit (seen in 27.2, GTK/WPE): a SLICE of a file-backed Blob put in IndexedDB
 * is stored as the WHOLE file. It reads back correctly until the page is
 * reloaded, so it cannot be detected at run time — the import therefore only
 * stores slices on engines these tests show doing it right (`archive-reader.ts`,
 * `storesBlobsFaithfully`). When this expectation starts failing, WebKit was
 * fixed and can join them.
 */
const WEBKIT_SLICES = 'WebKit stores the whole file for a slice of a file';

/**
 * WebKit again: it copies a stored Blob some time AFTER the transaction reports
 * complete, and until the page is reloaded serves it from its SOURCE. Delete
 * the source straight after the save and the page is unreadable for the rest of
 * the session — and, when the copy had not happened yet, for good. So there the
 * import uses no scratch space: every page is a Blob that owns its bytes.
 */
const WEBKIT_SOURCE_TIED = 'WebKit serves a stored Blob from its source until the page is reloaded';

/**
 * And again: a Blob read from a row and put back into it (any change to the row:
 * IndexedDB writes whole rows) still reads from its old file, which WebKit deletes
 * with the old row. The Blob cannot be read or stored again until the browser is
 * quit. So there a volume's cover is written as a copy (`catalog/owned-cover.ts`),
 * which can go when this expectation starts failing. WebKit bugs 235687 and 240216.
 */
const WEBKIT_REWRITE = 'WebKit deletes the file a rewritten Blob still reads from';

/** Runs in the page: store `blobs` in a scratch database, one row each. */
async function storeBlobs(blobs: Blob[]): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('import-platform-probe', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('blobs');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      blobs.forEach((blob, i) => tx.objectStore('blobs').put(blob, i));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    });
    return 'stored';
  } catch (error) {
    return `failed: ${String(error)}`;
  } finally {
    db.close();
  }
}

interface StoreInPage {
  storeBlobs: typeof storeBlobs;
}

/**
 * Give the page `storeBlobs`, for what is evaluated there next to call. By the
 * test driver, which the page's policy does not bind: code in the page cannot
 * build a function from a string (`csp-policy.js`, the script floor).
 */
async function installStoreBlobs(app: ImportApp): Promise<void> {
  await app.page.evaluate(`void (window.storeBlobs = ${storeBlobs.toString()})`);
}

/** Runs in the page: hash every stored blob, in key order. */
async function hashStoredBlobs(): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('import-platform-probe', 1);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const blobs = await new Promise<Blob[]>((resolve, reject) => {
    const request = db.transaction('blobs').objectStore('blobs').getAll();
    request.onsuccess = () => resolve(request.result as Blob[]);
    request.onerror = () => reject(request.error);
  });
  db.close();
  const out: string[] = [];
  for (const blob of blobs) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      out.push(Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''));
    } catch (error) {
      out.push(`unreadable: ${String(error)}`);
    }
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(bytes).digest('hex');
}

test('a slice of a picked file can be stored in IndexedDB and outlives the file', async ({
  app
}, testInfo) => {
  test.fail(app.engine === 'webkit', WEBKIT_SLICES);
  const path = testInfo.outputPath('picked.bin');
  const bytes = noiseBytes(SIZE, 42);
  writeFileSync(path, bytes);
  const ranges: [number, number][] = [
    [0, 1000],
    [1000, 1_500_000],
    [1_500_000, SIZE]
  ];

  await app.page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'platform-probe-input';
    document.body.append(input);
  });
  await app.setInputFile('#platform-probe-input', path);
  await installStoreBlobs(app);
  const stored = await app.page.evaluate(async (ranges) => {
    const file = (document.getElementById('platform-probe-input') as HTMLInputElement).files![0];
    const store = (window as unknown as StoreInPage).storeBlobs;
    // Exactly what an import would store: a named File wrapping a range of the picked file.
    return store(
      ranges.map(
        ([from, to], i) => new File([file.slice(from, to)], `page-${i}.png`, { type: 'image/png' })
      )
    );
  }, ranges);
  expect(stored, 'IndexedDB accepted slices of a file on disk').toBe('stored');

  await app.platform.deleteSources([path]);
  await app.reload();
  const hashes = await app.page.evaluate(hashStoredBlobs);
  expect(hashes, 'the stored slices are copies: intact after the file is deleted').toEqual(
    await Promise.all(ranges.map(([from, to]) => sha256Hex(bytes.subarray(from, to))))
  );
});

test('a worker can write an origin-private scratch file whose slices can be stored and outlive it', async ({
  app
}) => {
  test.fail(app.engine === 'webkit', WEBKIT_SLICES);
  await installStoreBlobs(app);
  const result = await app.page.evaluate(async (size) => {
    if (!navigator.storage?.getDirectory) return { step: 'no navigator.storage.getDirectory' };
    const workerSource = `
        self.onmessage = async (event) => {
          try {
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle(event.data.name, { create: true });
            const access = await handle.createSyncAccessHandle();
            access.truncate(event.data.size);
            const chunk = new Uint8Array(65536);
            // Written out of order, at explicit offsets: how entries inflated in parallel land.
            const offsets = [];
            for (let at = 0; at < event.data.size; at += chunk.length) offsets.push(at);
            offsets.reverse();
            for (const at of offsets) {
              const length = Math.min(chunk.length, event.data.size - at);
              for (let i = 0; i < length; i++) chunk[i] = (at + i * 31) & 0xff;
              access.write(chunk.subarray(0, length), { at });
            }
            access.flush();
            access.close();
            self.postMessage({ ok: true });
          } catch (error) {
            self.postMessage({ ok: false, error: String(error) });
          }
        };`;
    const worker = new Worker(
      URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
    );
    const name = 'platform-probe.scratch';
    const wrote = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = (event) => resolve({ ok: false, error: `worker error: ${event.message}` });
      worker.postMessage({ name, size });
    });
    worker.terminate();
    if (!wrote.ok) return { step: `worker could not write the scratch file: ${wrote.error}` };

    const root = await navigator.storage.getDirectory();
    const file = await (await root.getFileHandle(name)).getFile();
    if (file.size !== size) return { step: `scratch file is ${file.size} bytes, wrote ${size}` };
    const store = (window as unknown as StoreInPage).storeBlobs;
    const stored = await store([
      new File([file.slice(0, 100_000)], 'a.png'),
      new File([file.slice(100_000, size)], 'b.png')
    ]);
    if (stored !== 'stored')
      return { step: `IndexedDB refused slices of the scratch file: ${stored}` };
    await root.removeEntry(name);
    return { step: 'ok' };
  }, SIZE);
  expect(result.step).toBe('ok');

  await app.reload();
  const expected = new Uint8Array(SIZE);
  for (let at = 0; at < SIZE; at += 65536) {
    const length = Math.min(65536, SIZE - at);
    for (let i = 0; i < length; i++) expected[at + i] = (at + i * 31) & 0xff;
  }
  expect(
    await app.page.evaluate(hashStoredBlobs),
    'copies: intact after the scratch file is removed'
  ).toEqual([
    await sha256Hex(expected.subarray(0, 100_000)),
    await sha256Hex(expected.subarray(100_000))
  ]);
});

/**
 * Runs in the page: have a worker write one scratch file per size, then store
 * each WHOLE — renamed and typed, as a page is, never a range of it.
 */
async function storeWholeScratchFiles(sizes: number[]): Promise<string> {
  if (!navigator.storage?.getDirectory) return 'no navigator.storage.getDirectory';
  const workerSource = `
    self.onmessage = async (event) => {
      try {
        const root = await navigator.storage.getDirectory();
        for (const [index, size] of event.data.sizes.entries()) {
          const handle = await root.getFileHandle('platform-probe-' + index + '.scratch', { create: true });
          const access = await handle.createSyncAccessHandle();
          const bytes = new Uint8Array(size);
          for (let i = 0; i < size; i++) bytes[i] = (i * 31 + index * 7) & 0xff;
          access.write(bytes, { at: 0 });
          access.flush();
          access.close();
        }
        self.postMessage({ ok: true });
      } catch (error) {
        self.postMessage({ ok: false, error: String(error) });
      }
    };`;
  const worker = new Worker(
    URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
  );
  const wrote = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    worker.onmessage = (event) => resolve(event.data);
    worker.onerror = (event) => resolve({ ok: false, error: `worker error: ${event.message}` });
    worker.postMessage({ sizes });
  });
  worker.terminate();
  if (!wrote.ok) return `worker could not write the scratch files: ${wrote.error}`;

  const root = await navigator.storage.getDirectory();
  const files: File[] = [];
  for (const index of sizes.keys()) {
    const file = await (await root.getFileHandle(`platform-probe-${index}.scratch`)).getFile();
    files.push(new File([file], `page-${index}.png`, { type: 'image/png' }));
  }
  const store = (window as unknown as StoreInPage).storeBlobs;
  return store(files);
}

/** Runs in the page: delete the scratch files `storeWholeScratchFiles` wrote. */
async function removeScratchFiles(count: number): Promise<void> {
  const root = await navigator.storage.getDirectory();
  for (let index = 0; index < count; index++)
    await root.removeEntry(`platform-probe-${index}.scratch`);
}

const SCRATCH_SIZES = [100_000, 1_000_000];
const scratchHashes = () =>
  Promise.all(
    SCRATCH_SIZES.map((size, index) => {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i++) bytes[i] = (i * 31 + index * 7) & 0xff;
      return sha256Hex(bytes);
    })
  );

test('scratch files stored WHOLE can be removed as soon as the save completes', async ({ app }) => {
  // What only a faithful engine does (`storesBlobsFaithfully`), and why only those
  // get scratch space at all: the import frees it the moment a volume is saved.
  test.fail(app.engine === 'webkit', WEBKIT_SOURCE_TIED);
  const expected = await scratchHashes();
  await installStoreBlobs(app);
  expect(await app.page.evaluate(storeWholeScratchFiles, SCRATCH_SIZES)).toBe('stored');
  await app.page.evaluate(removeScratchFiles, SCRATCH_SIZES.length);
  expect(await app.page.evaluate(hashStoredBlobs), 'readable in the same session').toEqual(
    expected
  );
  await app.reload();
  expect(await app.page.evaluate(hashStoredBlobs), 'and after a load').toEqual(expected);
});

/** Runs in the page: read row 0 and put its Blob back, in one transaction. */
async function rewriteFirstBlob(): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('import-platform-probe', 1);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      const store = tx.objectStore('blobs');
      const request = store.get(0);
      request.onsuccess = () => store.put(request.result, 0);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    });
    return 'stored';
  } catch (error) {
    return `failed: ${String(error)}`;
  } finally {
    db.close();
  }
}

test('a Blob read from a row can be written back to it', async ({ app }) => {
  test.skip(!app.platform.restart, 'needs a browser this process started');
  test.fail(app.engine === 'webkit', WEBKIT_REWRITE);
  await installStoreBlobs(app);
  // Two rows: a lone one gets the same file name back, which hides it.
  await app.page.evaluate(() =>
    (window as unknown as StoreInPage).storeBlobs([new Blob(['cover']), new Blob(['other'])])
  );
  await app.restart();
  const before = await app.page.evaluate(hashStoredBlobs);
  // In one call: WebKit can read the row again about 1.5 s later, and a slow machine
  // can lose that much between two calls.
  const [first, after, second] = await app.page.evaluate<[string, string[], string]>(
    `(async () => {
      const rewrite = ${rewriteFirstBlob};
      const hash = ${hashStoredBlobs};
      return [await rewrite(), await hash(), await rewrite()];
    })()`
  );
  expect(first).toBe('stored');
  expect(after, 'readable in the same session').toEqual(before);
  expect(second, 'and can be written back again').toBe('stored');
});

test('raw deflate can be inflated natively, as a stream', async ({ app }) => {
  const { deflateRawSync } = await import('node:zlib');
  const plain = noiseBytes(200_000, 9);
  // Half noise, half zeros: a stream with both stored and compressed blocks.
  plain.fill(0, 100_000);
  const packed = deflateRawSync(plain);
  const hash = await app.page.evaluate(
    async (bytes) => {
      if (typeof DecompressionStream !== 'function') return 'no DecompressionStream';
      try {
        const stream = new Blob([new Uint8Array(bytes)])
          .stream()
          .pipeThrough(new DecompressionStream('deflate-raw'));
        const digest = await crypto.subtle.digest(
          'SHA-256',
          await new Response(stream).arrayBuffer()
        );
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      } catch (error) {
        return `failed: ${String(error)}`;
      }
    },
    [...packed]
  );
  expect(hash).toBe(await sha256Hex(plain));
});
