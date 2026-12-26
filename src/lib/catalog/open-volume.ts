import { get, writable, type Readable } from 'svelte/store';
import { parseMokuroFile } from '#lib/import/processing.js';
import { isInNamesake } from '#lib/metadata/cloud-sidecar-stamps.js';
import { listSeriesIndexes } from '#lib/metadata/series-index.js';
import { normalizeSeriesKey } from '#lib/metadata/series-key.js';
import { mainMakerOfFile } from '#lib/reader/edit/ocr-label.js';
import { STALL_MS, failureOf, withStallTimer } from '#lib/reader/pages/page-fetch.js';
import { miscSettings } from '#lib/settings/misc.js';
import type { Page, PageLocationsRow, VolumeMetadata } from '#lib/types/index.js';
import { downloadSourceOf } from '#lib/util/cloud-fields.js';
import { queueVolume } from '#lib/util/download-queue.js';
import { currentView, isVolumeOpen, nav, routeParams } from '#lib/util/hash-router.js';
import { generateDeterministicUUID } from '#lib/util/series-extraction.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { libraryOf } from '#lib/util/sync/library-access.js';
import { groupPageFolders } from '#lib/util/sync/page-folders.js';
import { PROVIDER_SHORT_LABELS } from '#lib/util/sync/provider-display.js';
import type {
  CloudFileMetadata,
  PageAccessFailure,
  PageFile,
  PageFolder,
  ProviderType,
  SyncProvider
} from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import {
  classifyMokuroSidecar,
  foldFolderName,
  foldStem,
  isCbzFile,
  isDirectlyInFolder,
  volumeStemsOf
} from '#lib/util/sync/syncable-file.js';
import { requestPersistentStorage } from '#lib/util/upload.js';
import {
  attestationOfListedFile,
  buildPageCharCounts,
  decodeMokuroSidecar
} from './cloud-ocr-upgrade';
import { db } from './db';
import { forgetVolumeData, volumes } from './index';
import { sha256Hex } from './mokuro-hash';
import { provenanceOfFile } from './ocr-provenance';
import { noteNestedFolder } from './page-folder-verdicts';
import { indexPageFolders, pageFolderOfRow } from './placeholders';
import { streamOf, streamScopeOf } from './stream-scope';
import { commitStreamOpen, rowsOfPageFolder, type StreamOpenInput } from './stream-store';
import { volumeRowSignature } from './volume-row-signature';
import { isStreamable, isVolumeInstalled } from './volume-state';

/** Only Local Folder says that it is still at work; elsewhere this is for the whole listing. */
const LISTING_MS = 60_000;
/** How long the app may take to begin its first listing after a start. */
const CONNECT_MS = 30_000;
/** How long to wait for the catalog to have a row that was just written. */
const SHOWN_MS = 3000;

/** The user's last pick, for the open it leads to. */
let picked: { volume: VolumeMetadata; atEdge: boolean } | null = null;

/**
 * The user picked a volume: call it inside the click. `atEdge`: by turning past
 * the last or first page, which never starts a download.
 */
export function openVolume(volume: VolumeMetadata, { atEdge = false } = {}): void {
  const series = seriesInRoute(volume);
  const streams = isStreamable(volume) && get(miscSettings).streamOpenMode === 'open';
  if (isVolumeInstalled(volume) || streams) {
    if (streams && !atEdge) void requestPersistentStorage();
    picked = streams ? { volume, atEdge } : null;
    nav.toReader(series, volume.volume_uuid);
  } else if (atEdge) {
    nav.toSeries(series);
  } else {
    queueVolume(volume);
  }
}

/** The series as the route spells it, when that is this volume's. */
function seriesInRoute(volume: VolumeMetadata): string {
  const { manga } = get(routeParams);
  const same =
    manga === volume.series_uuid ||
    normalizeSeriesKey(manga ?? '') === normalizeSeriesKey(volume.series_title);
  return manga && same ? manga : volume.series_title;
}

export interface StreamOpening {
  uuid: string;
  state: 'connecting' | 'opening' | 'failed';
  error?: string;
}

const opening = writable<StreamOpening | null>(null);

/**
 * The open in progress, or the one that failed; null = none. Set before
 * {@link ensureStreamOpen} returns, so nobody sees a routed volume without it.
 */
