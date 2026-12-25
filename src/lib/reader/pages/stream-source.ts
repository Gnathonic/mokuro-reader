import { get } from 'svelte/store';
import { db } from '#lib/catalog/db.js';
import { saveLocations } from '#lib/catalog/stream-store.js';
import { noteNestedFolder } from '#lib/catalog/page-folder-verdicts.js';
import { readImageSize } from '#lib/import/image-size.js';
import { miscSettings } from '#lib/settings/misc.js';
import type { Page, PageLocationsRow } from '#lib/types/index.js';
import { showSnackbar } from '#lib/util/snackbar.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { PROVIDER_SHORT_LABELS } from '#lib/util/sync/provider-display.js';
import type {
  PageAccess,
  PageFile,
  PageFolder,
  ProviderType
} from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { sizeOfPage } from './local-source';
import { matchPages } from './match-pages';
import { openSources, type OpenSource } from './open-sources';
import { pageCache } from './page-cache';
import {
  NotAnImageError,
  RETRY_WAITS_MS,
  failureOf,
  fetchPage,
  withStallTimer,
  type PageFetch
} from './page-fetch';
import type { PageTicket } from './page-limiter';
import { sameVersion } from './page-version';
import { streamAccess } from './stream-access';
import {
  PageError,
  type PageFailedReason,
  type PageSource,
  type PageState,
  type PageWaitReason
} from './types';

const MB = 2 ** 20;
/** Decoded nowhere, these are the pages' own bytes: what may be held beyond the visible ones. */
export const MEMORY_BYTES = 64 * MB;
const BEHIND = 2;
const AHEAD_AUTO = 10;
const AHEAD_MOBILE = 3;
/** Pages loaded ahead when they can only be kept in memory. */
const AHEAD_MEMORY_ONLY = 3;
/** A folder is listed at most this often because of pages that are not there. */
const LIST_AGAIN_MS = 60_000;
/** Only Local Folder says that it is still at work; elsewhere this is for the whole listing. */
const LISTING_MS = 60_000;
/** How long the app may take to connect after a start before the reader says so. */
const CONNECT_MS = 30_000;
const PROBE_MS = 30_000;
const SAVE_SIZES_MS = 2000;
const TELL_SIZES_MS = 1000;
const TOUCH_MS = 60 * 60 * 1000;
/** Pages asked for by `load` that are nowhere near the view: after those that are. */
const FAR = 1000;

type PageSize = { width: number; height: number };

interface Job {
  page: PageFile;
  ticket: PageTicket;
  /** Undefined while the page is read from the page cache. */
  fetch?: PageFetch;
  /** One try, although the source waits: is the server back? */
  probe: boolean;
  /** Its outcome is nobody's business any more. */
  cancelled: boolean;
}

interface Waiter {
  promise: Promise<File>;
  resolve(file: File): void;
  reject(error: PageError): void;
}

export interface StreamSourceInput {
  volumeUuid: string;
  scope: string;
  path: string;
  provider: ProviderType;
  /** The volume's text, or for an image-only volume the pages its locations gave. */
  pages: readonly Page[];
  imageOnly: boolean;
}

/** The pages of a page folder in the cloud, fetched as the reader needs them. */
export class StreamPageSource implements PageSource, OpenSource {
  readonly streamed = true;
  readonly scope: string;
  readonly path: string;
  private readonly provider: ProviderType;
  private readonly volumeUuid: string;
  private readonly imageOnly: boolean;
  /**
   * Local Folder: its pages are on this device, so reading a header is no download. Its listing
   * gives names alone. It tells no size, nor that a page was replaced; the page itself does.
   */
  private readonly local: boolean;
  /** Grows when pages are appended to an image-only folder. */
  private readonly pages: Pick<Page, 'img_path'>[];
  private readonly sizes = new Map<number, PageSize>();

  /** The folder as last listed; null = nobody knows yet what is in it. */
  private files: PageFile[] | null = null;
  /** One entry per page; undefined = no image for it. */
  private located: (PageFile | undefined)[] = [];
  private folder: PageFolder | null = null;
  /** This session's listing of the folder has been applied. */
  private current = false;
  /** Of a listing that is not believed any more: only the sizes in it count. */
  private formerly: PageFile[] = [];
  private folderGone = false;
  private listing: Promise<boolean> | null = null;
  private listAgain = false;
  private listTriedAt = 0;

