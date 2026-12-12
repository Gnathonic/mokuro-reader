/**
 * The in-browser OCR's model files: bunko's pinned PP-OCR Manga files
 * (`bunko-ocr/src/models.rs` and `models_release.rs` — repo, revision, paths,
 * release names, sizes and sha256 are copied from there, and
 * `models.contract.test.ts` checks the copy against a bunko checkout), kept in
 * the origin's private file system (OPFS) once downloaded.
 *
 * Where from: every base URL in `VITE_BROWSER_OCR_MODEL_BASE` (comma
 * separated, each serving the files under bunko's release names with CORS),
 * then the upstream Hugging Face URL at the pinned revision, which answers
 * with CORS. Every copy is checked against the pinned sha256, so any mirror
 * will do, and none is needed. A mirror is for a build that must not depend
 * on Hugging Face: the upstream repo has rewritten its history before (the
 * v0.2 revision bunko once pinned no longer resolves), and a GitHub release
 * asset is no mirror for a browser (no CORS).
 *
 * Not Cache Storage: the service worker's `activate` owns the `cache-*` keys
 * and a model is no app asset. Not through the service worker either: a
 * cross-origin fetch never passes through it (#177/#261).
 *
 * Worker-safe: no DOM, no app stores.
 */

export const PPOCR_REPO = 'Kellenok/PP-OCRv6_manga';
export const PPOCR_REVISION = 'd65838996a00ef6b1c73ca3a700d7a8c5fbbef8a';

/**
 * First-party unmodified mirror hosted on GitHub (served via raw.githubusercontent.com
 * with CORS headers) so browsers do not depend on Hugging Face keeping history intact.
 */
export const PPOCR_MIRROR_REPO = 'Gnathonic/mokuro-ocr-models';
export const PPOCR_MIRROR_REVISION = '74d6481bb5bcfd94a3f8d178572969b035dbf574';
export const PPOCR_MIRROR_BASE = `https://raw.githubusercontent.com/${PPOCR_MIRROR_REPO}/${PPOCR_MIRROR_REVISION}/ppocr-manga-v0.3`;
export const PPOCR_NOTICE_URL = `https://github.com/${PPOCR_MIRROR_REPO}/blob/${PPOCR_MIRROR_REVISION}/NOTICE.md`;
export const PPOCR_LICENSE_URL = `https://github.com/${PPOCR_MIRROR_REPO}/blob/${PPOCR_MIRROR_REVISION}/LICENSE-APACHE-2.0.txt`;

export interface ModelFile {
  /** What the engine calls it. */
  role: 'detector' | 'recognizer' | 'dictionary';
  /** Path inside the repo at `PPOCR_REVISION`. */
  path: string;
  /** bunko's release name (`models_release.rs`), what a mirror serves it as. */
  name: string;
  sha256: string;
  size: number;
}

export const PPOCR_FILES: readonly ModelFile[] = [
  {
    role: 'detector',
    path: 'det/manga_det.onnx',
    name: 'ppocr-manga_det_v0.3.onnx',
    sha256: '97c434ae8deaad83513fb132b605d5085a3af8ffac2cb15e2aa096815c206172',
    size: 1_816_958
  },
  {
    role: 'recognizer',
    path: 'rec/manga_rec.onnx',
    name: 'ppocr-manga_rec_v0.3.onnx',
    sha256: '5288bd221a9a047c6b7d1ff56bb98de8c875fb613df98ebe8754946448bda540',
    size: 21_334_702
  },
  {
    role: 'dictionary',
    path: 'ppocrv6_dict.txt',
    name: 'ppocr-manga_dict_v0.3.txt',
    sha256: '4f0f8971ecb95e3a4d278985d6eaac154413e81fda0b4c941db17389580e9e9b',
    size: 76_327
  }
];

/** Total download, for the confirmation the user sees before the first run. */
export const PPOCR_DOWNLOAD_BYTES = PPOCR_FILES.reduce((sum, f) => sum + f.size, 0);

export function modelUrl(file: ModelFile): string {
  return `https://huggingface.co/${PPOCR_REPO}/resolve/${PPOCR_REVISION}/${file.path}`;
}

