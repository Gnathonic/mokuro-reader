import Dexie from 'dexie';
import { get } from 'svelte/store';
import { db } from '#lib/catalog/db.js';
import { dropStreamText } from '#lib/catalog/stream-store.js';
import { miscSettings } from '#lib/settings/misc.js';
import type { CachedPage, PageCacheRow } from '#lib/types/index.js';
import { toRasterImageFile } from '#lib/util/raster-image.js';
import type { PageFile } from '#lib/util/sync/provider-interface.js';
import { isOpenHere, openSources } from './open-sources';
import { leaveNotes, takeNotes, type PageNote } from './page-notes';
import { sameVersion } from './page-version';

/**
 * Streamed pages kept on this device. The bytes are in Cache Storage, one entry
 * per page under a random key that says nothing about account or volume; the
 * `page_cache` row of the volume names them. NOT in IndexedDB: page churn must
 * not add blob writes to the database that holds the catalog.
 *
 * A row is created when a volume is opened or installed, and by nothing else:
 * pages arriving for a volume without a row were dropped meanwhile (a sign-out,
 * an install, another tab) and are thrown away instead of bringing it back.
 */
export const PAGE_CACHE_NAME = 'streamed-pages-v1';
const KEY_PREFIX = '/__streamed-pages/';

const MB = 2 ** 20;
const GB = 2 ** 30;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const AUTO_MIN = 200 * MB;
const AUTO_MAX = 2 * GB;
/** The share of the origin's quota from which the catalog, too, warns. */
const FULL_FROM = 0.85;
const KEEP_FREE = GB;
const ROW_WRITE_MS = 1000;
/** Not opened for this long: pages, locations and text go. */
export const EXPIRE_MS = 30 * DAY;
const INSTALL_PROTECTS_MS = DAY;
/** An install that touched its row this recently still runs, or saves. */
const INSTALL_RUNS_MS = 10 * MINUTE;
const ORPHAN_AGE_MS = HOUR;
const SWEPT_AT_KEY = 'streamed_pages_swept_at';

interface KeptVolume {
  readonly scope: string;
  readonly path: string;
  /** Every page kept, by name; `unsaved` ones are not in the row yet. */
  readonly entries: Map<string, CachedPage>;
  readonly unsaved: Map<string, CachedPage>;
  /** Pages in line for Cache Storage. */
  readonly writing: Map<string, { page: PageFile; file: File }>;
}

type RowKey = [string, string];
const idOf = (scope: string, path: string) => `${scope}\n${path}`;
const lockName = (scope: string, path: string) => `streamed-pages:${idOf(scope, path)}`;
const newKey = () =>
  `${KEY_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2) || '0'}`;
const bytesOf = (pages: PageCacheRow['pages']) =>
  Object.values(pages).reduce((sum, { size }) => sum + size, 0);
const holds = (entry: CachedPage, page: PageFile) =>
  sameVersion({ ...entry, modifiedTime: entry.modified }, page);
const isProtected = (row: PageCacheRow, ms = INSTALL_PROTECTS_MS) =>
  Date.now() - (row.installing_at ?? 0) < ms;
/** Local Folder's pages are on this device already, and its scope is only a folder's name. */
const isLocal = (scope: string) => scope.startsWith('filesystem:');
const isQuotaError = (error: unknown) =>
  error instanceof Error || error instanceof DOMException
    ? error.name === 'QuotaExceededError' || /QuotaExceeded/.test(String(error))
    : false;