  /** The pages held in memory. `handed` finds the others while anything holds them. */
  private readonly held = new Map<number, File>();
  private readonly handed = new Map<number, WeakRef<File>>();
  /** Replaced in the folder: the old image shows until the new one is here. */
  private readonly outdated = new Set<number>();
  private readonly failed = new Map<number, PageFailedReason>();
  /** A page ahead that failed: not again before it is on screen. */
  private readonly tired = new Set<number>();
  /** Not found although the folder still lists it. */
  private readonly gone = new Set<number>();
  /** Not found; the folder is being asked. */
  private readonly checking = new Set<number>();
  /** Local Folder: not found, but listed. Its names do not tell a page that was written again since. */
  private readonly askedTwice = new Set<number>();
  /** No answer for these: is it them, or the server? The server's next answer tells. */
  private readonly doubted = new Set<number>();
  /** Those, and the page that was asked for because of them: the folder tells. */
  private askingFolder = false;
  /** No answer for these either, since the source waits. */
  private readonly unanswered = new Set<number>();

  /** The page whose header is being read. */
  private measuring: PageFetch | null = null;
  private readonly notMeasurable = new WeakSet<PageFile>();
  /** Sizes learnt that way, which nobody was told of yet. */
  private untold: number[] = [];

  private readonly jobs = new Map<number, Job>();
  private readonly waiters = new Map<number, Waiter>();
  private visible: number[] = [];
  private direction: 1 | -1 = 1;
  private wanted = new Map<number, PageTicket>();
  /** The wanted pages that fit in memory. */
  private near = new Set<number>();

  private access: PageAccess | null = null;
  private wait: PageWaitReason | null = null;
  /** A page the user asked for again while the source waits: it shows as loading. */
  private retrying: number | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private probeTimer: ReturnType<typeof setInterval> | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private tellTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly touchTimer: ReturnType<typeof setInterval>;

  private started = false;
  private readonly control = new AbortController();
  private readonly listeners = new Set<(index: number) => void>();
  private readonly cleanup: (() => void)[] = [];

  constructor(input: StreamSourceInput) {
    this.volumeUuid = input.volumeUuid;
    this.scope = input.scope;
    this.path = input.path;
    this.provider = input.provider;
    this.imageOnly = input.imageOnly;
    this.local = input.provider === 'filesystem';
    this.pages = input.pages.map(({ img_path }) => ({ img_path }));
    input.pages.forEach((page, index) => {
      const size = sizeOfPage(page);
      if (size) this.sizes.set(index, size);
    });

    openSources.add(this);
    this.cleanup.push(pageCache.hold(this.scope, this.path), () => openSources.delete(this));
    this.touchTimer = setInterval(() => {
      if (!isHidden()) void pageCache.touch(this.scope, this.path).catch(() => {});
    }, TOUCH_MS);

    const online = () => {
      this.checkAccess();
      this.probe();
    };
    const shown = () => {
      if (!isHidden()) this.probe();
    };
    const hidden = () => void this.saveLocations();
    globalThis.addEventListener?.('online', online);
    globalThis.addEventListener?.('pagehide', hidden);
    globalThis.document?.addEventListener('visibilitychange', shown);
    this.cleanup.push(
      () => globalThis.removeEventListener?.('online', online),
      () => globalThis.removeEventListener?.('pagehide', hidden),
      () => globalThis.document?.removeEventListener('visibilitychange', shown),
      providerManager.status.subscribe(() => this.checkAccess()),
      // Drive's account, and a folder nobody located yet, come with the listing.
      cacheManager.library.subscribe(() => this.checkAccess())
    );
    void this.start();
  }

  // -- what the reader asks ---------------------------------------------------

  get count(): number {
    return this.pages.length;
  }

  peek(index: number): File | undefined {
    return this.held.get(index) ?? this.handed.get(index)?.deref();
  }

  size(index: number): PageSize | undefined {
    return this.sizes.get(index);
  }

  state(index: number): PageState {
    const file = this.peek(index);
    if (file) return { kind: 'ready', file };
    if (this.isMissing(index)) return { kind: 'missing' };
    const reason = this.failed.get(index);
    if (reason) return { kind: 'failed', reason };
    if (this.wait && !this.isKept(index) && this.retrying !== index) {
      return { kind: 'waiting', reason: this.wait };
    }
    return { kind: 'loading' };
  }

  load(index: number): Promise<File> {
    if (this.disposed) return Promise.reject(new PageError('aborted', index));
    const state = this.state(index);
    if (state.kind === 'ready') return Promise.resolve(state.file);
    // What `retry` is for. Trying again here would make a reader that loads on
    // every change of a page ask a broken one without end.
    if (state.kind === 'missing') return Promise.reject(new PageError('missing', index));
    if (state.kind !== 'loading') return Promise.reject(new PageError(state.reason, index));
    let waiter = this.waiters.get(index);
    if (!waiter) {
      let resolve!: Waiter['resolve'];
      let reject!: Waiter['reject'];
      const promise = new Promise<File>((yes, no) => ([resolve, reject] = [yes, no]));
      this.waiters.set(index, (waiter = { promise, resolve, reject }));
    }
    this.pump();
    return waiter.promise;
  }