export const streamOpening: Readable<StreamOpening | null> = { subscribe: opening.subscribe };

/** `installed`: it is, by now; there is nothing to stream. */
type Opened = { uuid: string; installed?: true } | 'not-streamable';

interface Run {
  uuid: string;
  callers: number;
  /** Told that the volume is not here, while the run waits for the listing. */
  notHere: Set<() => void>;
  control: AbortController;
  result: Promise<Opened>;
}

const runs = new Map<string, Run>();

/**
 * Make the routed volume readable from its page folder. Idempotent: two calls
 * for one volume share one run, which ends when the last of them aborts. The
 * uuid can differ from the one asked for: the route has it already then. After
 * an abort nothing is written, shown or moved, and the call rejects with an
 * `AbortError`; it rejects too when the volume could not be opened, with
 * `streamOpening` at `failed`. Another call tries again.
 *
 * `not-streamable` also for a folder that lists 0 pages beside an archive: it
 * was emptied since the library was listed (`recogniseFolder`). If
 * {@link openVolume} picked it, the archive's download is queued then, as the
 * pick would have; never `atEdge`, for a link or a reload. And for one whose
 * listing rejects with `nested` (`noteNestedFolder`). Without an archive,
 * 0 pages is an upload that has just begun: it opens, its pages `missing`.
 *
 * `notHere` is called when only the first listing can tell, and the row says
 * nothing of a page folder: an archive, almost always. Show its screen then;
 * the answer still comes.
 */
export function ensureStreamOpen(
  uuid: string,
  signal: AbortSignal,
  notHere?: () => void
): Promise<Opened> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let run = runs.get(uuid);
  if (!run) {
    const control = new AbortController();
    run = { uuid, callers: 0, notHere: new Set(), control, result: undefined as never };
    runs.set(uuid, run);
    opening.set({ uuid, state: 'opening' });
    run.result = finish(run);
  } else if (get(opening)?.uuid !== uuid) {
    opening.set({ uuid, state: 'opening' });
  }
  if (notHere) run.notHere.add(notHere);
  return join(run, signal);
}

function join(run: Run, signal: AbortSignal): Promise<Opened> {
  run.callers++;
  return new Promise((resolve, reject) => {
    const leave = () => {
      reject(signal.reason);
      if (--run.callers > 0) return;
      run.control.abort(signal.reason);
      end(run);
      // Left for good: a link to it later is no pick.
      if (picked?.volume.volume_uuid === run.uuid && !isVolumeOpen(run.uuid)) picked = null;
    };
    // Also after a failure: its message belongs to the route that is left now.
    signal.addEventListener('abort', leave, { once: true });
    run.result.then((opened) => {
      signal.removeEventListener('abort', leave);
      resolve(opened);
    }, reject);
  });
}

function end(run: Run): void {
  if (runs.get(run.uuid) === run) runs.delete(run.uuid);
  if (isMine(run)) opening.set(null);
}

const isMine = (run: Run) => get(opening)?.uuid === run.uuid && (runs.get(run.uuid) ?? run) === run;

async function finish(run: Run): Promise<Opened> {
  const { uuid, control } = run;
  try {
    // Not before `ensureStreamOpen` has the run.
    await Promise.resolve();
    const opened = await open(run);
    control.signal.throwIfAborted();
    end(run);
    if (picked?.volume.volume_uuid === uuid) picked = null;
    if (opened !== 'not-streamable' && opened.uuid !== uuid && isVolumeOpen(uuid)) {
      const view = get(currentView);
      const series = 'seriesId' in view ? view.seriesId : '';
      if (view.type === 'reader') nav.toReader(series, opened.uuid, { replaceState: true });
    }
    return opened;
  } catch (error) {
    if (!control.signal.aborted) {
      console.warn('[Streaming] volume not opened:', error);
      if (runs.get(uuid) === run) runs.delete(uuid);
      const message =
        error instanceof OpenError ? error.message : 'This volume could not be opened.';
      if (isMine(run)) opening.set({ uuid, state: 'failed', error: message });
    }
    throw control.signal.aborted ? control.signal.reason : error;
  }
}

/**
 * Local Folder opens a volume by what this device remembers of it, before the folder was read.
 * `tell` is called once when that was wrong: the library's first listing has another text or no
 * such page folder, or the permission came for another folder, at any time. Open it again then.
 * Returns what ends the wait.
 */
