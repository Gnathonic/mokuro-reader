import {
  derived,
  writable,
  type Readable,
  type Subscriber,
  type Unsubscriber,
  type Writable
} from 'svelte/store';
import type { ListingStore } from './cloud-cache-interface';
import {
  addPageFolder,
  findPageFolder,
  removePageFolder,
  type PageFolderMap
} from './page-folders';
import type { PageFolder } from './provider-interface';

/** One state of a listing cache: its files and its page folders, never apart. */
export interface CacheLibrary<V> {
  readonly files: Map<string, V>;
  readonly pageFolders: PageFolderMap;
}

type FilesMutation<V> = (map: Map<string, V>) => Map<string, V>;
export type LibraryMutation<V> = (library: CacheLibrary<V>) => CacheLibrary<V>;

const NO_PAGE_FOLDERS: PageFolderMap = new Map();

/** The scope of a listing of the root's direct children. No folder has an empty name. */
export const ROOT_SCOPE = '';

/** A listing under way, and the updates made since it was asked. */
interface OpenListing<V> {
  /** Counts up: of two listings the one with the higher number was asked later. */
  asked: number;
  at: number;
  updates: LibraryMutation<V>[];
}

/** One that covers a single folder, or {@link ROOT_SCOPE}. */
interface OpenPartial<V> extends OpenListing<V> {
  scope: string;
}

function onFiles<V>(fn: FilesMutation<V>): LibraryMutation<V> {
  return (library) => ({ ...library, files: fn(library.files) });
}

function onPageFolders<V>(fn: (map: PageFolderMap) => PageFolderMap): LibraryMutation<V> {
  return (library) => {
    const pageFolders = fn(library.pageFolders);
    return pageFolders === library.pageFolders ? library : { ...library, pageFolders };
  };
}

/**
 * How long a burst of incremental cache mutations may settle before
 * subscribers hear about it.
 *
 * Trailing-edge, NOT re-arming: the first mutation of a burst starts the
 * clock, later ones ride along, and the flush publishes whatever the state
 * holds AT FIRE TIME — so sustained activity can never starve subscribers,
 * and a burst can never emit more than once per window. The same shape as
 * `keyedTableMap`'s `schedule()` (150 ms), sized up because the producer here
 * is a serial upload stream (one `cache.add` per completed network write,
 * spaced by round-trip latency) and each emission re-derives the whole
 * catalog downstream (`volumesWithPlaceholders` + the OCR-upgrade matcher
 * walk every cloud archive per new Map identity).
 */
export const CACHE_MUTATION_COALESCE_MS = 300;

/**
 * The provider caches' store, with cache STATE split from store EMISSION.
 *
 * Why: every provider cache used one `writable(Map)` as both its source of
 * truth and its broadcast channel, so each post-upload `cache.add` published
 * a brand-new Map — and `unifiedCloudManager.cloudFiles` subscribers
 * (placeholder generation, the cloud-OCR matcher, cover ingest, every backup
 * badge) re-derived the whole catalog once PER UPLOADED FILE. A
 * sidecar-backfill drain with hundreds of files left performed a full
 * 2,000-archive placeholder regeneration after every single sidecar it
 * uploaded — the same per-write whole-catalog re-derive shape as the cover
 * ingest freeze, arriving through the blind-upload path.
 *
 * The split:
 *
 * - {@link read} is the STATE: synchronous, and NEVER lagged. Every
 *   correctness path — the backfill drain re-deriving "sidecar missing"
 *   before each upload, `getCloudVolumesBySeries`, reconcile, the import
 *   feed's gap checks — reads through the caches' own methods, which all
 *   land here. An `add` is visible to them the moment it returns, so a
 *   just-uploaded file can never be re-uploaded because its record was
 *   sitting in a pending emission.
 * - {@link subscribe} is the EMISSION: incremental mutations
 *   ({@link update}) coalesce on the trailing edge above, so a serial
 *   upload stream costs subscribers one re-derive per window, not one per
 *   file. Full-listing installs and clears ({@link set}) publish
 *   IMMEDIATELY — they are one-shot, consumers wait on them, and a logout's
 *   `clear()` must also cancel any pending emission so a dead account's map
 *   can never be published over the cleared cache.
 *
 * The flush publishes the CURRENT state, never a snapshot: mutations landing
 * while the timer runs are all in the published Map.
 *
 * The state is files AND page folders, published by ONE `set` ({@link library}):
 * two stores set one after the other would run the whole catalog twice, the
 * first time with new folders joined to old files. {@link subscribe} is the
 * files half alone, silent while only page folders change.
 */
export class CoalescedCacheStore<V> implements ListingStore<V> {
  private state: CacheLibrary<V>;
  private published: Writable<CacheLibrary<V>>;
  private filesView: Readable<Map<string, V>>;
  private listed = false;
  private arrived = 0;
  private lastAskedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private revisionToken: object = {};
  private sessionToken: object = {};
  private asked = 0;
  /** The whole listing a fetch has open. */
  private listing: OpenListing<V> | null = null;
  /** The scoped listings open ({@link beginPartialListing}). */
  private partials = new Set<OpenPartial<V>>();