  setView({ visible, direction }: { visible: number[]; direction: 1 | -1 }): void {
    if (this.disposed) return;
    this.visible = [...new Set(visible)].filter((index) => index >= 0 && index < this.count);
    this.direction = direction;
    this.plan();
    this.pump();
  }

  retry(index?: number): void {
    if (this.disposed) return;
    const indexes = index === undefined ? this.pages.map((_, i) => i) : [index];
    const missing = indexes.some((i) => this.isMissing(i));
    this.tired.clear();
    for (const i of indexes) {
      const changed = this.failed.delete(i);
      if (this.gone.delete(i) || changed) this.changed(i);
    }
    if (missing) void this.list();
    if (this.wait) this.probe(index ?? this.visible[0]);
    this.pump();
  }

  subscribe(listener: (index: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.saveTimer) void this.saveLocations();
    this.control.abort(new DOMException('The volume was closed', 'AbortError'));
    for (const index of [...this.jobs.keys()]) this.cancel(index);
    this.measuring?.abort();
    for (const index of [...this.waiters.keys()]) this.refuse(index, 'aborted');
    for (const undo of this.cleanup.splice(0)) undo();
    clearTimeout(this.connectTimer);
    clearTimeout(this.tellTimer);
    clearInterval(this.probeTimer);
    clearInterval(this.touchTimer);
    this.listeners.clear();
    this.held.clear();
  }

  // -- what the page cache and the change feed ask ----------------------------

  evictable(): string[] {
    const from = this.front();
    const distance = (index: number) => (index - from) * this.direction;
    const names = (indexes: number[]) => indexes.map((index) => this.located[index]!.name);
    const all = this.located.flatMap((page, index) =>
      page && !this.wanted.has(index) ? [index] : []
    );
    const read = all.filter((index) => distance(index) < 0);
    const unread = all.filter((index) => distance(index) >= 0);
    return [
      ...names(read.sort((a, b) => distance(a) - distance(b))),
      ...names(unread.sort((a, b) => distance(b) - distance(a)))
    ];
  }

  relist(): void {
    if (this.disposed || !this.started) return;
    if (this.listing) this.listAgain = true;
    else void this.list();
  }

  // -- which pages are wanted -------------------------------------------------

  /** The last visible page in reading direction. */
  private front(): number {
    if (this.visible.length === 0) return 0;
    return this.direction === 1 ? Math.max(...this.visible) : Math.min(...this.visible);
  }

  private aheadCount(): number {
    const { streamAhead } = get(miscSettings);
    const wished =
      streamAhead === 'auto' ? (isMobileData() ? AHEAD_MOBILE : AHEAD_AUTO) : streamAhead;
    return pageCache.usable(this.scope) ? wished : Math.min(wished, AHEAD_MEMORY_ONLY);
  }

  private plan(): void {
    const wanted = new Map<number, PageTicket>();
    this.visible.forEach((index, rank) => wanted.set(index, { level: 'visible', rank }));
    if (this.visible.length > 0) {
      const add = (index: number, ticket: PageTicket) => {
        if (index >= 0 && index < this.count && !wanted.has(index)) wanted.set(index, ticket);
      };
      const { direction } = this;
      const back = direction === 1 ? Math.min(...this.visible) : Math.max(...this.visible);
      for (let step = 1; step <= this.aheadCount(); step++) {
        add(this.front() + step * direction, { level: 'ahead', rank: step });
      }
      for (let step = 1; step <= BEHIND; step++) {
        add(back - step * direction, { level: 'behind', rank: step });
      }
    }

    const near = new Set(this.visible);
    const usable = pageCache.usable(this.scope);
    let bytes = 0;
    for (const index of [...wanted.keys()]) {
      if (near.has(index)) continue;
      bytes += this.bytesOf(index);
      if (bytes <= MEMORY_BYTES) near.add(index);
      // Kept nowhere else, it would be dropped and loaded again on every turn.
      else if (!usable) wanted.delete(index);
    }

    const before = this.wanted;
    this.wanted = wanted;
    this.near = near;
    for (const index of before.keys()) if (!wanted.has(index)) this.leave(index);
    for (const [index, job] of this.jobs) {
      Object.assign(job.ticket, wanted.get(index) ?? this.farTicket(index));
      job.fetch?.moved();
    }
    for (const [index, reason] of [...this.failed]) {
      // Coming back to a page tries it again. Its bytes will not have become an image,
      // but Local Folder's listing does not tell when others are there.
      if (this.isVisible(index) || (reason === 'not-an-image' && !this.local)) continue;
      this.failed.delete(index);
      this.changed(index);
    }
    for (const index of [...this.outdated]) {
      if (this.isVisible(index)) continue;
      this.forgetFile(index);
      this.changed(index);
    }
    this.trim();
  }