export function whenOutdated(uuid: string, tell: () => void): () => void {
  const wasListed = cacheManager.hasListing();
  let over = false;
  const stops: (() => void)[] = [];
  const end = () => {
    over = true;
    stops.forEach((stop) => stop());
  };
  const opened = db.volumes.get(uuid).catch(() => undefined);
  const check = async () => {
    const row = await opened;
    const provider = providerManager.getActiveProvider();
    const scope = provider && streamScopeOf(provider);
    if (over || !scope) return;
    if (row?.stream?.provider !== 'filesystem') return end();
    const isAnother = scope !== row.stream.account_scope;
    if (!isAnother && (wasListed || !cacheManager.hasListing())) return;
    end();
    const folder = cacheManager.getPageFolder(row.stream.path);
    const text = folder && mokuroOf(cacheManager, folder);
    const isGone = !folder || (folder.empty && hasArchive(cacheManager, folder));
    if (!isAnother && !isGone && !(text && isNewer(row, text))) return;
    // The reader has that text still, and would show it where the volume cannot be opened.
    forgetVolumeData(uuid);
    tell();
  };
  stops.push(
    cacheManager.library.subscribe(() => void check()),
    providerManager.status.subscribe(() => void check())
  );
  return end;
}

/** Its message is what the user reads. */
class OpenError extends Error {}

function openError(type: ProviderType, reason: PageAccessFailure, cause?: unknown): OpenError {
  const provider = PROVIDER_SHORT_LABELS[type];
  const words: Partial<Record<PageAccessFailure, string>> = {
    'no-answer': `Cannot reach ${provider}. Open this volume once while connected, or download it for offline reading.`,
    'sign-in': type === 'filesystem' ? allowAgain() : `Sign in to ${provider} to open this volume.`,
    gone: `This volume is no longer in ${provider}.`
  };
  return new OpenError(
    words[reason] ?? `${provider} could not open this volume. Try again later.`,
    {
      cause
    }
  );
}

/** There is no account to sign in to: the browser forgets the permission with every reload. */
function allowAgain(): string {
  const name = get(providerManager.status).providers.filesystem?.folderName;
  return `Chrome needs your permission again to read ${name ? `the folder “${name}”` : 'your folder'}.`;
}