  constructor(initial: Map<string, V> = new Map()) {
    this.state = { files: initial, pageFolders: NO_PAGE_FOLDERS };
    this.published = writable(this.state);
    let last: CacheLibrary<V> | undefined;
    this.filesView = derived(
      this.published,
      (library, set: (files: Map<string, V>) => void) => {
        const onlyFolders =
          last?.files === library.files && last.pageFolders !== library.pageFolders;
        last = library;
        if (!onlyFolders) set(library.files);
      },
      initial
    );
  }

  /** Files and page folders together, in one emission. */
  get library(): Readable<CacheLibrary<V>> {
    return this.published;
  }

  /**
   * Has a whole-library listing been installed since the last {@link clear}?
   * True already while that listing's own emission runs, unlike a cache's
   * `isLoaded()`, which turns true just after it.
   */
  hasListing(): boolean {
    return this.listed;
  }

  /** See {@link ListingStore.listingsArrived}. */
  listingsArrived(): number {
    return this.arrived;
  }

  /** See {@link ListingStore.listedAt}. */
  listedAt(): number {
    return this.listed ? this.lastAskedAt : 0;
  }

  /** See {@link ListingStore.session}. */
  session(): object {
    return this.sessionToken;
  }

  /** The page folders half of {@link read}. */
  readPageFolders(): PageFolderMap {
    return this.state.pageFolders;
  }

  getPageFolder(path: string): PageFolder | null {
    return findPageFolder(this.state.pageFolders, path);
  }

  getPageFolders(series?: string): PageFolder[] {
    const { pageFolders } = this.state;
    return series === undefined
      ? [...pageFolders.values()].flat()
      : (pageFolders.get(series) ?? []);
  }

  /** A folder a change feed told about. A listing that also saw it knows it better. */
  addPageFolder(folder: PageFolder): void {
    this.updateLibrary(
      onPageFolders((map) => addPageFolder(map, folder)),
      onPageFolders((map) => (findPageFolder(map, folder.path) ? map : addPageFolder(map, folder)))
    );
  }

  /** The folder is gone, or turned out to be `nested`. */
  removePageFolder(path: string): void {
    this.updateLibrary(onPageFolders((map) => removePageFolder(map, path)));
  }

  /**
   * The synchronous, never-lagged view of the cache — what `has`/`get`/
   * `getBySeries`/`getAllFiles` and every other correctness read must use.
   * Reading the published side for those (the old `subscribe()()` snapshot
   * idiom) would hand them state up to a window old.
   */
  read(): Map<string, V> {
    return this.state.files;
  }

  /**
   * A token that is replaced on every {@link update} and {@link set}, at once
   * — the STATE's identity, never the emission's. What a derivation over the
   * whole listing memoises on (`unifiedCloudManager`'s folder index): equal
   * tokens mean equal contents, whatever an update function did to the map.
   */
  revision(): object {
    return this.revisionToken;
  }

  /**
   * Svelte store contract over the PUBLISHED files. An arrow property (not a
   * method) so the store can be handed around detached, as `Readable`
   * consumers do.
   */
  subscribe: Readable<Map<string, V>>['subscribe'] = (
    run: Subscriber<Map<string, V>>,
    invalidate?: () => void
  ): Unsubscriber => this.filesView.subscribe(run, invalidate);

  /**
   * An INCREMENTAL mutation (post-upload add, delete, description update):
   * applied to the state immediately — synchronous readers see it before
   * this returns — and published on the coalesced trailing edge.
   *
   * `replay` is what an open listing re-applies to its own map (see
   * {@link beginListing}); it defaults to `fn`. A cache passes its own when the
   * listing may already hold a newer revision than this mutation knew.
   */
  update(fn: FilesMutation<V>, replay: FilesMutation<V> = fn): void {
    this.updateLibrary(onFiles(fn), onFiles(replay));
  }

  /**
   * {@link update} over files and page folders at once. A mutation that answers
   * the very library it was given changed nothing: nothing is published and the
   * revision stands, so that a refresh that found nothing new costs no pass
   * over the catalog.
   */
  updateLibrary(fn: LibraryMutation<V>, replay: LibraryMutation<V> = fn): void {
    this.listing?.updates.push(replay);
    for (const partial of this.partials) partial.updates.push(replay);
    this.apply(fn);
  }