  private isVisible(index: number): boolean {
    return this.wanted.get(index)?.level === 'visible';
  }

  private farTicket(index: number): PageTicket {
    return { level: 'behind', rank: FAR + Math.abs(index - this.front()) };
  }

  private bytesOf(index: number): number {
    return this.peek(index)?.size ?? this.located[index]?.size ?? 0;
  }

  /** The page left the wanted set. One that waits is dropped, one that runs is nearly here. */
  private leave(index: number): void {
    const job = this.jobs.get(index);
    if (job?.fetch && !job.fetch.dropUnlessRunning()) return;
    if (job) job.cancelled = true;
    this.jobs.delete(index);
    this.refuse(index, 'aborted');
  }

  /** Give up what does not fit. Without a page cache the memory is all there is: fill it. */
  private trim(): void {
    let room = MEMORY_BYTES;
    for (const index of this.near) if (!this.isVisible(index)) room -= this.bytesOf(index);
    const fill = !pageCache.usable(this.scope);
    const others = [...this.held.keys()].filter((index) => !this.near.has(index));
    const from = this.front();
    others.sort((a, b) => Math.abs(a - from) - Math.abs(b - from));
    for (const index of others) {
      room -= this.bytesOf(index);
      if (!fill || room < 0) this.held.delete(index);
    }
  }

  // -- loading ----------------------------------------------------------------

  private pump(): void {
    if (this.disposed || !this.started) return;
    for (const [index, ticket] of [...this.wanted]) this.want(index, ticket);
    for (const index of [...this.waiters.keys()]) {
      if (!this.wanted.has(index)) this.want(index, this.farTicket(index));
    }
    this.askAnother();
    void this.measure();
  }

  private want(index: number, ticket: PageTicket): void {
    const file = this.peek(index);
    if (file) {
      if (this.near.has(index)) this.held.set(index, file);
      if (!this.outdated.has(index)) return;
    }
    if (this.jobs.has(index) || this.failed.has(index)) return;
    if (this.checking.has(index) || this.doubted.has(index)) return;
    const page = this.located[index];
    if (!page || this.gone.has(index)) return;
    const asked = this.waiters.has(index);
    if (this.isKept(index)) {
      // Kept is all a page needs to be that does not fit in memory.
      if (!asked && !this.near.has(index)) return;
    } else if (!this.mayFetch() || (this.tired.has(index) && ticket.level !== 'visible')) {
      return;
    }
    this.run(index, { page, ticket: { ...ticket }, probe: false, cancelled: false });
  }

  private run(index: number, job: Job): void {
    this.jobs.set(index, job);
    void (async () => {
      try {
        const file = await this.obtain(job);
        if (job.cancelled) return;
        if (file) {
          const size = this.imageOnly ? await readImageSize(file) : null;
          if (job.cancelled) return;
          this.jobs.delete(index);
          this.settle(index, file, size);
        } else {
          this.jobs.delete(index);
          // It counted as kept until now, so nobody was told that it waits too.
          if (this.wait) {
            this.refuse(index, this.wait);
            this.changed(index);
          }
        }
      } catch (error) {
        if (job.cancelled) return;
        this.jobs.delete(index);
        this.fail(index, job, error);
      }
      if (this.retrying === index) {
        this.retrying = null;
        this.changed(index);
      }
      this.pump();
    })();
  }

  /** Null: not kept after all, and nothing may be requested now. */
  private async obtain(job: Job): Promise<File | null> {
    const kept = await pageCache.read(this.scope, this.path, job.page);
    if (kept || job.cancelled) return kept;
    if (!this.access || !this.folder || !(job.probe || this.mayFetch())) return null;
    job.fetch = fetchPage(
      { scope: this.scope, folder: this.folder, page: job.page, access: this.access },
      job.ticket,
      { retry: !job.probe }
    );
    const { file, kept: keeping } = job.fetch;
    const loaded = await file;
    if (job.cancelled) return loaded;
    this.answered();
    keeping
      .catch(() => false)
      .then((isKept) => {
        // Neither memory nor the page cache has room: loaded again and again otherwise.
        const index = this.located.indexOf(job.page);
        if (!isKept && !this.near.has(index)) this.tired.add(index);
      });
    return loaded;
  }

