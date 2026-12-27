/**
 * Back up installed volumes as page folders (`docs/agents/streaming.md`,
 * "Uploading page folders"): the pages one by one into `<Series>/<Volume>/`,
 * then the cover, then the `.mokuro`, which is what says that the upload is
 * complete. Nothing that is in the cloud is replaced: every round lists the
 * folder and sends what it lacks, so resuming and retrying are the same thing.
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import { migrateLegacyBrowserOcr } from '#lib/browser-ocr/migrate.js';
import { db } from '#lib/catalog/db.js';
import { recordUploadedPrimarySidecarBlob } from '#lib/catalog/mokuro-upload-record.js';
import { noteNestedFolder } from '#lib/catalog/page-folder-verdicts.js';
import { streamScopeOf } from '#lib/catalog/stream-scope.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { hasCoverSidecarExtension } from '#lib/metadata/cloud-sidecar-stamps.js';
import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { getBackupUiBridge } from './backup-ui';
import { generateVolumeSidecarsFromDb } from './compress-volume';
import { naturalSort } from './natural-sort';
import { displayableImageBlob, toRasterImageFile } from './raster-image';
import {
  accountCanAddFiles,
  accountCanAddToSeries,
  CANNOT_ADD_FILES_MESSAGE,
  CANNOT_ADD_TO_SERIES_MESSAGE
} from './sync/account-capabilities';
import { cacheManager } from './sync/cache-manager';
import { uploadCacheEntry } from './sync/cloud-cache-interface';
import { throwIfAborted } from './sync/core/page-request';
import { storageFullMessage, workerFailureKind } from './sync/core/storage-full';
import { freshGateStatus } from './sync/identity-gates';
import { libraryOf } from './sync/library-access';
import { listSeriesNow } from './sync/listing-refresh';
import {
  pageFolderHarmedByUpload,
  pageFolderOfVolume,
  pageFolderTitle,
  pageFolderUsing
} from './sync/page-folder-guard';
import {
  evidenceBeside,
  isIgnoredName,
  isPageFolderCandidate,
  isPagePath,
  MAX_PAGES,
  volumeNamesOf
} from './sync/page-folders';
import {
  PageAccessError,
  ProviderError,
  type CloudFileMetadata,
  type PageFile,
  type PageFolder,
  type ProviderType,
  type SyncProvider
} from './sync/provider-interface';
import { foldStem, isCbzFile, isDirectlyInFolder } from './sync/syncable-file';
import { isUploadUnfinished, noteUpload } from './sync/unfinished-uploads';
import { unifiedCloudManager } from './sync/unified-cloud-manager';
import { registerUploadCanceller } from './sync/upload-cancellation';
import { prepareSeriesUploadTarget } from './upload-worker-credentials';
import { answerAuthRefresh, TransientAuthRefreshError } from './worker-auth-refresh';

const PAGES_AT_ONCE = 3;
/** Waits between rounds that sent nothing; after the last one the volume has failed. */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];
const DONE_TRAY_MS = 3_000;
const FAILED_TRAY_MS = 15_000;
/** A sign-out waits this long for the requests under way. */
const SIGN_OUT_WAIT_MS = 10_000;

/** Trying again would change nothing. The message is for the user. */
class PageFolderRefused extends Error {}
/** A listing lacks pages this run sent. It asks again; sent again, a page may be there twice. */
class PagesGone extends Error {
  constructor(count: number) {
    super(
      `${count} ${count === 1 ? 'page is' : 'pages are'} not in the folder any more. Back it up again.`
    );
  }
}

const FINAL_CODES = new Set([
  'QUOTA_EXCEEDED',
  'TARGET_EXISTS',
  'PAGE_FOLDER',
  'PERMISSION_DENIED',
  'NOT_AUTHENTICATED',
  'UPLOAD_CANCELLED',
  'PAGE_REFUSED'
]);

function isFinal(error: unknown): boolean {
  if (error instanceof PageFolderRefused || workerFailureKind(error) === 'quota') return true;
  if (!(error instanceof ProviderError)) return false;
  return error.isAuthError || FINAL_CODES.has(error.code ?? '');
}