async function open(run: Run): Promise<Opened> {
  const { uuid } = run;
  const { signal } = run.control;
  const pick = picked?.volume.volume_uuid === uuid ? picked : null;

  let row = await db.volumes.get(uuid);
  if (row && isVolumeInstalled(row)) return { uuid, installed: true };
  const pickedPath = pick?.volume.cloudPageFolder?.path;
  let alone: OwnSeries | null = null;
  if (!cacheManager.hasListing()) {
    if (row?.stream?.provider === 'filesystem') await folderKnown();
    if (row && (await keptOf(row))?.located) return { uuid };
    signal.throwIfAborted();
    if (isMine(run)) opening.set({ uuid, state: 'connecting' });
    if (!row || row.stream) await signInFirst();
    signal.throwIfAborted();
    if (row && !row.stream) run.notHere.forEach((tell) => tell());
    const first = await firstListing(signal, folderAllowed);
    if (first === 'folder') alone = await ownSeries(uuid, row, pickedPath);
    signal.throwIfAborted();
    const outcome = alone ? 'listed' : first === 'folder' ? await firstListing(signal) : first;
    if (outcome !== 'listed') {
      // An archive that is not here, as far as anybody knows: that has its own screen.
      if (outcome === 'nobody' || (row && !row.stream)) return 'not-streamable';
      throw openError(outcome.type, outcome.reason);
    }
    if (isMine(run)) opening.set({ uuid, state: 'opening' });
    row = await db.volumes.get(uuid);
  }

  const { listed, folder } = alone ?? {
    listed: cacheManager,
    folder: await findFolder(cacheManager, uuid, row, pickedPath)
  };
  const provider = providerManager.getActiveProvider();
  const scope = provider && streamScopeOf(provider);
  if (!folder || !provider || !scope || folder.provider !== provider.type) return 'not-streamable';

  const [held] = await rowsOfPageFolder(folder, { asked: row?.volume_uuid });
  if (held && isVolumeInstalled(held)) return { uuid: held.volume_uuid, installed: true };
  const leftover = async (): Promise<Opened> => {
    signal.throwIfAborted();
    if (pick && !pick.atEdge && downloadSourceOf(pick.volume) === 'archive') {
      queueVolume(pick.volume);
    }
    return 'not-streamable';
  };
  const archive = hasArchive(listed, folder);
  if (folder.empty && archive) return leftover();

  const kept = held && (await keptOf(held, folder.path));
  const sidecar = mokuroOf(listed, folder);
  const newer = !!sidecar && (!kept || isNewer(held!, sidecar));
  if (kept?.located && !newer) return { uuid: held!.volume_uuid };
  signal.throwIfAborted();

  const reading = newer || !kept ? readText(provider, folder, sidecar, signal) : undefined;
  // `listPages` may reject first; nobody waits for the text then.
  reading?.catch(() => {});
  const listedAt = Date.now();
  let pages: PageFile[];
  try {
    pages = await withStallTimer(provider.type, signal, LISTING_MS, (whileWanted, onBytes) =>
      libraryOf(provider).pages.listPages(folder, {
        signal: whileWanted,
        onBytes,
        namesOnly: true
      })
    );
  } catch (error) {
    signal.throwIfAborted();
    const reason = failureOf(error);
    if (reason === 'nested') {
      await noteNestedFolder(scope, folder);
      return leftover();
    }
    if (kept?.located) return { uuid: held!.volume_uuid };
    throw openError(provider.type, reason, error);
  }
  if (pages.length === 0 && archive) return leftover();

  let text: StreamText | null | undefined;
  try {
    text = await reading;
  } catch (error) {
    signal.throwIfAborted();
    if (!kept) {
      throw error instanceof OpenError ? error : openError(provider.type, failureOf(error), error);
    }
    console.warn('[Streaming] newer text not read, the known one stays:', error);
    if (kept.located) return { uuid: held!.volume_uuid };
  }
  text ??=
    kept && held && kept.ocr
      ? { volume: held, ocr: kept.ocr }
      : await withoutText(folder, pages, held);
  signal.throwIfAborted();
  // A sign-out has emptied this account's streams by now: put nothing back.
  if (providerManager.getActiveProvider() !== provider || streamScopeOf(provider) !== scope) {
    throw openError(provider.type, 'sign-in');
  }

  const { uuid: saved, installed } = await commitStreamOpen({
    scope,
    folder,
    pages,
    listedAt,
    existingUuid: held?.volume_uuid,
    ...text
  });
  forgetVolumeData(saved);
  await rowShown(saved, signal);
  return { uuid: saved, ...(installed && { installed }) };
}

type StreamText = Pick<StreamOpenInput, 'volume' | 'ocr'>;

/**
 * What this device has of a stream: its text (null = image-only), and where its
 * pages are. Undefined without text: another account's row, or one that expired.
 */
async function keptOf(
  row: VolumeMetadata,
  path?: string
): Promise<{ ocr: Page[] | null; located?: PageLocationsRow } | undefined> {
  const from = streamOf(row);
  if (!from || (path && from.path !== path)) return undefined;
  const [ocr, located] = await Promise.all([
    db.volume_ocr.get(row.volume_uuid),
    db.page_locations.get([from.scope, from.path])
  ]);
  if (!ocr && row.mokuro_version !== '') return undefined;
  return { ocr: ocr?.pages ?? null, located };
}

/** The listed `.mokuro` is not the file the text came from. */
function isNewer(row: VolumeMetadata, sidecar: CloudFileMetadata): boolean {
  if (row.mokuro_version === '') return true;
  const listed = attestationOfListedFile(sidecar.provider, sidecar);
  if (!listed) return false;
  const known = row.mokuro_sha256_cloud;
  return (
    known?.provider !== listed.provider ||
    known.size !== listed.size ||
    (known.modified !== undefined &&
      listed.modified !== undefined &&
      known.modified !== listed.modified)
  );
}

/** The server was away when the app started, and this is another try: no listing comes without it. */
async function signInFirst(): Promise<void> {
  const type = get(providerManager.status).currentProviderType;
  if (!type || !providerManager.getProviderInstance(type)?.sessionPending) return;
  const { resumeSession } = await import('#lib/util/sync/init-providers.js');
  await resumeSession(type);
}