export class PageCache {
  private readonly volumes = new Map<string, KeptVolume>();
  private readonly installs = new Map<string, { at: number; ready: Promise<boolean> }>();
  private storagePromise: Promise<Cache | null> | undefined;
  /** Cache Storage is missing or refuses (an insecure context, a private window). */
  private refused = false;
  /** A write failed: pages stay in memory for the rest of the session. */
  private memoryOnly = false;
  private measured: { at: number; free: number | null; excess: number } | null = null;
  private measuring: Promise<{ free: number | null; excess: number }> | null = null;
  private evictedFor: object | null = null;
  /** Bytes the budget counts; null = to be summed up. Other tabs' writes show at the next sum. */
  private total: number | null = null;
  /** One write at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private listening = false;

  // -- whether anything can be kept -------------------------------------------

  /** May pages of this account be kept while reading? What it says can change with every write. */
  usable(scope: string): boolean {
    return this.wanted(scope) && !(this.measured && this.measured.excess > 0);
  }

  /** As far as settings and the browser go. Whether there is room is for {@link makeRoom}. */
  private wanted(scope: string): boolean {
    return this.storable(scope) && !this.memoryOnly && get(miscSettings).streamCacheMB !== 'off';
  }

  private storable(scope: string): boolean {
    return !isLocal(scope) && !this.refused && !!globalThis.caches;
  }

  private storage(): Promise<Cache | null> {
    return (this.storagePromise ??= (async () => {
      try {
        if (globalThis.caches) return await caches.open(PAGE_CACHE_NAME);
      } catch (error) {
        console.warn('[Streaming] pages are kept in memory only:', error);
      }
      this.refused = true;
      return null;
    })());
  }

  // -- one volume -------------------------------------------------------------

  /** Read the volume's row, and note that it is open now. Without it nothing is kept. */
  async open(scope: string, path: string): Promise<void> {
    await this.load(scope, path, (row) => ({ ...row, last_opened_at: Date.now() }));
    void this.space();
  }

  private async load(
    scope: string,
    path: string,
    stamp: (row: PageCacheRow) => PageCacheRow
  ): Promise<void> {
    if (!this.listening) {
      this.listening = true;
      globalThis.addEventListener?.('pagehide', () => {
        this.leaveNotes();
        // For a tab that stays after all, or comes back.
        void this.flush();
      });
    }
    try {
      const notes = takeNotes(scope, path);
      let row!: PageCacheRow;
      await db.transaction('rw', db.page_cache, async () => {
        const held = await db.page_cache.get([scope, path]);
        // Without a row the volume was dropped since: its notes go too.
        for (const { pages } of held ? notes : []) addNewer(held!, pages);
        row = stamp(
          held ?? {
            account_scope: scope,
            path,
            bytes: 0,
            last_opened_at: Date.now(),
            pages: {}
          }
        );
        await db.page_cache.put(row);
      });
      const known = this.volumes.get(idOf(scope, path));
      const volume = known ?? {
        scope,
        path,
        entries: new Map(),
        unsaved: new Map(),
        writing: new Map()
      };
      this.learn(volume, row);
      this.volumes.set(idOf(scope, path), volume);
    } catch (error) {
      console.warn('[Streaming] kept pages not read:', error);
    }
    if (!isLocal(scope)) await this.storage();
  }

  /** What the row says, other tabs' pages included, under what it does not say yet. */
  private learn(volume: KeptVolume, row: PageCacheRow): void {
    volume.entries.clear();
    for (const [name, entry] of Object.entries(row.pages)) volume.entries.set(name, entry);
    for (const [name, entry] of volume.unsaved) volume.entries.set(name, entry);
  }

  /** Once per hour of reading. A row that is gone stays gone. */
  async touch(scope: string, path: string): Promise<void> {
    await db.page_cache.update([scope, path] as RowKey, { last_opened_at: Date.now() });
  }

  /** The volume is open in this tab: no tab evicts it until the returned function runs. */
  hold(scope: string, path: string): () => void {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    navigator.locks
      ?.request(lockName(scope, path), { mode: 'shared' }, () => held)
      .catch((error: unknown) => console.warn('[Streaming] page lock:', error));
    return release;
  }

  has(scope: string, path: string, page: PageFile): boolean {
    const volume = this.volumes.get(idOf(scope, path));
    if (!volume) return false;
    const writing = volume.writing.get(page.name);
    if (writing && sameVersion(writing.page, page)) return true;
    const entry = volume.entries.get(page.name);
    return !!entry && holds(entry, page);
  }