interface Job {
  volume: VolumeMetadata;
  provider: SyncProvider;
  /** The account it was queued for; null while that is not known. */
  scope: string | null;
  /** The series folder, as the cloud spells it. */
  series: string;
  stop: AbortController;
}

const jobs = writable<Job[]>([]);
let running: Promise<void> | null = null;

/** The volumes queued or being uploaded as page folders, by uuid. */
export const pageFolderBackups: Readable<ReadonlySet<string>> = derived(
  jobs,
  ($jobs) => new Set($jobs.map((job) => job.volume.volume_uuid))
);

/** Resolves once nothing is queued and the last run has refreshed the listing. */
export async function pageFolderBackupSettled(): Promise<void> {
  while (running) await running;
}

/**
 * Upload installed volumes as page folders, one after another. Volumes that are
 * queued already, or not installed, are left out. Gives its own notices.
 */
export function queuePageFolderBackup(volumes: VolumeMetadata[]): void {
  const { notify } = getBackupUiBridge();
  const provider = unifiedCloudManager.getActiveProvider();
  if (!provider) {
    notify('Please connect to a cloud storage provider first');
    return;
  }
  const status = provider.getStatus();
  if (status.isReadOnly || !accountCanAddFiles(status)) {
    notify(CANNOT_ADD_FILES_MESSAGE);
    return;
  }

  const queued = new Set(get(pageFolderBackups));
  const added: Job[] = [];
  let closed = 0;
  for (const volume of volumes) {
    if (!isVolumeInstalled(volume) || queued.has(volume.volume_uuid)) continue;
    const series = unifiedCloudManager.resolveCloudFolderTitle(volume.series_title);
    if (!accountCanAddToSeries(status, series)) {
      closed++;
      continue;
    }
    queued.add(volume.volume_uuid);
    const scope = streamScopeOf(provider);
    added.push({ volume, provider, scope, series, stop: new AbortController() });
  }
  if (added.length > 0) {
    added.sort(
      (a, b) =>
        naturalSort(a.series, b.series) || naturalSort(a.volume.volume_title, b.volume.volume_title)
    );
    for (const { volume } of added) {
      const { addProgress } = getBackupUiBridge();
      addProgress(processId(volume), `Uploading pages of ${volume.volume_title}`, 'Queued...', 0);
    }
    jobs.update((held) => [...held, ...added]);
    const count = `${added.length} volume${added.length === 1 ? '' : 's'}`;
    notify(`Uploading ${count} as page folder${added.length === 1 ? '' : 's'}`);
    running ??= run();
  } else if (closed > 0) {
    notify(CANNOT_ADD_TO_SERIES_MESSAGE);
  }
}

registerUploadCanceller(
  async (type) => {
    const theirs = get(jobs).filter((job) => job.provider.type === type);
    if (theirs.length === 0) return;
    for (const job of theirs) job.stop.abort();
    const settled = new AbortController();
    await Promise.race([
      pageFolderBackupSettled().then(() => settled.abort()),
      pause(SIGN_OUT_WAIT_MS, settled.signal)
    ]);
  },
  { atEverySignOut: true }
);

/**
 * Is this volume in the cloud as a page folder, whole as far as is known here?
 * Not while an upload of this device is unfinished, and with OCR only once its
 * `.mokuro` is listed: that is sent last. Pages another device still owes to an
 * image-only volume, or to one whose archive brought the `.mokuro`, do not show.
 */
export function isBackedUpAsPages(
  volume: Pick<VolumeMetadata, 'series_title' | 'volume_title' | 'mokuro_version'>,
  provider = unifiedCloudManager.getActiveProvider()
): boolean {
  const listing = provider && cacheManager.getCache(provider.type)?.listing;
  if (!listing || listing.getPageFolders().length === 0) return false;
  const series = unifiedCloudManager.resolveCloudFolderTitle(volume.series_title);
  const folder = pageFolderOfVolume(listing.getPageFolders(series), volume.volume_title);
  if (!folder || folder.empty) return false;
  if (isUploadUnfinished(provider, folder.path)) return false;
  return (
    !volume.mokuro_version ||
    hasMokuroBeside(
      pageFolderTitle(folder),
      series,
      unifiedCloudManager.getCloudVolumesBySeries(series)
    )
  );
}

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const processId = (volume: VolumeMetadata) => `page-folder-${volume.volume_uuid}`;