  private settle(index: number, file: File, size: PageSize | null): void {
    this.held.set(index, file);
    this.handed.set(index, new WeakRef(file));
    const replaced = this.outdated.delete(index);
    this.failed.delete(index);
    this.tired.delete(index);
    this.askedTwice.delete(index);
    if (size) this.learnSize(index, { width: size.width, height: size.height }, replaced);
    this.waiters.get(index)?.resolve(file);
    this.waiters.delete(index);
    this.trim();
    this.changed(index);
  }

  private fail(index: number, job: Job, error: unknown): void {
    const reason = error instanceof NotAnImageError ? 'not-an-image' : failureOf(error);
    if (reason === 'no-answer' && this.wait) {
      this.unanswered.add(index);
      return this.enterWait('unreachable');
    }
    if (reason === 'no-answer') {
      this.doubted.add(index);
      return job.probe ? void this.askFolder() : undefined;
    }
    if (reason === 'sign-in') return this.enterWait('sign-in');
    this.answered();
    if (reason === 'gone' || reason === 'nested') return void this.lookFor(index, job.page);
    const forGood = reason === 'refused' || (reason === 'not-an-image' && !this.local);
    if (forGood) this.failPage(index, reason);
    else this.failedNow(index, reason === 'not-an-image' ? reason : 'server');
  }

  /**
   * The sizes of an image-only Local Folder, from the first bytes of its pages. One page
   * after another, and only while none is loading: its disk may do one thing at a time.
   */
  private async measure(): Promise<void> {
    if (!this.local || !this.imageOnly || this.measuring || this.disposed) return;
    if (this.jobs.size > 0 || this.visible.length === 0 || !this.mayFetch()) return;
    const from = this.front();
    const distance = (index: number) => Math.abs(index - from);
    const lacking = this.located.flatMap((page, index) =>
      page && !this.sizes.has(index) && !this.notMeasurable.has(page) ? [index] : []
    );
    if (lacking.length === 0) return;
    const index = lacking.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    const page = this.located[index]!;
    this.measuring = fetchPage(
      { scope: this.scope, folder: this.folder!, page, access: this.access! },
      this.farTicket(index),
      { retry: false }
    );
    try {
      const size = await readImageSize(await this.measuring.file);
      if (!size) this.notMeasurable.add(page);
      else if (this.located[index] === page) {
        this.learnSize(index, { width: size.width, height: size.height }, false);
        this.untold.push(index);
        this.tellTimer ??= setTimeout(() => this.tellSizes(), TELL_SIZES_MS);
      }
    } catch (error) {
      this.notMeasurable.add(page);
      // The status says so in a moment, and the source waits. This one is measured later.
      if (failureOf(error) === 'sign-in') return void this.notMeasurable.delete(page);
    } finally {
      this.measuring = null;
    }
    void this.measure();
  }

  private tellSizes(): void {
    this.tellTimer = undefined;
    for (const index of this.untold.splice(0)) this.changed(index);
  }

  /** It may work the next time: a page nobody sees is asked for again once it is on screen. */
  private failedNow(index: number, reason: 'server' | 'not-an-image' = 'server'): void {
    if (this.isVisible(index)) return this.failPage(index, reason);
    this.tired.add(index);
    this.refuse(index, reason);
  }

  /**
   * Pages whose answer always breaks off must not stop all the others. So before the
   * source waits, another page is asked for, once, and when that is silent too the
   * folder: it is listed. With no page left to ask for, those on their way tell, and
   * without any the folder at once.
   */
  private askAnother(): void {
    if (this.doubted.size === 0 || this.askingFolder || !this.mayFetch()) return;
    if ([...this.jobs.values()].some((job) => job.probe)) return;
    const from = this.front();
    const others = this.located
      .map((_, index) => index)
      .filter((index) => this.isLacking(index) && !this.failed.has(index))
      .filter((index) => !this.doubted.has(index) && !this.tired.has(index))
      .sort((a, b) => Math.abs(a - from) - Math.abs(b - from));
    if (others.length > 0) this.askOnce(others[0]);
    else if (this.jobs.size === 0) void this.askFolder();
  }

  private async askFolder(): Promise<void> {
    this.askingFolder = true;
    await this.list().finally(() => (this.askingFolder = false));
    // An answer of any kind has ended the doubt.
    if (this.doubted.size > 0 && this.mayFetch()) this.enterWait('unreachable');
  }

  /** The server answered, if only with a refusal: it is not away, and the doubted pages are broken. */
  private answered(): void {
    if (this.wait) this.resume();
    const broken = [...this.doubted];
    this.doubted.clear();
    for (const index of broken) this.failedNow(index);
  }

  private failPage(index: number, reason: PageFailedReason): void {
    this.failed.set(index, reason);
    this.refuse(index, reason);
    this.changed(index);
  }