/** A listing that failed is not tried again by itself, and an open would wait for the next one in vain. */
async function listAgain(): Promise<void> {
  const provider = providerManager.getActiveProvider();
  if (!provider || cacheManager.hasListing() || get(cacheManager.isFetchingState)) return;
  if (provider.getStatus().needsAttention || isOffline(provider.type)) return;
  const { listAndSync } = await import('#lib/util/sync/init-providers.js');
  await listAndSync(provider);
}

/** After a start it takes a moment until Local Folder knows which folder is picked. */
async function folderKnown(): Promise<void> {
  if (get(providerManager.status).currentProviderType !== 'filesystem') return;
  const provider = await providerManager.getOrLoadProvider('filesystem');
  await provider.whenReady?.();
}

const isOffline = (type: ProviderType) => type !== 'filesystem' && navigator.onLine === false;

type NoListing = 'nobody' | { type: ProviderType; reason: 'no-answer' | 'sign-in' };

/** A Local Folder may be read: a series of it can be listed alone ({@link ownSeries}). */
const folderAllowed = () => (providerManager.getActiveProvider()?.libraryId?.() ? 'folder' : null);

/**
 * Wait for the first listing of the session, or until `sooner` answers. Starts one when none
 * runs. What it says once none is coming.
 */
function firstListing<T extends string = never>(
  signal: AbortSignal,
  sooner?: () => T | null
): Promise<'listed' | NoListing | T> {
  return new Promise((resolve, reject) => {
    const stops: (() => void)[] = [];
    let fetched = false;
    let ended = false;
    const settle = (result: () => void) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      queueMicrotask(() => stops.forEach((stop) => stop()));
      result();
    };
    const abort = () => settle(() => reject(signal.reason));
    const check = (late = false) => {
      const outcome = (!cacheManager.hasListing() && sooner?.()) || listingOutcome(fetched || late);
      if (outcome) settle(() => resolve(outcome));
    };
    const timer = setTimeout(() => {
      if (!get(cacheManager.isFetchingState)) check(true);
    }, CONNECT_MS);
    signal.addEventListener('abort', abort, { once: true });
    stops.push(
      cacheManager.library.subscribe(() => check()),
      providerManager.status.subscribe(() => check()),
      cacheManager.isFetchingState.subscribe((fetching) => {
        // A listing that ended is in the cache by then, or it failed.
        const failed = fetched && !fetching;
        fetched ||= fetching;
        if (failed) check(true);
      })
    );
    // Only now: it can fail before anybody who looks later sees it run.
    listAgain().catch((error) => console.warn('[Streaming] library not listed:', error));
  });
}

function listingOutcome(over: boolean): 'listed' | NoListing | null {
  if (cacheManager.hasListing()) return 'listed';
  const status = get(providerManager.status);
  const type = status.currentProviderType;
  if (!type) return 'nobody';
  if (get(cacheManager.isFetchingState)) return null;
  // The provider itself: a permission that just went is not published yet.
  const own = providerManager.getProviderInstance(type)?.getStatus() ?? status.providers[type];
  if (own && (own.needsAttention || !(own.isAuthenticated || own.hasStoredCredentials))) {
    return { type, reason: 'sign-in' };
  }
  const away = providerManager.getProviderInstance(type)?.sessionPending;
  return over || away || isOffline(type) ? { type, reason: 'no-answer' } : null;
}

/** What a listing answers: the library's, or that of one series. */
type Listed = Pick<typeof cacheManager, 'getPageFolder' | 'getPageFolders' | 'getBySeries'>;

interface OwnSeries {
  listed: Listed;
  folder: PageFolder;
}

/**
 * The volume's page folder from a listing of its series alone; it goes into no cache, so
 * whatever writes still waits for the library. Null = only the library can tell.
 */