/** A write to a disk that was cut off leaves the file it had made, empty: as good as none. */
const isCutOff = (type: ProviderType, { size }: { size: number }) =>
  type === 'filesystem' && size === 0;

function hasMokuroBeside(name: string, series: string, files: CloudFileMetadata[]): boolean {
  const beside = files.filter(
    (file) => isDirectlyInFolder(file.path, series) && !isCutOff(file.provider, file)
  );
  return evidenceBeside(name, volumeNamesOf(beside.map((file) => basename(file.path))))
    .mokuroBeside;
}

async function run(): Promise<void> {
  for (;;) {
    const changed = new Map<SyncProvider, Set<string>>();
    for (let job = get(jobs)[0]; job; job = get(jobs)[0]) {
      const current = job;
      const sent = await runJob(current);
      // Signing out: nobody will look at that listing.
      if (current.stop.signal.aborted) changed.delete(job.provider);
      else if (sent)
        changed.set(job.provider, (changed.get(job.provider) ?? new Set()).add(job.series));
      jobs.update((held) => held.filter((other) => other !== current));
    }
    for (const [provider, series] of changed) {
      if (unifiedCloudManager.getActiveProvider() !== provider) continue;
      try {
        // No receipt but Drive's names the folder: only a listing knows it.
        await unifiedCloudManager.refreshListingFor([...series]);
      } catch (error) {
        console.warn('[page folders] could not refresh the listing:', error);
      }
    }
    if (get(jobs).length > 0) continue;
    // Here, not in a `finally`: a volume queued before that ran would wait for good.
    running = null;
    return;
  }
}

/** Did it send anything? Never rejects. */
async function runJob(job: Job): Promise<boolean> {
  const { volume, provider } = job;
  const ui = getBackupUiBridge();
  const id = processId(volume);
  const upload = new PageFolderUpload(job, (status, percent) =>
    ui.updateProgress(id, status, percent)
  );
  try {
    const withText = await upload.run();
    ui.updateProgress(id, 'Backup complete', 100);
    ui.notify(
      `Backed up ${volume.volume_title} as a page folder` +
        (withText ? '' : ', without its text: only the edited text is on this device')
    );
    setTimeout(() => ui.removeProgress(id), DONE_TRAY_MS);
  } catch (error) {
    if (job.stop.signal.aborted) {
      ui.removeProgress(id);
      return upload.sent.size > 0;
    }
    console.error(`[page folders] '${volume.volume_title}' was not finished:`, error);
    const reason =
      workerFailureKind(error) === 'quota'
        ? storageFullMessage(provider.type)
        : error instanceof Error
          ? error.message
          : 'Unknown error';
    ui.updateProgress(id, `Upload failed: ${reason}`, 0);
    (ui.notifyError ?? ui.notify)(`Page folder of ${volume.volume_title} not finished: ${reason}`);
    setTimeout(() => ui.removeProgress(id), FAILED_TRAY_MS);
  }
  return upload.sent.size > 0;
}

/** Throws unless `provider` is still signed in to the account of `scope`. */
export function assertSignedInAs(provider: SyncProvider, scope: string | null): void {
  const isActive = unifiedCloudManager.getActiveProvider() === provider;
  if (!isActive || !provider.isAuthenticated() || streamScopeOf(provider) !== scope) {
    throw new PageFolderRefused(`This device is no longer signed in to ${provider.name}`);
  }
}

/** Google Drive's account is not known before the first listing. */
async function learnAccount({ scope, provider }: Job): Promise<void> {
  if (scope || cacheManager.getCache(provider.type)?.isLoaded()) return;
  await unifiedCloudManager.fetchAllCloudVolumes({ refreshIndexes: false });
}