  /** The server has no such page. MEGA gives a new handle on every overwrite: list again. */
  private async lookFor(index: number, page: PageFile): Promise<void> {
    this.checking.add(index);
    let listed = true;
    try {
      if (this.listing || Date.now() - this.listTriedAt >= LIST_AGAIN_MS)
        listed = await this.list();
    } finally {
      this.checking.delete(index);
    }
    if (this.disposed) return;
    const now = this.located[index];
    if (!listed) {
      if (!this.wait && !this.isMissing(index)) this.failPage(index, 'server');
    } else if (now && now.id === page.id && sameVersion(now, page)) {
      if (this.local && !this.askedTwice.has(index)) {
        this.askedTwice.add(index);
        return this.pump();
      }
      this.askedTwice.delete(index);
      this.gone.add(index);
      this.refuse(index, 'missing');
      this.changed(index);
    }
    this.pump();
  }

  private refuse(index: number, reason: PageError['reason']): void {
    const waiter = this.waiters.get(index);
    if (!waiter) return;
    this.waiters.delete(index);
    // Whoever called `load` has the promise; that nobody waits is no error.
    waiter.promise.catch(() => {});
    waiter.reject(new PageError(reason, index));
  }

  private cancel(index: number): void {
    const job = this.jobs.get(index);
    if (!job) return;
    job.cancelled = true;
    job.fetch?.abort();
    this.jobs.delete(index);
  }

  private forgetFile(index: number): void {
    this.held.delete(index);
    this.handed.delete(index);
    this.outdated.delete(index);
  }

  private isKept(index: number): boolean {
    const page = this.located[index];
    return !!page && !this.gone.has(index) && pageCache.has(this.scope, this.path, page);
  }

  private isMissing(index: number): boolean {
    if (index < 0 || index >= this.count) return true;
    if (this.files && (!this.located[index] || this.gone.has(index))) return true;
    return this.folderGone && !this.isKept(index);
  }

  private get disposed(): boolean {
    return this.control.signal.aborted;
  }

  private changed(index: number): void {
    for (const listener of [...this.listeners]) listener(index);
  }

  /** Every page that is not in memory: its state follows the source's. */
  private changedAll(): void {
    for (let index = 0; index < this.count; index++) if (!this.peek(index)) this.changed(index);
  }

  // -- the connection ---------------------------------------------------------

  private mayFetch(): boolean {
    return !this.wait && !!this.access && !!this.folder && !this.folderGone;
  }

  /** The provider, the account or the library's listing may have changed. */
  private checkAccess(): void {
    if (this.disposed) return;
    const access = streamAccess(this.provider, this.scope);
    const had = this.access;
    this.access = access.kind === 'ready' ? access.pages : null;
    if (access.kind === 'connecting') {
      this.connectTimer ??= setTimeout(() => {
        const offline = this.provider !== 'filesystem' && navigator.onLine === false;
        this.enterWait(offline ? 'unreachable' : access.late);
      }, CONNECT_MS);
      return;
    }
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    if (access.kind === 'waiting') return this.enterWait(access.reason);
    // A dead connection is the probe's business; one that was not there is back.
    if (this.wait && (this.wait === 'sign-in' ? access.settled : !had)) return this.resume();
    this.listWhenPossible();
    if (!had) this.pump();
  }

  private enterWait(reason: PageWaitReason): void {
    if (this.disposed || this.wait === reason) return;
    this.wait = reason;
    for (const [index, job] of [...this.jobs]) if (job.fetch) this.cancel(index);
    for (const index of [...this.waiters.keys()]) {
      if (!this.isKept(index)) this.refuse(index, reason);
    }
    this.retrying = null;
    this.doubted.clear();
    clearInterval(this.probeTimer);
    if (reason === 'unreachable') {
      this.probeTimer = setInterval(() => {
        if (!isHidden()) this.probe();
      }, PROBE_MS);
    }
    this.changedAll();
  }

  private resume(): void {
    this.wait = null;
    clearInterval(this.probeTimer);
    this.unanswered.clear();
    this.tired.clear();
    this.changedAll();
    this.listWhenPossible();
    this.pump();
  }

  /**
   * One page, one try: is the server back? `asked`: the page whose "Try again"
   * was pressed, which shows that it is loading. Else each time another page, and
   * after the last one the folder, for the one on screen may be broken itself.
   */
  private probe(asked?: number): void {
    if (this.disposed || !this.wait || !this.started) return;
    if (asked === undefined && this.wait !== 'unreachable') return;
    if (!this.access) return void this.signInFirst(asked);
    if ([...this.jobs.values()].some((job) => job.probe)) return;
    if (!this.files) return this.listWhenPossible();
    const order = [...(asked === undefined ? [] : [asked]), ...this.wanted.keys()];
    const lacking = order.filter((index) => this.isLacking(index));
    const index = lacking.find((index) => index === asked || !this.unanswered.has(index));
    if (index === undefined) {
      this.unanswered.clear();
      return void this.list();
    }
    if (asked !== undefined) {
      this.retrying = index;
      this.changed(index);
    }
    this.askOnce(index);
  }