async function ownSeries(
  uuid: string,
  row: VolumeMetadata | undefined,
  pickedPath: string | undefined
): Promise<OwnSeries | null> {
  const provider = providerManager.getActiveProvider();
  if (!provider) return null;
  const lookIn = async (series: string): Promise<OwnSeries | null> => {
    const { files, pageFolders } = await libraryOf(provider).listSeriesFolder(series);
    const listed: Listed = {
      getPageFolder: (path) => pageFolders.find((folder) => folder.path === path) ?? null,
      getPageFolders: () => pageFolders,
      getBySeries: () => files
    };
    const folder = await findFolder(listed, uuid, row, pickedPath);
    return folder && !(folder.empty && hasArchive(listed, folder)) ? { listed, folder } : null;
  };
  try {
    const path = (row && streamOf(row)?.path) ?? pickedPath;
    if (path) return await lookIn(path.split('/')[0]);
    const asked = await seriesOf(uuid, row);
    if (!asked) return null;
    const found = provider.findsExactNames ? await lookIn(asked) : null;
    if (found) return found;
    const series = await seriesOnDisk(provider, asked);
    return series && !(provider.findsExactNames && series === asked) ? await lookIn(series) : null;
  } catch (error) {
    console.warn('[Streaming] series not listed, waiting for the library:', error);
    return null;
  }
}

/** The series to look for a volume without a path in: its row's, or the route's, as a title or a uuid. */
async function seriesOf(uuid: string, row: VolumeMetadata | undefined): Promise<string> {
  if (row) return row.series_title;
  const { manga } = get(routeParams);
  if (!manga || !isVolumeOpen(uuid)) return '';
  const sibling = await db.volumes.where('series_uuid').equals(manga).first();
  return sibling?.series_title ?? manga;
}

/**
 * As the disk spells it. A look by name can find a folder in any case and answer with the
 * asked spelling, and the path stored with that would be in no listing.
 */
async function seriesOnDisk(provider: SyncProvider, series: string): Promise<string | undefined> {
  const { folders } = await libraryOf(provider).listRoot();
  if (folders.includes(series)) return series;
  const alike = folders.filter(
    (name) =>
      foldFolderName(name) === foldFolderName(series) || generateDeterministicUUID(name) === series
  );
  return alike.length === 1 ? alike[0] : undefined;
}

async function findFolder(
  listed: Listed,
  uuid: string,
  row: VolumeMetadata | undefined,
  pickedPath: string | undefined
): Promise<PageFolder | null> {
  const from = row && streamOf(row);
  const path = from?.path ?? pickedPath;
  const direct = path ? listed.getPageFolder(path) : null;
  if (direct) return direct;
  const folders = groupPageFolders(listed.getPageFolders());
  if (folders.size === 0) return null;
  const records = await listSeriesIndexes();
  const index = indexPageFolders(
    folders,
    new Map(records.map((record) => [record.series_key, record]))
  );
  if (row) return pageFolderOfRow(index, { ...row, stream: undefined }) ?? null;
  return (
    index.byUuid.get(uuid) ??
    // A link from before `series.json` was known names the uuid of the path.
    [...index.byKey.values()].find((folder) => generateDeterministicUUID(folder.path) === uuid) ??
    null
  );
}

/** What lies directly beside a page folder. */
function beside(
  listed: Listed,
  folder: PageFolder
): { files: CloudFileMetadata[]; series: string; stem: string } {
  const [series, name] = folder.path.split('/');
  const files = (listed.getBySeries(series) as CloudFileMetadata[]).filter((file) =>
    isDirectlyInFolder(file.path, series)
  );
  return { files, series, stem: name };
}

const basename = (file: CloudFileMetadata) => file.path.slice(file.path.lastIndexOf('/') + 1);

function hasArchive(listed: Listed, folder: PageFolder): boolean {
  const { files, stem } = beside(listed, folder);
  return files.some(
    (file) =>
      isCbzFile(file.path) && foldStem(basename(file).slice(0, -'.cbz'.length)) === foldStem(stem)
  );
}

/**
 * The folder's own `.mokuro`: one that lies beside it first, then the name spelled
 * the same, then plain before `.gz`, then the newest.
 */