/** Where a volume's page folder is, or will be, by a listing made just now. */
interface Place {
  /** `<Series>/<Volume>`. */
  path: string;
  /** Null: not there, or not listed yet. */
  folder: PageFolder | null;
  files: CloudFileMetadata[];
  pageFolders: PageFolder[];
}

class PageFolderUpload {
  /** The pages this run sent. A listing that lacks one lags, or another device took it away. */
  readonly sent = new Set<string>();
  /** Sent last in the next round, so that one bad page does not hold up the others. */
  private readonly failed = new Set<string>();
  private folders: DriveFolders = new Map();

  constructor(
    private readonly job: Job,
    private readonly report: (status: string, percent: number) => void
  ) {}

  /**
   * Rounds of "list, then send what is missing", the cover and the `.mokuro`
   * once no page is. False: the volume has text that could not be sent.
   */
  async run(): Promise<boolean> {
    this.report('Preparing...', 0);
    await learnAccount(this.job);
    const { row, files } = await this.readVolume();
    const absent = new Set(row.missing_page_paths ?? []);
    let failures = 0;
    for (;;) {
      const before = this.sent.size;
      try {
        this.stopIfUnwanted();
        const place = await this.findPlace();
        const listed = place.folder ? await this.listPages(place.folder) : [];
        const pages = pagesToSend(files, absent, listed, place.path);
        const unseen = missingPages(this.job.provider, pages, listed, place.path);
        const missing = unseen.filter((name) => !this.sent.has(name));
        if (missing.length === 0) {
          // The `.mokuro` says that every page is there, and only the listing knows.
          if (unseen.length > 0) throw new PagesGone(unseen.length);
          const withText = await this.finish(row, place);
          await this.expectStillThere(place, pages.size);
          noteUpload(this.job.provider, place.path, false);
          return withText;
        }
        missing.sort((a, b) => Number(this.failed.has(a)) - Number(this.failed.has(b)));
        noteUpload(this.job.provider, place.path, true);
        await this.sendRound(place, pages, missing);
      } catch (error) {
        this.stopIfUnwanted();
        if (isFinal(error)) throw error;
        if (this.sent.size > before) failures = 0;
        if (failures === RETRY_DELAYS_MS.length) throw error;
        console.warn('[page folders] will try again:', error);
        await pause(RETRY_DELAYS_MS[failures++], this.job.stop.signal);
      }
    }
  }

  private async readVolume() {
    const { volume, provider, series } = this.job;
    const [row, stored] = await Promise.all([
      db.volumes.get(volume.volume_uuid),
      db.volume_files.get(volume.volume_uuid)
    ]);
    if (!row || !stored || !isVolumeInstalled(row)) {
      throw new PageFolderRefused('The volume is no longer on this device');
    }
    if (!accountCanAddToSeries(await freshGateStatus(provider), series)) {
      throw new PageFolderRefused(CANNOT_ADD_TO_SERIES_MESSAGE);
    }
    return { row, files: stored.files };
  }

  private async finish(row: VolumeMetadata, place: Place): Promise<boolean> {
    const { provider, series } = this.job;
    this.report('Uploading cover and text...', 100);
    const stem = pageFolderTitle(place);
    // A listing may not show the folder yet, and the guard goes by what is listed.
    const own = { provider: provider.type, folderId: '', path: place.path };
    const { hasText } = await uploadMissingSidecars(
      provider,
      { volumeUuid: row.volume_uuid, series, stem },
      { files: place.files, pageFolders: [...place.pageFolders, own] },
      () => this.stopIfUnwanted()
    );
    return hasText || !row.mokuro_version || hasMokuroBeside(stem, series, place.files);
  }

  /**
   * MEGA sends a cover again whose series lies in the bin, and makes the series anew for
   * it: right for an archive, but the pages stay in the bin. The tree is a new one by then.
   */
  private async expectStillThere({ folder }: Place, pages: number): Promise<void> {
    if (this.job.provider.type !== 'mega' || !folder) return;
    const now = await this.findPlace();
    if (now.folder?.folderId !== folder.folderId) throw new PagesGone(pages);
  }