  private apply(fn: LibraryMutation<V>): void {
    const next = fn(this.state);
    if (next === this.state) return;
    this.state = next;
    this.revisionToken = {};
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        // The CURRENT state, not a snapshot from arm time: every mutation
        // that landed during the window rides this one emission.
        this.published.set(this.state);
      }, CACHE_MUTATION_COALESCE_MS);
    }
  }

  /**
   * A FULL install (a fetch's atomic swap) or a clear: publishes NOW and
   * supersedes any pending trailing emission. Cancelling is load-bearing
   * twice over — a pending pre-fetch map must not fire after the fresh
   * listing and re-mint every consumer's derivation, and a pending
   * pre-logout map must not fire after `clear()` and hand consumers a dead
   * account's files.
   */
  set(map: Map<string, V>, pageFolders: PageFolderMap = NO_PAGE_FOLDERS): void {
    this.listed = true;
    this.noteArrival();
    this.replace({ files: map, pageFolders });
  }

  /** Forget everything, the fact that there was a listing included (sign-out, switch). */
  clear(): void {
    this.listed = false;
    this.sessionToken = {};
    this.replace({ files: new Map(), pageFolders: NO_PAGE_FOLDERS });
  }

  private replace(library: CacheLibrary<V>): void {
    this.listing = null;
    this.partials.clear();
    this.cancelPending();
    this.state = library;
    this.revisionToken = {};
    this.published.set(library);
  }

  /**
   * Open a full listing, for a fetch that walks the provider and then swaps
   * its map in. The walk reads each folder at some moment before the swap, so
   * an upload or delete this app makes after that moment is in the state but
   * not in the listing, and a plain {@link set} would erase it (a first
   * `volume-data.json` uploaded mid-walk, gone from the cache, is then
   * written again unread over another device's copy). Until `install`, every
   * {@link update} is recorded too, and `install` replays them onto the
   * listing's map — in arrival order, each update's `replay`.
   *
   * A `set` meanwhile (a `clear()` at sign-out) or a newer listing supersedes
   * this one: `install` then installs nothing and answers false. `abandon`
   * closes a listing that failed; it is a no-op once superseded or installed.
   * `preview` is what `install` would publish, for a cache that skips an
   * install which changes nothing (Drive).
   */
  beginListing(): {
    install(map: Map<string, V>, pageFolders?: PageFolderMap): boolean;
    preview(map: Map<string, V>, pageFolders?: PageFolderMap): CacheLibrary<V>;
    abandon(): void;
  } {
    const listing: OpenListing<V> = { asked: ++this.asked, at: Date.now(), updates: [] };
    this.listing = listing;
    const preview = (files: Map<string, V>, pageFolders: PageFolderMap = NO_PAGE_FOLDERS) =>
      listing.updates.reduce<CacheLibrary<V>>((acc, fn) => fn(acc), { files, pageFolders });
    return {
      preview,
      install: (map, pageFolders) => {
        if (this.listing !== listing) return false;
        const library = preview(map, pageFolders);
        this.set(library.files, library.pageFolders);
        return true;
      },
      abandon: () => {
        if (this.listing === listing) this.listing = null;
      }
    };
  }

  /**
   * Open a SCOPED listing: one folder, or the root's direct children
   * ({@link ROOT_SCOPE}), listed again on its own, whose entries then replace the
   * ones held. Like {@link beginListing}, a write this app makes while it is
   * listed may be missing from what the listing saw, so every {@link update}
   * meanwhile is recorded, and `install` replays them on top.
   *
   * Another scoped listing's answer is recorded only where the two can disagree
   * (the same folder, or either of them the root), and only by a listing that
   * was asked BEFORE it: of two answers the one asked later counts, whichever
   * arrives last. Recorded everywhere, each answer would carry all the earlier
   * ones, and the work would double with every folder of a refresh.
   *
   * A {@link set} meanwhile (a whole-account install, a `clear()` at sign-out)
   * supersedes it: `install` then answers false and nothing is applied.
   */
  beginPartialListing(scope: string): {
    install(fn: LibraryMutation<V>): boolean;
    abandon(): void;
  } {
    const partial: OpenPartial<V> = { scope, asked: ++this.asked, at: Date.now(), updates: [] };
    this.partials.add(partial);
    return {
      install: (fn) => {
        if (!this.partials.delete(partial)) return false;
        const since = partial.updates;
        const answer: LibraryMutation<V> = (library) =>
          since.reduce((acc, update) => update(acc), fn(library));
        if (this.listing && this.listing.asked < partial.asked) this.listing.updates.push(answer);
        for (const other of this.partials) {
          const overlaps =
            other.scope === scope || other.scope === ROOT_SCOPE || scope === ROOT_SCOPE;
          if (overlaps && other.asked < partial.asked) other.updates.push(answer);
        }
        this.apply(answer);
        return true;
      },
      abandon: () => {
        this.partials.delete(partial);
      }
    };
  }

  /**
   * Publish a pending emission NOW; a no-op when nothing is pending (so it
   * never spends a Map identity for nothing). For a fetch that finishes
   * WITHOUT installing a new map ({@link confirm}: Drive's `sameCacheMap`
   * identity-preservation skip), but whose subscribers may still be owed
   * mutations that were riding the timer.
   */
  flush(): void {
    if (this.timer === null) return;
    this.cancelPending();
    this.published.set(this.state);
  }

  /** A whole listing arrived that says what the state says already: {@link flush}, and count it. */
  confirm(): void {
    this.noteArrival();
    this.flush();
  }

  private noteArrival(): void {
    this.arrived++;
    this.lastAskedAt = this.listing?.at ?? Date.now();
  }

  /** Whether a coalesced emission is armed — teardown tests pin this. */
  hasPendingPublish(): boolean {
    return this.timer !== null;
  }

  private cancelPending(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