  /** In the folder, and neither here nor on its way. */
  private isLacking(index: number): boolean {
    return (
      !!this.located[index] &&
      !this.peek(index) &&
      !this.isKept(index) &&
      !this.gone.has(index) &&
      !this.jobs.has(index)
    );
  }

  private askOnce(index: number): void {
    this.run(index, {
      page: this.located[index]!,
      ticket: { level: 'visible', rank: 0 },
      probe: true,
      cancelled: false
    });
  }

  /** The server was away when the app started: without a session no page can be asked for. */
  private async signInFirst(asked?: number): Promise<void> {
    if (this.wait !== 'unreachable') return;
    if (asked !== undefined) {
      this.retrying = asked;
      this.changed(asked);
    }
    try {
      // Imported late: it loads every provider's manager.
      const { resumeSession } = await import('#lib/util/sync/init-providers.js');
      // Signed in, the status store says so, and `checkAccess` goes on from there.
      if (!this.disposed) await resumeSession(this.provider);
    } catch (error) {
      console.warn('[Streaming] not signed in again:', error);
    }
    if (this.disposed || asked === undefined || this.retrying !== asked) return;
    this.retrying = null;
    this.changed(asked);
  }

  // -- the folder -------------------------------------------------------------

  private async start(): Promise<void> {
    const [row] = await Promise.all([
      db.page_locations.get([this.scope, this.path]).catch((error): undefined => {
        console.warn('[Streaming] page locations not read:', error);
      }),
      pageCache.open(this.scope, this.path)
    ]);
    if (this.disposed) return;
    this.started = true;
    if (row) this.recall(row);
    this.plan();
    this.pump();
    this.listWhenPossible();
  }

  private recall(row: PageLocationsRow): void {
    const fresh = Date.now() - row.listed_at < LIST_AGAIN_MS;
    // Local Folder's scope is only a folder's name, which two libraries can share.
    if (this.local && !fresh) {
      this.formerly = row.pages;
      return;
    }
    this.folder = { provider: row.provider, folderId: row.folder_id, path: row.path };
    if (fresh) {
      this.listTriedAt = row.listed_at;
      this.current = true;
    }
    this.apply(row.pages);
  }

  /** Once per session, and again until it worked. */
  private listWhenPossible(): void {
    if (this.started && !this.current && this.access && !this.listing) void this.list();
  }

  private list(): Promise<boolean> {
    return (this.listing ??= this.listNow().finally(() => {
      this.listing = null;
      if (!this.listAgain) return;
      this.listAgain = false;
      void this.list();
    }));
  }