  private stopIfUnwanted(): void {
    const { job } = this;
    throwIfAborted(job.stop.signal);
    // A sign-out stops the job, so the first account seen here is still its own. One
    // that is not known any more may be anybody's.
    job.scope ??= streamScopeOf(job.provider);
    assertSignedInAs(job.provider, job.scope);
  }

  private async findPlace(): Promise<Place> {
    const { volume, provider, series } = this.job;
    const { files, pageFolders, otherFolders } = await listSeriesNow(provider, series);
    const folder = pageFolderOfVolume(pageFolders, volume.volume_title);
    const stem = folder ? pageFolderTitle(folder) : archiveStemOf(files, series, volume);
    const path = `${series}/${stem}`;

    // Such a folder would not be listed, and then its pages would be sent again and again.
    const hiddenName = isIgnoredName(stem) && !hasMokuroBeside(stem, series, files);
    if (!isPageFolderCandidate(path) || hiddenName) {
      throw new PageFolderRefused(`A page folder cannot be called '${stem}'`);
    }
    // By name a provider may write into either of the two.
    if (pageFolders.filter((other) => other.path === path).length > 1) {
      throw new PageFolderRefused(
        `${provider.name} holds two folders called '${path}'. Remove one of them there first.`
      );
    }
    const inside = `${foldStem(path)}/`;
    if (
      !folder &&
      (files.some((file) => foldStem(file.path).startsWith(inside)) ||
        otherFolders.some((name) => foldStem(name) === foldStem(stem)))
    ) {
      throw holdsOther(provider, path);
    }
    return { path, folder, files, pageFolders };
  }

  private async listPages(folder: PageFolder): Promise<PageFile[]> {
    const { provider, stop } = this.job;
    try {
      return await libraryOf(provider).pages.listPages(folder, {
        signal: stop.signal,
        confirm: true
      });
    } catch (error) {
      if (!(error instanceof PageAccessError) || error.reason !== 'nested') throw error;
      await noteNestedFolder(streamScopeOf(provider), folder);
      throw holdsOther(provider, folder.path);
    }
  }

  private async sendRound(
    place: Place,
    pages: Map<string, File>,
    missing: string[]
  ): Promise<void> {
    const { provider, series } = this.job;
    // By its id, not by its name: the listing knows a folder that Drive's search may not find yet.
    if (place.folder) this.folders.set(place.path, Promise.resolve(place.folder.folderId));
    const deliver = await pageSender(provider, place.path, this.folders);
    let done = pages.size - missing.length;
    const send = async (name: string) => {
      this.stopIfUnwanted();
      this.report(`${done} of ${pages.size} pages`, Math.round((done / pages.size) * 100));
      const page = pages.get(name)!;
      try {
        await deliver(name, (await toRasterImageFile(page, name)) ?? displayableImageBlob(page));
      } catch (error) {
        this.failed.add(name);
        // For the next round: what is under way goes where this round began.
        this.folders = new Map();
        throw error;
      }
      this.sent.add(name);
      done++;
    };

    if (!place.folder && this.sent.size === 0) {
      // One page makes the folder. The next round lists it, so that a provider
      // that guards the pages of listed folders knows this one.
      if (provider.type !== 'google-drive') await prepareSeriesUploadTarget(provider, series);
      return send(missing[0]);
    }
    // Two uploads that make one folder at once make two on Drive and MEGA.
    const isMissing = new Set(missing);
    const made = new Set([...pages.keys()].filter((n) => !isMissing.has(n)).map(folderOf));
    const waiting: string[] = [];
    for (const name of missing) {
      if (made.has(folderOf(name))) {
        waiting.push(name);
        continue;
      }
      await send(name);
      made.add(folderOf(name));
    }
    let broken = false;
    const work = async () => {
      while (!broken && waiting.length > 0) {
        await send(waiting.shift()!).catch((error: unknown) => {
          broken = true;
          throw error;
        });
      }
    };
    const results = await Promise.allSettled(Array.from({ length: PAGES_AT_ONCE }, work));
    // One that ends the upload before one that only asks for another round.
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
    if (errors.length > 0) throw errors.find(isFinal) ?? errors[0];
  }
}

const folderOf = (name: string) => name.slice(0, Math.max(name.lastIndexOf('/'), 0));