function mokuroOf(listed: Listed, folder: PageFolder): CloudFileMetadata | undefined {
  const { files, series, stem } = beside(listed, folder);
  const stems = volumeStemsOf(files, listed.getPageFolders(series));
  const ranked = files.flatMap((file) => {
    const sidecar = classifyMokuroSidecar(basename(file), stems);
    if (sidecar.kind !== 'primary' || foldStem(sidecar.stem) !== foldStem(stem)) return [];
    const rank =
      (isInNamesake(folder, file) ? 4 : 0) + (sidecar.stem === stem ? 0 : 2) + (sidecar.gz ? 1 : 0);
    return [{ file, rank, age: -(Date.parse(file.modifiedTime) || 0) }];
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.age - b.age)[0]?.file;
}

/** Null = there is no `.mokuro`. One that is listed and cannot be read is an error. */
async function readText(
  provider: SyncProvider,
  folder: PageFolder,
  sidecar: CloudFileMetadata | undefined,
  signal: AbortSignal
): Promise<StreamText | null> {
  if (!sidecar) return null;
  const blob = await withStallTimer(provider.type, signal, STALL_MS, (_, onBytes) =>
    provider.downloadFile(sidecar, onBytes)
  );
  const unreadable = (cause?: unknown) =>
    new OpenError(`The text of this volume (${basename(sidecar)}) could not be read.`, { cause });
  try {
    // Local Folder's file would be read from the disk by each of the two below.
    const bytes = new Blob([await blob.arrayBuffer()]);
    const file = await decodeMokuroSidecar(sidecar.path, bytes);
    if (!file) throw unreadable();
    const [parsed, sha256] = await Promise.all([parseMokuroFile(file), sha256Hex(file)]);
    const ocr = parsed.pages as unknown as Page[];
    if (!Array.isArray(ocr) || ocr.length === 0) throw unreadable();
    const { totalChars, cumulative } = buildPageCharCounts(ocr);
    const provenance = await provenanceOfFile(parsed, ocr);
    const maker = mainMakerOfFile(provenance, parsed.version);
    const cloud = sha256 ? attestationOfListedFile(provider.type, sidecar) : undefined;
    return {
      ocr,
      volume: {
        ...(await identityOf(folder)),
        ...(parsed.volumeUuid ? { volume_uuid: String(parsed.volumeUuid) } : {}),
        ...(parsed.seriesUuid ? { series_uuid: String(parsed.seriesUuid) } : {}),
        // '' would say that the volume has no text.
        mokuro_version: parsed.version || '0.0.0',
        page_count: ocr.length,
        character_count: totalChars,
        page_char_counts: cumulative,
        ...(sha256 ? { mokuro_sha256: sha256 } : {}),
        ...(cloud ? { mokuro_sha256_cloud: cloud } : {}),
        ...(provenance ? { ocr_provenance: [provenance] } : {}),
        ...(maker ? { ocr_maker: maker } : {})
      }
    };
  } catch (error) {
    throw error instanceof OpenError ? error : unreadable(error);
  }
}

async function withoutText(
  folder: PageFolder,
  pages: PageFile[],
  held: VolumeMetadata | undefined
): Promise<StreamText> {
  // The counts of an OCR layer that is here stay while they fit the pages.
  const layered = held?.mokuro_version === '' && held.page_char_counts.length === pages.length;
  return {
    ocr: null,
    volume: {
      ...(await identityOf(folder)),
      mokuro_version: '',
      page_count: pages.length,
      character_count: layered ? held.character_count : 0,
      page_char_counts: layered ? held.page_char_counts : pages.map(() => 0)
    }
  };
}

/** Titles as the cloud spells them, and the uuids its placeholder has. */
async function identityOf(folder: PageFolder) {
  const [series_title, volume_title] = folder.path.split('/');
  const sibling = await db.volumes.where('series_title').equalsIgnoreCase(series_title).first();
  return {
    series_title,
    volume_title,
    volume_uuid: generateDeterministicUUID(folder.path),
    series_uuid: sibling?.series_uuid ?? generateDeterministicUUID(series_title)
  };
}

/**
 * The reader takes its row from the `volumes` store, which follows the database
 * a moment later: mounted before that, it would show the row of before.
 */
async function rowShown(uuid: string, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      stop();
      resolve();
    };
    const timer = setTimeout(done, SHOWN_MS);
    signal.addEventListener('abort', done, { once: true });
    const stop = volumes.subscribe(async (all) => {
      const shown = all?.[uuid];
      // Read each time: right after the row its cover is written, and the store shows both at once.
      const row = shown && (await db.volumes.get(uuid).catch(() => undefined));
      if (row && volumeRowSignature(row) === volumeRowSignature(shown)) done();
    });
  });
}