  private async listNow(): Promise<boolean> {
    const { access } = this;
    // As the library lists it now: a folder that was made again has another id.
    const folder = cacheManager.getPageFolder(this.path) ?? this.folder;
    if (!access || !folder) {
      if (access && cacheManager.hasListing()) this.loseFolder({ tell: true });
      return false;
    }
    this.listTriedAt = Date.now();
    for (let tries = 0; ; tries++) {
      try {
        const files = await withStallTimer(
          this.provider,
          this.control.signal,
          LISTING_MS,
          (signal, onBytes) => access.listPages(folder, { signal, onBytes, namesOnly: true })
        );
        if (this.disposed) return false;
        this.current = true;
        this.folder = folder;
        // An upload that starts over, or a folder on its way out: what is here stays.
        if (files.length === 0 && this.files?.length) {
          this.loseFolder({ tell: false });
          return true;
        }
        const back = this.folderGone;
        this.folderGone = false;
        this.apply(files);
        if (back) this.changedAll();
        void pageCache
          .keepOnly(this.scope, this.path, files)
          .catch((error) => console.warn('[Streaming] kept pages not checked:', error));
        await this.saveLocations(Date.now());
        this.answered();
        return true;
      } catch (error) {
        if (this.disposed) return false;
        const reason = failureOf(error);
        const again = reason === 'no-answer' || reason === 'server' || reason === 'rate-limit';
        // With locations at hand the pages themselves tell how the server is.
        if (again && !this.files && !this.wait && tries < RETRY_WAITS_MS.length) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_WAITS_MS[tries]));
          if (this.disposed) return false;
          continue;
        }
        this.listingFailed(reason, folder);
        if (reason !== 'no-answer' && this.mayFetch()) this.answered();
        return false;
      }
    }
  }

  private listingFailed(reason: ReturnType<typeof failureOf>, folder: PageFolder): void {
    if (reason === 'gone') {
      this.current = true;
      this.loseFolder({ tell: true });
    } else if (reason === 'nested') {
      // An archive was put into it. The library's next listing sorts it out;
      // the pages that are known are read on.
      this.current = true;
      void noteNestedFolder(this.scope, folder);
      if (!this.files) this.loseFolder({ tell: false });
    } else if (reason === 'sign-in') {
      this.enterWait('sign-in');
    } else if (!this.files) {
      this.enterWait('unreachable');
    }
  }

  private loseFolder({ tell }: { tell: boolean }): void {
    if (this.folderGone) return;
    this.folderGone = true;
    for (const [index, job] of [...this.jobs]) if (job.fetch) this.cancel(index);
    for (const index of [...this.waiters.keys()]) {
      if (this.isMissing(index)) this.refuse(index, 'missing');
    }
    this.changedAll();
    if (!tell) return;
    const place = PROVIDER_SHORT_LABELS[this.provider];
    showSnackbar(
      `This volume's folder is no longer in ${place}. The pages already loaded stay until you close it.`,
      8000
    );
  }

  /** What the folder holds now, compared with what was known. */
  private apply(files: PageFile[]): void {
    const first = this.files === null;
    const known = new Map((this.files ?? this.formerly).map((file) => [file.name, file]));
    this.files = files.map((file) => {
      const before = known.get(file.name);
      // Learnt from the bytes, it is more than the server knows.
      return before?.width && before.height && sameVersion(before, file)
        ? { ...file, width: before.width, height: before.height }
        : file;
    });
    const before = this.located;
    const { items, missing } = matchPages(this.files, this.pages);
    if (this.imageOnly && missing.length === 0) {
      // Appended pages show at once. Any other change waits for the next open:
      // page numbers do not move under the reader.
      const inOrder = items.every((item, index) => item === this.files![index]);
      for (const file of inOrder ? this.files.slice(items.length) : []) {
        this.pages.push({ img_path: file.name });
        items.push(file);
      }
    }
    this.located = items;

    const changed: number[] = [];
    items.forEach((now, index) => {
      const was = before[index];
      this.gone.delete(index);
      const same = was && now ? sameVersion(was, now) : !was && !now;
      if (!same) {
        this.failed.delete(index);
        this.tired.delete(index);
        this.doubted.delete(index);
        this.cancel(index);
        if (was && now) this.replaced(index);
        changed.push(index);
      }
      if (now && this.imageOnly && !this.sizes.has(index) && now.width && now.height) {
        this.sizes.set(index, { width: now.width, height: now.height });
        if (same) changed.push(index);
      }
    });
    for (const index of [...this.waiters.keys()]) {
      if (this.isMissing(index)) this.refuse(index, 'missing');
    }
    this.plan();
    if (first) this.changedAll();
    else for (const index of changed) this.changed(index);
    this.pump();
  }

  private replaced(index: number): void {
    if (this.isVisible(index) && this.peek(index)) {
      this.outdated.add(index);
    } else {
      this.forgetFile(index);
      if (this.imageOnly) this.sizes.delete(index);
    }
  }

  private learnSize(index: number, size: PageSize, replaced: boolean): void {
    if (replaced || this.local || !this.sizes.has(index)) this.sizes.set(index, size);
    const page = this.located[index];
    if (!page || !this.files || (page.width === size.width && page.height === size.height)) return;
    const measured = { ...page, ...size };
    this.files[this.files.indexOf(page)] = measured;
    this.located[index] = measured;
    this.saveTimer ??= setTimeout(() => void this.saveLocations(), SAVE_SIZES_MS);
  }

  private async saveLocations(listedAt?: number): Promise<void> {
    if (listedAt === undefined && !this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const { scope, path, volumeUuid, files, folder } = this;
    if (!files || !folder) return;
    try {
      await saveLocations(
        { scope, path, volumeUuid },
        {
          folder_id: folder.folderId,
          pages: files,
          ...(listedAt === undefined ? {} : { listed_at: listedAt })
        }
      );
    } catch (error) {
      console.warn('[Streaming] page locations not saved:', error);
    }
  }
}

function isHidden(): boolean {
  return globalThis.document?.visibilityState === 'hidden';
}

/** Only Chromium tells, and only on Android; elsewhere nothing is guessed. */
function isMobileData(): boolean {
  const { connection } = navigator as Navigator & {
    connection?: { type?: string; saveData?: boolean };
  };
  return connection?.type === 'cellular' || connection?.saveData === true;
}