function holdsOther(provider: SyncProvider, path: string): PageFolderRefused {
  return new PageFolderRefused(
    `The folder '${path}' in ${provider.name} holds other files. Nothing in it was changed.`
  );
}

/** The volume's archive as the cloud spells it, so that folder and archive are one volume. */
function archiveStemOf(files: CloudFileMetadata[], series: string, volume: VolumeMetadata): string {
  const title = volume.volume_title;
  const stems = files
    .filter((file) => isDirectlyInFolder(file.path, series) && isCbzFile(file.path))
    .map((file) => basename(file.path).slice(0, -4));
  if (stems.includes(title)) return title;
  const key = normalizeVolumeTitleKey(title);
  return stems.filter((s) => normalizeVolumeTitleKey(s) === key).sort(naturalSort)[0] ?? title;
}

/**
 * The pages under the names they get in the folder: their plain file names, as
 * in an archive, or with their subfolders when two are called the same. A
 * folder that holds pages keeps the way it was made. One that holds a page this
 * volume does not have is another scan: mixing the two would spoil both.
 */
function pagesToSend(
  files: Record<string, File>,
  absent: Set<string>,
  listed: PageFile[],
  path: string
): Map<string, File> {
  const paths = Object.keys(files).sort(naturalSort);
  if (paths.length > MAX_PAGES) {
    throw new PageFolderRefused(`A page folder holds at most ${MAX_PAGES} pages`);
  }
  const common = commonFolderOf(paths);
  const namings = [(p: string) => basename(p), (p: string) => p.slice(common.length)]
    .map((naming) => new Map(paths.map((p) => [naming(p), p])))
    .filter((names) => {
      // A store may take two spellings of one name for the same file.
      const folded = new Set([...names.keys()].map(foldStem));
      return folded.size === paths.length && [...names.keys()].every(isPagePath);
    });
  if (paths.length === 0 || namings.length === 0) {
    throw new PageFolderRefused(
      'The page files of this volume have names a page folder cannot use'
    );
  }
  const names = namings.find((candidate) => {
    const known = new Set([...candidate.keys()].map(foldStem));
    return listed.every((page) => known.has(foldStem(page.name)));
  });
  if (!names) {
    throw new PageFolderRefused(
      `The folder '${path}' already holds pages of another copy. Nothing in it was changed.`
    );
  }
  return new Map([...names].filter(([, p]) => !absent.has(p)).map(([name, p]) => [name, files[p]]));
}

/** The folders every path starts with, with the last slash: a wrapper from the import. */
function commonFolderOf(paths: string[]): string {
  let common = folderOf(paths[0] ?? '');
  while (common && !paths.every((p) => p.startsWith(`${common}/`))) common = folderOf(common);
  return common && `${common}/`;
}

/** What the folder lacks. Throws for a page that is there with other bytes. */
function missingPages(
  provider: SyncProvider,
  pages: Map<string, File>,
  listed: PageFile[],
  path: string
): string[] {
  const held = new Map(listed.map((page) => [foldStem(page.name), page]));
  return [...pages].flatMap(([name, file]) => {
    const page = held.get(foldStem(name));
    if (!page) return [name];
    if (page.size === file.size) return [];
    if (isCutOff(provider.type, page)) return [name];
    throw new PageFolderRefused(
      `'${path}/${page.name}' in ${provider.name} is not the page this device has. ` +
        'Nothing was replaced. Delete it there to send it again.'
    );
  });
}

/**
 * The ids of Google Drive's folders by path: the series, the volume and its subfolders.
 * Kept from round to round: its search may not find a new folder yet, and a second of that
 * name would be made. Not after an upload that failed: a folder may be in the trash.
 */
type DriveFolders = Map<string, Promise<string>>;

/** One folder, found or made in the one above it, whose id is known by then. */
function driveFolder(provider: SyncProvider, path: string, known: DriveFolders): Promise<string> {
  const held = known.get(path);
  if (held) return held;
  const above = folderOf(path);
  const found = (async () => {
    const target = above
      ? await provider.prepareUploadTarget?.(
          basename(path),
          await driveFolder(provider, above, known)
        )
      : await prepareSeriesUploadTarget(provider, path);
    return (target as { seriesFolderId: string }).seriesFolderId;
  })();
  known.set(path, found);
  return found;
}