  /**
   * The kept page, or null. A copy that owns its bytes, so that evicting the
   * entry never blanks a page on screen. `asBlob`: what Cache Storage hands out,
   * for an install, which stores it at once.
   */
  async read(
    scope: string,
    path: string,
    page: PageFile,
    { asBlob = false } = {}
  ): Promise<File | null> {
    const volume = this.volumes.get(idOf(scope, path));
    if (!volume || !this.has(scope, path, page)) return null;
    const writing = volume.writing.get(page.name);
    if (writing && sameVersion(writing.page, page)) return writing.file;
    const entry = volume.entries.get(page.name)!;
    try {
      const response = await (await this.storage())?.match(entry.key);
      const blob = asBlob ? await response?.blob() : await copyOf(response);
      const file = blob ? await toRasterImageFile(blob, page.name) : null;
      if (file) return file;
    } catch (error) {
      // Maybe only now: the entry stays, but this session does not ask again.
      console.warn('[Streaming] a kept page was not read:', error);
      if (volume.entries.get(page.name) === entry) volume.entries.delete(page.name);
      return null;
    }
    if (volume.entries.get(page.name) === entry) await this.forget(volume, [page.name]);
    return null;
  }

  /**
   * Keep a page that was fetched as `page` describes it. False: it was not kept.
   * `install` is exempt from the budget and from the stop near a full device, and
   * learns of a full one: it rejects with the `QuotaExceededError`.
   */
  async put(
    scope: string,
    path: string,
    page: PageFile,
    file: File,
    { install = false } = {}
  ): Promise<boolean> {
    const volume = this.volumes.get(idOf(scope, path));
    // Not `usable`: on a full device it is this call that evicts, and measures again.
    if (!volume || !(install ? this.storable(scope) : this.wanted(scope))) return false;
    const writing = { page, file };
    volume.writing.set(page.name, writing);
    const work = this.queue.then(() => this.write(volume, page, file, install));
    this.queue = work.catch(() => {});
    try {
      return await work;
    } finally {
      if (volume.writing.get(page.name) === writing) volume.writing.delete(page.name);
    }
  }

  private async write(
    volume: KeptVolume,
    page: PageFile,
    file: File,
    install: boolean
  ): Promise<boolean> {
    const size = page.size || file.size;
    const dropped = () => this.volumes.get(idOf(volume.scope, volume.path)) !== volume;
    if (dropped()) return false;
    const storage = await this.storage();
    if (!storage || (!install && !(await this.makeRoom(size))) || dropped()) return false;
    const key = newKey();
    try {
      await storage.put(key, new Response(file, { headers: { 'Content-Type': file.type } }));
    } catch (error) {
      this.memoryOnly = true;
      console.warn('[Streaming] a page could not be kept:', error);
      if (!isQuotaError(error)) return false;
      await this.evict((total) => total / 2, { own: true });
      if (install) throw error;
      return false;
    }
    if (dropped()) {
      await this.deleteEntries([key]);
      return false;
    }
    const replaced = volume.unsaved.get(page.name);
    const entry: CachedPage = {
      key,
      size,
      ...(page.modifiedTime ? { modified: page.modifiedTime } : {}),
      ...(page.revision ? { revision: page.revision } : {}),
      cached_at: Date.now()
    };
    volume.entries.set(page.name, entry);
    volume.unsaved.set(page.name, entry);
    if (this.total !== null && !install) this.total += size;
    if (replaced) await this.deleteEntries([replaced.key]);
    this.saveTimer ??= setTimeout(() => void this.flush(), ROW_WRITE_MS);
    return true;
  }

  private leaveNotes(): void {
    leaveNotes(
      [...this.volumes.values()]
        .filter(({ unsaved }) => unsaved.size > 0)
        .map(({ scope, path, unsaved }) => ({ scope, path, pages: Object.fromEntries(unsaved) }))
    );
  }