/** The mirrors this build names (`VITE_BROWSER_OCR_MODEL_BASE`). */
export function configuredModelBases(
  raw: string | undefined = import.meta.env.VITE_BROWSER_OCR_MODEL_BASE
): string[] {
  return (raw ?? '')
    .split(',')
    .map((base) => base.trim().replace(/\/+$/, ''))
    .filter((base) => /^https?:\/\//.test(base));
}

/** Configured mirrors plus the default first-party GitHub mirror (deduped). */
export function defaultModelBases(
  raw: string | undefined = import.meta.env.VITE_BROWSER_OCR_MODEL_BASE
): string[] {
  const bases = configuredModelBases(raw);
  if (!bases.includes(PPOCR_MIRROR_BASE)) bases.push(PPOCR_MIRROR_BASE);
  return bases;
}

/** Every URL to try for a file, in order: configured mirrors, first-party GitHub mirror, then upstream. */
export function modelUrls(file: ModelFile, bases: string[] = defaultModelBases()): string[] {
  return [...bases.map((base) => `${base}/${file.name}`), modelUrl(file)];
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Where verified files live, by content hash. Absent: nothing is kept. */
export interface ModelStore {
  get(sha256: string): Promise<Uint8Array<ArrayBuffer> | null>;
  put(sha256: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  /** Remove cached entries whose names are not in `keep` (old revisions, stray `.part` files). */
  prune?(keep: ReadonlySet<string>): Promise<void>;
}

const OPFS_DIR = 'ocr-models';

/** Total bytes currently stored in OPFS under `ocr-models`, or 0 when unavailable/empty. */
export async function getModelCacheBytes(): Promise<number> {
  try {
    const root = await navigator.storage.getDirectory();
    const dir = (await root.getDirectoryHandle(OPFS_DIR)) as FileSystemDirectoryHandle & {
      values?: () => AsyncIterable<FileSystemHandle>;
      entries?: () => AsyncIterable<[string, FileSystemHandle]>;
    };
    let total = 0;
    const handles: FileSystemHandle[] = [];
    if (typeof dir.values === 'function') {
      for await (const h of dir.values()) handles.push(h);
    } else if (typeof dir.entries === 'function') {
      for await (const [, h] of dir.entries()) handles.push(h);
    }
    for (const h of handles) {
      if (h.kind === 'file') {
        const f = await (h as FileSystemFileHandle).getFile();
        total += f.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/** Delete all cached in-browser OCR model files from OPFS. */
export async function clearModelCache(): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OPFS_DIR, { recursive: true });
  } catch {
    // Directory absent or OPFS unavailable — nothing to clear.
  }
}

interface SyncAccessHandle {
  truncate(newSize: number): void;
  write(buffer: BufferSource, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

type OpfsFileHandle = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncAccessHandle>;
  move?: ((name: string) => Promise<void>) &
    ((dir: FileSystemDirectoryHandle, name: string) => Promise<void>);
};

async function writeOpfsHandle(
  handle: OpfsFileHandle,
  bytes: Uint8Array<ArrayBuffer>
): Promise<void> {
  // Dedicated workers support createSyncAccessHandle across Chrome, Firefox and
  // Safari/WebKit (Safari historically lacks createWritable on OPFS handles).
  if (typeof handle.createSyncAccessHandle === 'function') {
    const sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      sync.write(bytes, { at: 0 });
      sync.flush();
    } finally {
      sync.close();
    }
    return;
  }
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => {});
    throw error;
  }
}

/** The OPFS store, or null where the browser has none (it then downloads every run). */
export async function opfsModelStore(): Promise<ModelStore | null> {
  let dir: FileSystemDirectoryHandle;
  try {
    const root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
  } catch {
    return null;
  }
  return {
    async get(sha256) {
      try {
        const file = await (await dir.getFileHandle(sha256)).getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return null;
      }
    },
    async put(sha256, bytes) {
      // Write under a temporary name and move into place, so a tab closed
      // mid-write never leaves a truncated file under the hash. WebKit may
      // throw on single-arg `move(name)` (leaving `.part` files stranded), so
      // try `move(name)`, then `move(dir, name)`, then direct write + cleanup.
      const tmp = `${sha256}.part`;
      const handle = (await dir.getFileHandle(tmp, { create: true })) as OpfsFileHandle;
      await writeOpfsHandle(handle, bytes);
      let moved = false;
      if (typeof handle.move === 'function') {
        try {
          await handle.move(sha256);
          moved = true;
        } catch {
          try {
            await handle.move(dir, sha256);
            moved = true;
          } catch {
            moved = false;
          }
        }
      }
      if (!moved) {
        const target = (await dir.getFileHandle(sha256, { create: true })) as OpfsFileHandle;
        await writeOpfsHandle(target, bytes);
        await dir.removeEntry(tmp).catch(() => {});
      }
    },
    async prune(keep) {
      const iterable = dir as FileSystemDirectoryHandle & {
        keys?: () => AsyncIterable<string>;
        entries?: () => AsyncIterable<[string, FileSystemHandle]>;
      };
      const names: string[] = [];
      if (typeof iterable.keys === 'function') {
        for await (const name of iterable.keys()) names.push(name);
      } else if (typeof iterable.entries === 'function') {
        for await (const [name] of iterable.entries()) names.push(name);
      }
      for (const name of names) {
        if (!keep.has(name)) {
          await dir.removeEntry(name).catch(() => {});
        }
      }
    }
  };
}

export type DownloadProgress = (loaded: number, total: number) => void;

/**
 * One model file: from the store when it holds the file's hash, else
 * downloaded, checked against the pinned sha256 (a mismatch throws and stores
 * nothing) and stored. A stored copy is checked by size only and does not
 * report download progress.
 */
export async function loadModelFile(
  file: ModelFile,
  store: ModelStore | null,
  fetchImpl: typeof fetch = fetch,
  onProgress?: DownloadProgress,
  urls: string[] = modelUrls(file),
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  const kept = await store?.get(file.sha256);
  if (kept && kept.byteLength === file.size) {
    return kept;
  }
  const failures: string[] = [];
  for (const url of urls) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const res = await fetchImpl(url, signal ? { signal } : undefined);
      if (!res.ok) {
        failures.push(`HTTP ${res.status}`);
        continue;
      }
      bytes = await readWithProgress(res, file.size, onProgress, signal);
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      failures.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const got = await sha256Hex(bytes);
    if (got !== file.sha256) {
      failures.push(`not the pinned file (sha256 ${got.slice(0, 12)}…)`);
      continue;
    }
    await store?.put(file.sha256, bytes).catch(() => {
      // A full or refused store only costs a download next time.
    });
    return bytes;
  }
  throw new Error(`Couldn't download ${file.name} (${failures.join('; ')})`);
}

async function readWithProgress(
  res: Response,
  expected: number,
  onProgress?: DownloadProgress,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  if (!res.body || !onProgress) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, Math.max(expected, loaded));
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(loaded);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