/** Sends one page into the folder. */
async function pageSender(
  provider: SyncProvider,
  path: string,
  folders: DriveFolders
): Promise<(name: string, page: Blob) => Promise<unknown>> {
  if (provider.type !== 'google-drive') {
    return (name, page) => provider.uploadFile(`${path}/${name}`, page);
  }
  // `uploadFile` would look up every folder on the way for every page.
  const { googleDriveCore } = await import('./sync/core/providers/google-drive-core');
  return async (name, page) => {
    const folder = [path, folderOf(name)].filter(Boolean).join('/');
    const [token, seriesFolderId] = await Promise.all([
      provider.getWorkerUploadCredentials?.(),
      driveFolder(provider, folder, folders)
    ]);
    return googleDriveCore.uploadFile({
      seriesTitle: folder,
      filename: basename(name),
      blob: page,
      mimeType: page.type,
      credentials: { ...token, seriesFolderId },
      refreshAuth: async (staleAuthorization) => {
        const answer = await answerAuthRefresh({
          type: 'auth-refresh',
          requestId: 0,
          provider: provider.type,
          staleAuthorization
        });
        if (answer.transient) throw new TransientAuthRefreshError();
        return answer.credentials;
      }
    });
  };
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Send a volume's cover and `.mokuro` beside a page folder, each only when none
 * of its kind is listed: a `.webp` hides a `.jpg`, and this device's text may be
 * older than the one there. No OCR layers: an archive's are layer sync's, and a
 * page folder has none. `stopIfUnwanted` throws once the account is another one
 * or the user stopped it. `hasText`: this device had a `.mokuro` to offer.
 */
export async function uploadMissingSidecars(
  provider: SyncProvider,
  volume: { volumeUuid: string; series: string; stem: string },
  listing: { files: CloudFileMetadata[]; pageFolders: PageFolder[] },
  stopIfUnwanted: () => void
): Promise<{ hasText: boolean }> {
  const { volumeUuid, series, stem } = volume;
  const there = {
    files: listing.files.filter((file) => !isCutOff(provider.type, file)),
    pageFolders: listing.pageFolders
  };
  await migrateLegacyBrowserOcr();
  const { thumbnail, mokuro } = await generateVolumeSidecarsFromDb(volumeUuid, undefined, {
    cloud: true
  });
  const send = async (path: string, blob: Blob) => {
    if (wouldReplace(path, there)) return null;
    stopIfUnwanted();
    const sent = await provider.uploadFile(path, blob);
    // The cache may be the next account's by now.
    stopIfUnwanted();
    const cache = cacheManager.getCache(provider.type);
    cache?.add?.(path, uploadCacheEntry(provider.type, path, blob.size, sent));
    return sent;
  };

  if (thumbnail && hasCoverSidecarExtension(thumbnail.filename)) {
    const extension = thumbnail.filename.slice(thumbnail.filename.lastIndexOf('.'));
    await send(`${series}/${stem}${extension}`, thumbnail.blob);
  }
  if (mokuro) {
    const sent = await send(`${series}/${stem}.mokuro`, mokuro.blob);
    if (sent) {
      await recordUploadedPrimarySidecarBlob(volumeUuid, provider.type, mokuro.blob, sent);
    }
  }
  return { hasText: !!mokuro };
}

/**
 * Is a sidecar of this kind there, for a page folder that uses it? The guard
 * wants the volume's archive listed before it lets a first sidecar through.
 * Here the volume itself is on its way, so the guard is told that it is there.
 */
function wouldReplace(
  path: string,
  { files, pageFolders }: { files: CloudFileMetadata[]; pageFolders: PageFolder[] }
): boolean {
  const user = pageFolderUsing(path, files, pageFolders);
  if (!user) return false;
  const withVolume = [...files, { path: `${user.path}.cbz` }];
  return pageFolderHarmedByUpload(path, withVolume, pageFolders) !== null;
}