  /** Write what the rows do not say yet: a second after a page, and when the tab is hidden. */
  async flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    await Promise.all(
      [...this.volumes.values()].filter(({ unsaved }) => unsaved.size > 0).map((v) => this.save(v))
    );
  }

  private async save(volume: KeptVolume): Promise<void> {
    const added = new Map(volume.unsaved);
    const unused: string[] = [];
    let row: PageCacheRow | undefined;
    try {
      await db.transaction('rw', db.page_cache, async () => {
        row = await db.page_cache.get([volume.scope, volume.path]);
        if (!row) return;
        for (const [name, entry] of added) {
          const other = row.pages[name];
          if (other && other.key !== entry.key) unused.push(other.key);
          row.pages[name] = entry;
        }
        row.bytes = bytesOf(row.pages);
        await db.page_cache.put(row);
      });
    } catch (error) {
      console.warn('[Streaming] kept pages not noted:', error);
      row = undefined;
    }
    for (const [name, entry] of added) {
      if (volume.unsaved.get(name) === entry) volume.unsaved.delete(name);
    }
    if (row) {
      this.learn(volume, row);
    } else {
      const id = idOf(volume.scope, volume.path);
      if (this.volumes.get(id) === volume) this.volumes.delete(id);
      for (const { key } of added.values()) unused.push(key);
    }
    await this.deleteEntries(unused);
  }

  /** The folder as listed now: pages that changed or went lose their kept bytes. */
  async keepOnly(scope: string, path: string, files: readonly PageFile[]): Promise<void> {
    const volume = this.volumes.get(idOf(scope, path));
    if (!volume) return;
    const listed = new Map(files.map((file) => [file.name, file]));
    const stale = [...volume.entries].filter(([name, entry]) => {
      const file = listed.get(name);
      return !file || !holds(entry, file);
    });
    await this.forget(
      volume,
      stale.map(([name]) => name)
    );
  }

  private async forget(volume: KeptVolume, names: string[]): Promise<void> {
    const gone = names.flatMap((name) => {
      const entry = volume.entries.get(name);
      return entry ? [[name, entry.key] as const] : [];
    });
    if (gone.length === 0) return;
    for (const [name] of gone) {
      volume.entries.delete(name);
      volume.unsaved.delete(name);
    }
    await this.removeFromRow([volume.scope, volume.path], gone);
    await this.deleteEntries(gone.map(([, key]) => key));
  }

  /** Only entries under these very keys: another tab may have fetched the page since. */
  private async removeFromRow(id: RowKey, gone: (readonly [string, string])[]): Promise<void> {
    await db.transaction('rw', db.page_cache, async () => {
      const row = await db.page_cache.get(id);
      const held = row && gone.filter(([name, key]) => row.pages[name]?.key === key);
      if (!row || !held?.length) return;
      for (const [name] of held) delete row.pages[name];
      row.bytes = bytesOf(row.pages);
      await db.page_cache.put(row);
    });
  }

  private async deleteEntries(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const storage = await this.storage();
    if (!storage) return;
    await Promise.all(
      // One that stays is no page of any row: the sweep takes it.
      keys.map((key) => storage.delete(key).catch(() => false))
    );
  }

  // -- installs ---------------------------------------------------------------

  /**
   * An install fetches a page of this volume: its pages are protected from now
   * on. False: they cannot be kept here, so they stay in memory.
   */
  beginInstall(scope: string, path: string): Promise<boolean> {
    const id = idOf(scope, path);
    const held = this.installs.get(id);
    if (held && Date.now() - held.at < MINUTE && this.volumes.has(id)) return held.ready;
    const ready = (async () => {
      if (!this.storable(scope)) return false;
      await this.load(scope, path, (row) => ({ ...row, installing_at: Date.now() }));
      return this.volumes.has(id) && this.storable(scope);
    })();
    this.installs.set(id, { at: Date.now(), ready });
    // Until the row is read the volume is not in the map, and the next page
    // asks at once: it joins this one.
    if (!this.volumes.has(id)) {
      void ready.then((kept) => {
        if (!kept && this.installs.get(id)?.ready === ready) this.installs.delete(id);
      });
    }
    return ready;
  }

  // -- the budget -------------------------------------------------------------

  /** How many bytes of pages may be kept, installs not counted. */
  async budget(): Promise<number> {
    const setting = get(miscSettings).streamCacheMB;
    if (setting === 'off') return 0;
    if (setting !== 'auto') return setting * MB;
    const { free } = await this.space();
    if (free === null) return AUTO_MIN;
    return Math.min(AUTO_MAX, Math.max(AUTO_MIN, (free + (await this.sum())) / 10));
  }

  /** `excess`: bytes over what a nearly full device allows; above 0 nothing is written. */
  private space(): Promise<{ free: number | null; excess: number }> {
    if (this.measured && Date.now() - this.measured.at < MINUTE) {
      return Promise.resolve(this.measured);
    }
    return (this.measuring ??= (async () => {
      const estimate = await Promise.resolve(navigator.storage?.estimate?.()).catch(() => null);
      const { usage, quota } = estimate ?? {};
      const known = usage !== undefined && !!quota;
      const free = known ? quota - usage : null;
      const over = known ? Math.max(usage - FULL_FROM * quota, KEEP_FREE - (quota - usage)) : 0;
      // Exactly at the threshold counts as full.
      const full = known && (usage >= FULL_FROM * quota || quota - usage < KEEP_FREE);
      this.measuring = null;
      return (this.measured = { at: Date.now(), free, excess: full ? Math.max(1, over) : 0 });
    })());
  }

  private async sum(): Promise<number> {
    return (this.total ??= (await db.page_cache.toArray())
      .filter((row) => !isProtected(row))
      .reduce((sum, row) => sum + row.bytes, 0));
  }

  private async makeRoom(size: number): Promise<boolean> {
    const space = await this.space();
    if (space.excess > 0) {
      // Once per estimate: it does not see at once what was freed.
      if (this.evictedFor !== space) {
        this.evictedFor = space;
        await this.evict(() => space.excess, { own: false });
      }
      return false;
    }
    const budget = await this.budget();
    if ((await this.sum()) + size <= budget) return true;
    // A twentieth more than needed, or a full cache would be walked for every page.
    await this.evict((total) => total + size - budget * 0.95, { own: true });
    return (await this.sum()) + size <= budget;
  }

  /** The user allows less space now. */
  async shrink(): Promise<void> {
    if ((await db.page_cache.count()) > 0) await this.makeRoom(0);
  }

  /**
   * Free `needed(bytes kept)` bytes: whole volumes, the longest unopened first,
   * then (`own`) pages of the volume open here that are far from its reader.
   * Never a volume open in any tab, nor one being installed.
   */
  private async evict(needed: (total: number) => number, { own }: { own: boolean }): Promise<void> {
    await this.flush();
    const rows = await db.page_cache.orderBy('last_opened_at').toArray();
    const counted = rows.filter((row) => row.bytes > 0 && !isProtected(row));
    let total = counted.reduce((sum, row) => sum + row.bytes, 0);
    let left = needed(total);
    const free = (bytes: number) => {
      left -= bytes;
      total -= bytes;
    };
    for (const row of counted) {
      if (left <= 0) break;
      if (isOpenHere(row.account_scope, row.path)) continue;
      free(await this.clear(row.account_scope, row.path));
    }
    for (const source of own ? openSources : []) {
      const volume = this.volumes.get(idOf(source.scope, source.path));
      const isCounted = counted.some(
        (row) => row.account_scope === source.scope && row.path === source.path
      );
      if (!volume || !isCounted) continue;
      const names: string[] = [];
      for (const name of source.evictable()) {
        const entry = volume.entries.get(name);
        if (left <= 0) break;
        if (!entry) continue;
        names.push(name);
        free(entry.size);
      }
      await this.forget(volume, names);
    }
    this.total = total;
  }

  /** Remove a volume's pages and keep its row: it says when its text expires. */
  private async clear(scope: string, path: string, { force = false } = {}): Promise<number> {
    const empty = async () => {
      let freed = 0;
      let keys: string[] = [];
      await db.transaction('rw', db.page_cache, async () => {
        const row = await db.page_cache.get([scope, path]);
        if (!row || (!force && isProtected(row))) return;
        freed = row.bytes;
        keys = Object.values(row.pages).map(({ key }) => key);
        await db.page_cache.put({ ...row, bytes: 0, pages: {} });
      });
      const volume = this.volumes.get(idOf(scope, path));
      if (volume && (freed > 0 || force)) {
        for (const { key } of volume.unsaved.values()) keys.push(key);
        volume.entries.clear();
        volume.unsaved.clear();
      }
      await this.deleteEntries(keys);
      return freed;
    };
    return force ? empty() : ((await whileNobodyReads(scope, path, empty)) ?? 0);
  }

  // -- what ends the pages of a volume, an account, or all ---------------------

  /** The volume is not streamed any more: its row goes too. */
  async drop(scope: string, path: string): Promise<void> {
    await this.dropRows([[scope, path]]);
  }

  /** Of this account, or of every one. */
  async dropAll(scope?: string): Promise<void> {
    // At once, before the rows are asked for: no page of it is written from now on.
    const known = [...this.volumes.values()].filter(
      (v) => scope === undefined || v.scope === scope
    );
    const noted = keysNoted(takeNotes(scope));
    await this.dropRows(known.map((volume): RowKey => [volume.scope, volume.path]));
    const rows =
      scope === undefined
        ? ((await db.page_cache.toCollection().primaryKeys()) as unknown as RowKey[])
        : await keysOf(scope);
    await this.dropRows(rows);
    await this.deleteEntries(noted);
  }

  private async dropRows(ids: RowKey[]): Promise<void> {
    const keys: string[] = [];
    for (const [scope, path] of ids) {
      const volume = this.volumes.get(idOf(scope, path));
      for (const { key } of volume?.unsaved.values() ?? []) keys.push(key);
      keys.push(...keysNoted(takeNotes(scope, path)));
      this.volumes.delete(idOf(scope, path));
      this.installs.delete(idOf(scope, path));
    }
    await db.transaction('rw', db.page_cache, async () => {
      for (const row of await db.page_cache.bulkGet(ids)) {
        if (row) keys.push(...Object.values(row.pages).map(({ key }) => key));
      }
      await db.page_cache.bulkDelete(ids);
    });
    this.total = null;
    await this.deleteEntries(keys);
  }

  /** "Free space": every page of every account, but those of an install that runs. */
  async free(): Promise<number> {
    await this.flush();
    await this.deleteEntries(keysNoted(takeNotes()));
    let freed = 0;
    for (const row of await db.page_cache.toArray()) {
      if (isProtected(row, INSTALL_RUNS_MS)) continue;
      freed += await this.clear(row.account_scope, row.path, { force: true });
    }
    this.total = null;
    this.measured = null;
    this.memoryOnly = false;
    return freed;
  }

  // -- upkeep -----------------------------------------------------------------

  /** Expiry, budget, and entries nobody names. Not offline: what goes then cannot come back. */
  async sweep(): Promise<void> {
    if (navigator.onLine === false) return;
    if ((await db.page_cache.count()) > 0) {
      await this.expire();
      await this.shrink();
    }
    if (globalThis.caches && (await caches.has(PAGE_CACHE_NAME).catch(() => false))) {
      await this.removeOrphans();
    }
  }

  private async expire(): Promise<void> {
    const before = Date.now() - EXPIRE_MS;
    for (const row of await db.page_cache.where('last_opened_at').below(before).toArray()) {
      if (isProtected(row)) continue;
      const { account_scope: scope, path } = row;
      await whileNobodyReads(scope, path, async () => {
        try {
          // The row goes last: it is what brings the next sweep back here.
          await dropStreamText(scope, [path]);
          await db.page_locations.delete([scope, path]);
          await this.drop(scope, path);
        } catch (error) {
          console.warn('[Streaming] an expired volume stays for now:', error);
        }
      });
    }
  }

  /** A tab that died between the two writes leaves bytes without a row, or the reverse. */
  private async removeOrphans(): Promise<void> {
    const sweptAt = Number(globalThis.localStorage?.getItem(SWEPT_AT_KEY)) || 0;
    if (Date.now() - sweptAt < DAY) return;
    await exclusively('streamed-pages-sweep', async () => {
      const storage = await this.storage();
      if (!storage) return;
      // Rows first: a key they name was written before, so one that is not in
      // the entries read after them is really gone.
      const rows = await db.page_cache.toArray();
      const named = new Set(rows.flatMap((row) => Object.values(row.pages).map(({ key }) => key)));
      const found = new Set((await storage.keys()).map(({ url }) => new URL(url).pathname));
      const orphans = [...found].filter((key) => {
        const written = parseInt(key.slice(KEY_PREFIX.length), 36);
        return !named.has(key) && !(Date.now() - written < ORPHAN_AGE_MS);
      });
      await this.deleteEntries(orphans);
      for (const row of rows) {
        const lost = Object.entries(row.pages).filter(([, { key }]) => !found.has(key));
        if (lost.length === 0) continue;
        await this.removeFromRow(
          [row.account_scope, row.path],
          lost.map(([name, { key }]) => [name, key] as const)
        );
      }
      globalThis.localStorage?.setItem(SWEPT_AT_KEY, String(Date.now()));
    });
  }
}

