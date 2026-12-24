/**
 * Functions that run INSIDE the page. They use nothing but web platform APIs —
 * no app modules — so the same checks work against the dev server, a production
 * build, an old release, and a phone's browser.
 *
 * Each is self-contained: Playwright serializes the function's source, so it
 * cannot close over anything in this file.
 */

export interface WorkerTraffic {
  /** `mode` of every message posted TO a worker, in order. */
  posted: string[];
  /** Messages received from workers, by `type`. */
  messages: Record<string, number>;
  /** Bytes of ArrayBuffers received from workers, by message `type`. */
  bytes: Record<string, number>;
  /** The largest number of bytes any single worker message carried. */
  largestMessageBytes: number;
  /** Blobs/Files received from workers, by message `type`. */
  blobs: Record<string, number>;
}

/**
 * Init script: record what crosses the worker boundary. An import that streams
 * shows many small messages; one that does not shows the archive in one.
 */
export function tapWorkers(): void {
  const w = window as unknown as { __importTap?: WorkerTraffic };
  if (w.__importTap) return;
  const tap: WorkerTraffic = {
    posted: [],
    messages: {},
    bytes: {},
    largestMessageBytes: 0,
    blobs: {}
  };
  w.__importTap = tap;

  const measure = (value: unknown, depth: number, out: { bytes: number; blobs: number }) => {
    if (value === null || typeof value !== 'object' || depth > 4) return;
    if (value instanceof ArrayBuffer) out.bytes += value.byteLength;
    else if (ArrayBuffer.isView(value)) out.bytes += value.byteLength;
    else if (value instanceof Blob) out.blobs += 1;
    else if (Array.isArray(value)) for (const v of value) measure(v, depth + 1, out);
    else for (const v of Object.values(value as object)) measure(v, depth + 1, out);
  };

  const Native = window.Worker;
  window.Worker = class extends Native {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener('message', (event: MessageEvent) => {
        const type = String((event.data as { type?: unknown } | null)?.type ?? '?');
        const out = { bytes: 0, blobs: 0 };
        measure(event.data, 0, out);
        tap.messages[type] = (tap.messages[type] ?? 0) + 1;
        tap.bytes[type] = (tap.bytes[type] ?? 0) + out.bytes;
        tap.blobs[type] = (tap.blobs[type] ?? 0) + out.blobs;
        if (out.bytes > tap.largestMessageBytes) tap.largestMessageBytes = out.bytes;
      });
    }
    postMessage(message: unknown, ...rest: unknown[]): void {
      const mode = (message as { mode?: unknown } | null)?.mode;
      if (typeof mode === 'string') tap.posted.push(mode);
      // @ts-expect-error forwarding both overloads
      super.postMessage(message, ...rest);
    }
  } as typeof Worker;
}

export function readWorkerTraffic(): WorkerTraffic {
  return (window as unknown as { __importTap: WorkerTraffic }).__importTap;
}

/**
 * Resolves with the milliseconds from the click on the upload dialog's Import
 * button to the moment `count` volumes have their image rows committed.
 * Start it BEFORE clicking.
 */
export function timeUntilVolumesSaved(count: number): Promise<number> {
  return new Promise((resolve) => {
    let started: number | null = null;
    document.addEventListener(
      'click',
      (event) => {
        const button = (event.target as Element | null)?.closest?.('button');
        if (started === null && button && button.textContent?.trim() === 'Import') {
          started = performance.now();
        }
      },
      true
    );
    const saved = () =>
      new Promise<number>((done) => {
        const open = indexedDB.open('mokuro_v3');
        // Never CREATE the database from here: the app owns its schema.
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
      });
    const tick = async () => {
      if (started !== null && (await saved()) >= count) resolve(performance.now() - started);
      else setTimeout(tick, 25);
    };
    void tick();
  });
}

export interface StoredPage {
  /** The key the page is stored under (its path inside the volume). */
  path: string;
  /** The stored File's own name. */
  name: string;
  size: number;
  /** Lowercase hex SHA-256 of the stored bytes, or `unreadable: <error>`. */
  sha256: string;
}

export interface StoredVolume {
  volumeUuid: string;
  seriesTitle: string;
  volumeTitle: string;
  pageCount: number;
  characterCount: number;
  mokuroVersion: string;
  hasThumbnail: boolean;
  /** Hash of the stored cover, or `unreadable: <error>`; empty without one. */
  coverSha256: string;
  ocrPages: number;
  pages: StoredPage[];
}

/**
 * What the import stored, read back from IndexedDB, every page hashed: every
 * volume, or only those titled as one of `titles`.
 */
export async function readStoredVolumes(titles?: string[]): Promise<StoredVolume[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('mokuro_v3');
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => reject(new Error('mokuro_v3 does not exist'));
    open.onsuccess = () => resolve(open.result);
  });
  const all = <T>(store: string) =>
    new Promise<T[]>((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result as T[]);
      request.onerror = () => reject(request.error);
    });
  const hash = async (blob: Blob) => {
    try {
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch (error) {
      return `unreadable: ${String(error)}`;
    }
  };

  type Row = Record<string, unknown>;
  const volumes = await all<Row>('volumes');
  const ocr = new Map((await all<Row>('volume_ocr')).map((r) => [r.volume_uuid, r]));
  const files = new Map((await all<Row>('volume_files')).map((r) => [r.volume_uuid, r]));
  const out: StoredVolume[] = [];
  for (const volume of volumes) {
    if (titles && !titles.includes(String(volume.volume_title))) continue;
    const pages: StoredPage[] = [];
    const stored = (files.get(volume.volume_uuid)?.files ?? {}) as Record<string, File>;
    for (const [path, file] of Object.entries(stored)) {
      pages.push({ path, name: file.name, size: file.size, sha256: await hash(file) });
    }
    out.push({
      volumeUuid: String(volume.volume_uuid),
      seriesTitle: String(volume.series_title),
      volumeTitle: String(volume.volume_title),
      pageCount: Number(volume.page_count),
      characterCount: Number(volume.character_count),
      mokuroVersion: String(volume.mokuro_version),
      hasThumbnail: volume.thumbnail instanceof Blob && (volume.thumbnail as Blob).size > 0,
      coverSha256: volume.thumbnail instanceof Blob ? await hash(volume.thumbnail) : '',
      ocrPages: ((ocr.get(volume.volume_uuid)?.pages ?? []) as unknown[]).length,
      pages
    });
  }
  db.close();
  return out;
}