export const pageCache = new PageCache();

const keysNoted = (notes: PageNote[]) =>
  notes.flatMap(({ pages }) => Object.values(pages).map(({ key }) => key));

/** A page fetched again since keeps the entry of its newer copy. */
function addNewer(row: PageCacheRow, pages: PageCacheRow['pages']): void {
  for (const [name, entry] of Object.entries(pages)) {
    if (!(row.pages[name]?.cached_at >= entry.cached_at)) row.pages[name] = entry;
  }
  row.bytes = bytesOf(row.pages);
}

async function copyOf(response: Response | undefined): Promise<Blob | undefined> {
  return response && new Blob([await response.arrayBuffer()]);
}

/** Every `page_cache` or `page_locations` key of one account. */
export async function keysOf(
  scope: string,
  table: 'page_cache' | 'page_locations' | 'page_folders' = 'page_cache'
): Promise<RowKey[]> {
  return db
    .table(table)
    .where('[account_scope+path]')
    .between([scope, Dexie.minKey], [scope, Dexie.maxKey])
    .primaryKeys() as Promise<unknown> as Promise<RowKey[]>;
}

/** Every account of which something streamed is kept here. Reads keys only. */
export async function scopesKept(): Promise<string[]> {
  const keys = await Promise.all(
    [db.page_cache, db.page_locations, db.page_folders].map(
      (table) => table.toCollection().primaryKeys() as Promise<unknown> as Promise<RowKey[]>
    )
  );
  return [...new Set(keys.flat().map(([scope]) => scope))];
}

/** Runs `work` unless a tab has the volume open; undefined = one has. */
async function whileNobodyReads<T>(
  scope: string,
  path: string,
  work: () => Promise<T>
): Promise<T | undefined> {
  if (isOpenHere(scope, path)) return undefined;
  return exclusively(lockName(scope, path), work);
}

async function exclusively<T>(name: string, work: () => Promise<T>): Promise<T | undefined> {
  if (!navigator.locks) return work();
  return navigator.locks.request(name, { ifAvailable: true }, (lock) =>
    lock ? work() : undefined
  ) as Promise<T | undefined>;
}
