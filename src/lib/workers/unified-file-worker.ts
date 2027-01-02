// Unified worker for all file operations: downloads, uploads, exports, compression, decompression
// Combines functionality from universal-download-worker and upload-worker
// Handles all cloud providers: Google Drive, WebDAV, MEGA

import { ZipReader, type FileEntry } from '@zip.js/zip.js';
import {
  compressVolume,
  compressVolumeFromDb,
  generateVolumeSidecarsFromDb,
  type MokuroMetadata
} from '#lib/util/compress-volume.js';
import {
  InflateGate,
  inflateEntries,
  inflateToBuffer,
  type InflateRequest
} from '#lib/import/archive-inflate.js';
import {
  ArchiveBlobReader,
  ArchiveUnreadableError,
  ArchiveBudget,
  ArchiveRefusedError,
  entryByteLimit,
  inMemoryLimit,
  listWithinLimits
} from '#lib/import/archive-limits.js';
import {
  createScratchWriter,
  type ScratchFileWriter,
  type ScratchWriter
} from '#lib/import/archive-scratch.js';
import { hasCoverSidecarExtension } from '#lib/metadata/cloud-sidecar-stamps.js';
import { getWorkerCloudProvider } from './cloud-providers';
import type {
  WorkerCloudProviderAdapter,
  WorkerProviderCredentials,
  WorkerProviderType
} from './cloud-providers/types';
import {
  createWorkerAuthRefresher,
  isAuthRefreshResult,
  refreshInto,
  type WorkerAuthRefresher
} from '#lib/util/worker-auth-refresh.js';
import { sha256Hex } from '#lib/catalog/mokuro-hash.js';
import { uploadVolumeFiles } from '#lib/util/volume-upload-order.js';
import { mayBeImageType } from '#lib/util/image-content-type.js';
import { assertNoRedirectEscape } from '#lib/util/link-safety.js';
import { workerFailureKind, type WorkerFailureKind } from '#lib/util/sync/core/storage-full.js';
import { forwardWorkerCspViolations } from '#lib/security/csp-violations.js';

// A violation here fires on this worker, where the page's buffer cannot see it.
forwardWorkerCspViolations();

// Define the worker context
const ctx: Worker = self as any;

// ===========================
// TYPE DEFINITIONS
// ===========================

interface VolumeMetadata {
  volumeUuid: string;
  cloudFileId: string;
  seriesTitle: string;
  volumeTitle: string;
  cloudModifiedTime?: string;
  cloudSize?: number;
}

type ProviderCredentials = WorkerProviderCredentials;

// Download messages
interface DownloadAndDecompressMessage {
  mode: 'download-and-decompress';
  provider: WorkerProviderType;
  fileId: string;
  fileName: string;
  credentials: ProviderCredentials;
  metadata?: VolumeMetadata;
  /**
   * Scratch space (`archive-scratch.ts`) to leave the ARCHIVE in, undecompressed,
   * instead of returning its entries: the main thread holds the directory,
   * opens `file` from it and imports it as it would a picked archive. Left out
   * where the browser cannot be given a file-backed archive.
   */
  scratch?: { directory: string; file: string };
  /** The archive's listed size, for the scratch space's room check. */
  expectedSize?: number;
}

interface DecompressOnlyMessage {
  mode: 'decompress-only';
  fileId: string;
  fileName: string;
  blob: Blob; // File/Blob for streaming - avoids loading entire file into ArrayBuffer
  metadata?: VolumeMetadata;
  /** Optional filter - only extract files matching these extensions or paths */
  filter?: {
    /** Extract only files with these extensions (e.g., ['mokuro']) */
    extensions?: string[];
    /** Extract only files matching these path prefixes */
    pathPrefixes?: string[];
  };
  /** If true, return file list without extracting content (for planning extraction) */
  listOnly?: boolean;
  /** If true, list ALL files but only extract content for files matching filter */
  listAllExtractFiltered?: boolean;
}

interface DownloadHttpBundleMessage {
  mode: 'download-http-bundle';
  fileId: string;
  fileName: string;
  archiveUrl: string;
  mokuroUrls: string[];
  coverUrls: string[];
  /**
   * Scratch space (`archive-scratch.ts`) to write the ARCHIVE to instead of
   * returning its bytes: the main thread holds the directory and opens `file`
   * from it. Left out where the browser cannot be given a file-backed archive.
   */
  scratch?: { directory: string; file: string };
}

// Upload messages
interface CompressAndUploadMessage {
  mode: 'compress-and-upload';
  provider: WorkerProviderType;
  volumeTitle: string;
  seriesTitle: string;
  metadata: MokuroMetadata;
  filesData: { filename: string; data: ArrayBuffer }[];
  credentials: ProviderCredentials;
}

interface CompressAndReturnMessage {
  mode: 'compress-and-return';
  volumeTitle: string;
  metadata: MokuroMetadata;
  filesData: { filename: string; data: ArrayBuffer }[];
  downloadFilename?: string;
}

/** Compress from IndexedDB and optionally upload to cloud provider */
interface CompressFromDbMessage {
  mode: 'compress-from-db';
  provider: WorkerProviderType | null; // null = local export (return data)
  volumeUuid: string;
  volumeTitle: string;
  seriesTitle: string;
  credentials?: ProviderCredentials;
  downloadFilename?: string; // For local export
  embedThumbnailSidecar?: boolean;
  embedMokuroInArchive?: boolean;
  /** Write the series' `series.json` into the archive (self-contained exports). */
  embedSeriesFile?: boolean;
  /**
   * Write the volume's OCR layer files into the archive. Set by the queue for
   * an export that embeds its sidecars (nothing is downloaded beside that
   * archive, so a layer left out of it is lost); never for a cloud upload.
   */
  embedLayerFiles?: boolean;
  includeSidecars?: boolean;
  /**
   * The target provider compiles its own metadata (mokuro-bunko): the
   * editor's `original` snapshot is never uploaded there (`layerStaysLocal`).
   */
  serverCompilesMetadata?: boolean;
  /** The target's `ProviderStatus.editLayerSync`: `local` keeps the `edit` layer off it. */
  editLayerSync?: 'push' | 'local';
  /** `personalLayerAccount` of the target: another account's `edit` layer is not uploaded. */
  accountScope?: string;
}

/**
 * Upload a volume's MISSING sidecars (`.mokuro` and/or cover) for the sidecar
 * backfill's DEFERRED feed. The worker serializes from IndexedDB itself
 * (`generateVolumeSidecarsFromDb` → `buildMokuroMetadata`, the same single
 * serializer every other `.mokuro` writer uses — byte-identity with the
 * main-thread feeds is a pinned contract) and uploads via the worker cloud
 * provider core, which performs a TARGETED upload only: no listing fetch,
 * matching the main thread's blind-upload rule for this caller.
 */
interface UploadSidecarsMessage {
  mode: 'upload-sidecars';
  provider: WorkerProviderType;
  volumeUuid: string;
  /** The CLOUD's spelling of the series folder (`resolveCloudFolderTitle`). */
  seriesTitle: string;
  /**
   * The listed archive's exact stem (basename, `.cbz` stripped): the sidecars
   * take `${sidecarStem}.mokuro` / `${sidecarStem}.<ext>`, never the local
   * volume title's spelling — the pairing on every reader is by listed path.
   */
  sidecarStem: string;
  /** Which halves the caller's cache-derived eligibility check found missing. */
  wantMokuro: boolean;
  wantCover: boolean;
  credentials: ProviderCredentials;
}

/** Inflate archive entries to a scratch file, or to memory (`archive-inflate.ts`). */
interface InflateEntriesMessage extends InflateRequest {
  mode: 'inflate-entries';
}

/** The main thread took `bytes` of entries inflated to memory. */
interface InflateAckMessage {
  mode: 'inflate-ack';
  fileId: string;
  bytes: number;
}

type WorkerMessage =
  | InflateEntriesMessage
  | InflateAckMessage
  | DownloadAndDecompressMessage
  | DecompressOnlyMessage
  | DownloadHttpBundleMessage
  | CompressAndUploadMessage
  | CompressAndReturnMessage
  | CompressFromDbMessage
  | UploadSidecarsMessage;

// Progress messages
interface DownloadProgressMessage {
  type: 'progress';
  fileId: string;
  loaded: number;
  total: number;
}

interface UploadProgressMessage {
  type: 'progress';
  phase: 'compressing' | 'sidecars' | 'uploading' | 'retrying';
  progress: number; // 0-100
  /** `retrying`: the archive PUT failed transiently and is about to be tried again. */
  retry?: { attempt: number; attempts: number; delayMs: number; reason: string };
}

// Complete messages
interface DownloadCompleteMessage {
  type: 'complete';
  fileId: string;
  fileName: string;
  data: ArrayBuffer;
  entries: DecompressedEntry[];
  /** Bytes of the archive that was actually fetched/read, before decompression. */
  archiveSize?: number;
  /** The archive is in the scratch file the request named; `entries` is empty. */
  archiveOnDisk?: true;
  metadata?: VolumeMetadata;
  bundle?: {
    /** `onDisk`: the bytes are in the scratch file the request named, and `data` is empty. */
    archive: { url: string; data: ArrayBuffer; contentType?: string; onDisk?: true };
    mokuro?: { url: string; data: ArrayBuffer; contentType?: string };
    cover?: { url: string; data: ArrayBuffer; contentType?: string };
  };
}

interface UploadCompleteMessage {
  type: 'complete';
  fileId?: string; // For cloud uploads
  modifiedTime?: string; // Server-reported mtime from the upload response, when available
  size?: number; // Archive size in bytes (for optimistic cache entry)
  data?: Uint8Array; // For local exports (Transferable Object)
  filename?: string; // For local exports
  sidecars?: {
    mokuro?: { filename: string; blob: Blob };
    thumbnail?: { filename: string; blob: Blob };
    layers?: Array<{ layerId: string; filename: string; blob: Blob; updatedAt: string }>;
  };
  /**
   * Cloud uploads: what was serialized and uploaded per layer — the row's
   * `updated_at` at the read, and the byte count sent. Rides back like
   * `size`/`modifiedTime` so the main thread stamps the rows against the
   * uploaded snapshot rather than rows that may have been edited meanwhile.
   * (A local/main-thread upload carries the same facts on `sidecars.layers`.)
   */
  layerSnapshots?: Array<{ layerId: string; updatedAt: string; size: number }>;
  /**
   * Cloud uploads: the PRIMARY `.mokuro` sidecar as uploaded — the SHA-256 of
   * exactly the bytes sent, their count, and the server's mtime when the
   * response carried one. The main thread records it on the volume
   * (`recordUploadedPrimarySidecar`): the hash this device can now vouch for.
   */
  mokuroSidecar?: { sha256: string; size: number; modifiedTime?: string };
  /** The server queued the uploaded archive for OCR (see `UploadFileResult.serverOcr`). */
  serverOcr?: { manifestUrl: string; recheckAfter: number | null };
  /** The PUT response said the server stages and verifies PUTs (`X-Mokuro-Put`). */
  serverPutVerified?: boolean;
}

/** One sidecar the `upload-sidecars` mode successfully uploaded. */
interface SidecarUploadResult {
  kind: 'mokuro' | 'cover';
  /** Extension the file took (`mokuro`, `webp`, `jpg`): full path = `${archiveStem}.${extension}`. */
  extension: string;
  fileId: string;
  /** Server-reported mtime from the upload response, when available. */
  modifiedTime?: string;
  size: number;
  /** `kind: 'mokuro'` only: SHA-256 of exactly the bytes uploaded. */
  sha256?: string;
}

/**
 * Completion for `upload-sidecars`. Sent as `complete` even on failure so the
 * caller still receives — and cache-adds — whatever DID upload before the
 * error (uploads are sequential: mokuro first, then cover, same order as the
 * main-thread feeds); `error` carries the failure when one occurred.
 */
interface SidecarsUploadCompleteMessage {
  type: 'complete';
  sidecarResults: SidecarUploadResult[];
  error?: string;
}

interface ErrorMessage {
  type: 'error';
  fileId?: string;
  error: string;
  /** The server's one-sentence verdict, when the failure carried one (a WebDAV upload). */
  detail?: string;
  /**
   * `'quota'` when the account is full: only the message crosses to the main
   * thread, and the backup queue must not show a raw `403 [reason]` for a
   * failure the user has to act on (`storage-full.ts`).
   */
  kind?: WorkerFailureKind;
  /** The archive file itself could not be read (`ArchiveUnreadableError`). */
  unreadable?: true;
}

interface DecompressedEntry {
  filename: string;
  data: ArrayBuffer;
}

/** Filter options for selective extraction */
interface ExtractFilter {
  extensions?: string[];
  pathPrefixes?: string[];
}

/**
 * System files and directories that should never be extracted.
 * These are commonly found in archives created on various operating systems.
 */
const EXCLUDED_SYSTEM_PATTERNS = new Set([
  // macOS
  '__MACOSX',
  '.DS_Store',
  '.Trashes',
  '.Spotlight-V100',
  '.fseventsd',
  '.TemporaryItems',
  '.Trash',
  // Windows
  'System Volume Information',
  '$RECYCLE.BIN',
  'Thumbs.db',
  'desktop.ini',
  'Desktop.ini',
  'RECYCLER',
  'RECYCLED',
  // Linux
  '.Trash-1000',
  '.thumbnails',
  '.directory',
  // Cloud storage
  '.dropbox',
  '.dropbox.cache',
  // Version control
  '.git',
  '.svn'
]);

const EXCLUDED_EXTENSIONS = new Set(['bak', 'tmp', 'temp']);

/**
 * Check if a path contains any system files/directories that should be excluded.
 */
function isSystemFile(path: string): boolean {
  const normalizedPath = path.replace(/\\/g, '/');
  const segments = normalizedPath.split('/');

  for (const segment of segments) {
    if (!segment) continue;
    if (segment.startsWith('._')) return true;
    if (segment.endsWith('~')) return true;
    if (EXCLUDED_SYSTEM_PATTERNS.has(segment)) return true;
  }

  const filename = segments[segments.length - 1] || '';
  const lastDot = filename.lastIndexOf('.');
  if (lastDot >= 0) {
    const ext = filename.slice(lastDot + 1).toLowerCase();
    if (EXCLUDED_EXTENSIONS.has(ext)) return true;
  }

  return false;
}

/**
 * Check if a filename matches the filter criteria
 */
function matchesFilter(filename: string, filter?: ExtractFilter): boolean {
  if (!filter) return true;

  if (filter.extensions && filter.extensions.length > 0) {
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    if (filter.extensions.includes(ext)) return true;
  }

  if (filter.pathPrefixes && filter.pathPrefixes.length > 0) {
    for (const prefix of filter.pathPrefixes) {
      if (filename.startsWith(prefix + '/') || filename === prefix) return true;
    }
  }

  if (filter.extensions?.length && filter.pathPrefixes?.length) {
    return false;
  }
  if (filter.extensions?.length) return false;
  if (filter.pathPrefixes?.length) return false;

  return true;
}

/**
 * Entries unpacked at once. Each may hold what its inflater made of one piece of
 * input before it is looked at (`bounded-inflate.ts`): 64 MiB of a lying entry.
 */
const EXTRACT_CONCURRENCY = 4;

const isArchivePath = (path: string) => /\.(zip|cbz|cbr|rar|7z)$/i.test(path);

/**
 * A download unpacked in memory, under the limits every import has
 * (`import/archive-limits.ts`) and the tighter one of `inMemoryLimit`: one that
 * grows too much is refused, by `name`, before any of it is unpacked; a damaged
 * or lying entry is left out. An archive that cannot be read to its end (a
 * Local Folder file that changed meanwhile) fails as a whole.
 */
async function decompressCbz(
  name: string,
  data: Blob | ArrayBuffer,
  filter?: ExtractFilter,
  listOnly?: boolean,
  listAllExtractFiltered?: boolean
): Promise<DecompressedEntry[]> {
  const blob = data instanceof Blob ? data : new Blob([data]);
  const zipReader = new ZipReader(new ArchiveBlobReader(blob));
  const entries = await listWithinLimits(
    zipReader,
    { name, size: blob.size },
    { budget: new ArchiveBudget(blob.size), depth: 0, key: '' },
    isArchivePath
  );

  const toExtract: { entry: FileEntry; filename: string }[] = [];
  const toList: string[] = [];

  for (const entry of entries.values()) {
    if (isSystemFile(entry.filename)) continue;

    const matchesFilterCriteria = matchesFilter(entry.filename, filter);
    if (!listAllExtractFiltered && !matchesFilterCriteria) {
      continue;
    }

    if (listOnly) {
      toList.push(entry.filename);
    } else if (listAllExtractFiltered) {
      if (matchesFilterCriteria) {
        toExtract.push({ entry, filename: entry.filename });
      } else {
        toList.push(entry.filename);
      }
    } else {
      toExtract.push({ entry, filename: entry.filename });
    }
  }

  const total = toExtract.reduce((sum, { entry }) => sum + entryByteLimit(entry, blob.size), 0);
  if (total > inMemoryLimit(blob.size)) {
    throw new ArchiveRefusedError(
      `Unpacks to far too much: "${name}" would not fit in this browser's memory.`
    );
  }

  const decompressedEntries: DecompressedEntry[] = [];

  for (const filename of toList) {
    decompressedEntries.push({ filename, data: new ArrayBuffer(0) });
  }

  if (toExtract.length > 0) {
    for (let i = 0; i < toExtract.length; i += EXTRACT_CONCURRENCY) {
      const batch = toExtract.slice(i, i + EXTRACT_CONCURRENCY);

      const results = await Promise.all(
        batch.map(async ({ entry, filename }) => {
          try {
            return { filename, data: await inflateToBuffer(blob, entry) };
          } catch (err) {
            if (err instanceof ArchiveUnreadableError) throw err;
            console.error(`Worker: Error extracting ${filename}:`, err);
            return null;
          }
        })
      );

      for (const result of results) {
        if (result) {
          decompressedEntries.push(result);
        }
      }
    }
  }

  await zipReader.close();
  return decompressedEntries;
}

async function downloadFromUrl(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
  scratch?: { directory: string; file: string }
): Promise<{ data: ArrayBuffer; contentType?: string; onDisk?: true }> {
  const response = await fetch(url, { cache: 'no-store' });
  // Every URL here came from a deep link (or its manifest), which the user
  // confirmed by host: a redirect may not take it somewhere that was not shown.
  assertNoRedirectEscape(url, response);
  if (!response.ok) {
    throw new Error(`HTTP download failed: ${response.status}`);
  }

  const total = parseInt(response.headers.get('content-length') || '0', 10);
  const contentType = response.headers.get('content-type') || undefined;
  const reader = response.body?.getReader();
  if (!reader) {
    const data = await response.arrayBuffer();
    onProgress?.(data.byteLength, total || data.byteLength);
    return { data, contentType };
  }

  // To disk as it arrives, when there is scratch space for it: a download held
  // in memory is the whole archive in memory, twice while it is put together.
  let writer: ScratchWriter | null = null;
  let out: ScratchFileWriter | null = null;
  if (scratch) {
    try {
      writer = await createScratchWriter(scratch.directory, total);
      out = await writer.create(scratch.file);
    } catch (error) {
      console.warn('Worker: no scratch space for the download, keeping it in memory:', error);
      await writer?.discard();
      writer = null;
      out = null;
    }
  }

  const chunks: Uint8Array[] = [];
  let loaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (out) out.write(value, loaded);
        else chunks.push(value);
        loaded += value.byteLength;
        onProgress?.(loaded, total || loaded);
      }
    }
  } catch (error) {
    await writer?.discard();
    throw error;
  }
  if (out) {
    out.close();
    return { data: new ArrayBuffer(0), contentType, onDisk: true };
  }

  const full = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    full.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { data: full.buffer, contentType };
}

async function tryDownloadOptionalUrl(
  urls: string[],
  acceptType: (contentType: string | undefined) => boolean = () => true
): Promise<{ url: string; data: ArrayBuffer; contentType?: string } | undefined> {
  for (const url of urls) {
    try {
      const result = await downloadFromUrl(url);
      // A server's HTML page for a missing path is a 200 too: try the next URL.
      if (!acceptType(result.contentType)) continue;
      return { url, data: result.data, contentType: result.contentType };
    } catch {
      // best effort
    }
  }
  return undefined;
}

// ===========================
// CREDENTIAL REFRESH
// ===========================

const authRefreshers = new Map<string, WorkerAuthRefresher>();

/**
 * The provider's cloud core, with a refused bearer token replaced through the
 * main thread (never re-issued here: see `worker-auth-refresh.ts`). The fresh
 * credentials are written back into the message's credentials object, so the
 * next upload of the same message (sidecars, then the archive) starts with them.
 */
function cloudProviderFor(provider: WorkerProviderType): WorkerCloudProviderAdapter {
  const core = getWorkerCloudProvider(provider);
  let refresher = authRefreshers.get(provider);
  if (!refresher) {
    refresher = createWorkerAuthRefresher(
      provider,
      (message) => ctx.postMessage(message),
      (handler) => ctx.addEventListener('message', (event) => handler(event.data))
    );
    authRefreshers.set(provider, refresher);
  }
  const held = refresher;
  return {
    downloadFile: (args) =>
      core.downloadFile({ ...args, refreshAuth: refreshInto(held, args.credentials) }),
    uploadFile: (args) =>
      core.uploadFile({ ...args, refreshAuth: refreshInto(held, args.credentials) })
  };
}

// ===========================
// MAIN MESSAGE HANDLER
// ===========================

/** Memory-mode inflations in flight, by `fileId`: where their acknowledgements go. */
const inflateGates = new Map<string, InflateGate>();

ctx.addEventListener('message', async (event) => {
  const message = event.data as WorkerMessage;

  // Flow control for an inflation in flight, not a task of its own.
  if (message && message.mode === 'inflate-ack') {
    inflateGates.get(message.fileId)?.acknowledged(message.bytes);
    return;
  }

  // A credential-refresh answer from the main thread: its own listener has it.
  if (isAuthRefreshResult(message)) return;

  // Guard against null/undefined messages (can happen during worker cleanup)
  if (!message || !message.mode) {
    console.warn('Worker: Received invalid message (null or missing mode)');
    return;
  }

  console.log('Worker: Received message', message.mode);

  try {
    if (message.mode === 'inflate-entries') {
      const gate = new InflateGate();
      inflateGates.set(message.fileId, gate);
      try {
        await inflateEntries(
          message,
          (out, transfer) => (transfer ? ctx.postMessage(out, transfer) : ctx.postMessage(out)),
          gate
        );
      } finally {
        inflateGates.delete(message.fileId);
      }
    } else if (message.mode === 'download-and-decompress') {
      // ========== DOWNLOAD AND DECOMPRESS MODE ==========
      const { provider, fileId, fileName, credentials, metadata } = message;
      console.log(`Worker: Starting download for ${fileName} (${fileId})`);

      const cloudProvider = cloudProviderFor(provider);
      const onProgress = (loaded: number, total: number) => {
        const progressMessage: DownloadProgressMessage = {
          type: 'progress',
          fileId,
          loaded,
          total
        };
        ctx.postMessage(progressMessage);
      };

      // To disk when the main thread offered scratch space: the archive then
      // never has to be decompressed into memory here, entry upon entry.
      let scratchWriter: ScratchWriter | null = null;
      let scratchFile: ScratchFileWriter | null = null;
      if (message.scratch) {
        try {
          scratchWriter = await createScratchWriter(
            message.scratch.directory,
            message.expectedSize ?? 0
          );
          scratchFile = await scratchWriter.create(message.scratch.file);
        } catch (error) {
          console.warn('Worker: no scratch space for the download, keeping it in memory:', error);
          await scratchWriter?.discard();
          scratchWriter = null;
          scratchFile = null;
        }
      }
      if (scratchFile) {
        const out = scratchFile;
        let size = 0;
        try {
          const whole = await cloudProvider.downloadFile({
            fileId,
            credentials,
            onProgress,
            sink: {
              write(chunk, at) {
                out.write(chunk, at);
                size = Math.max(size, at + chunk.byteLength);
              }
            }
          });
          // A core that received the file in one piece returns it: one write.
          if (whole.byteLength > 0) {
            out.write(new Uint8Array(whole), 0);
            size = whole.byteLength;
          }
          out.close();
        } catch (error) {
          await scratchWriter?.discard();
          throw error;
        }
        const onDisk: DownloadCompleteMessage = {
          type: 'complete',
          fileId,
          fileName,
          data: new ArrayBuffer(0),
          entries: [],
          archiveSize: size,
          archiveOnDisk: true,
          metadata
        };
        ctx.postMessage(onDisk);
        console.log(`Worker: Download of ${fileName} is in scratch space`);
        return;
      }

      const arrayBuffer = await cloudProvider.downloadFile({ fileId, credentials, onProgress });

      console.log(`Worker: Download complete for ${fileName}`);

      // Measured before decompression hands the buffer away: this is the size
      // of the archive itself, the one fact the main thread cannot re-derive
      // from the extracted entries.
      const archiveSize = arrayBuffer.byteLength;

      // Decompress the ArrayBuffer
      const entries = await decompressCbz(fileName, arrayBuffer);

      // Send completion message
      const completeMessage: DownloadCompleteMessage = {
        type: 'complete',
        fileId,
        fileName,
        data: new ArrayBuffer(0),
        entries,
        archiveSize,
        metadata
      };

      // Transfer ownership of ArrayBuffers to main thread
      const transferables = entries.map((entry) => entry.data);
      ctx.postMessage(completeMessage, transferables);

      console.log(`Worker: Sent complete message for ${fileName}`);
    } else if (message.mode === 'decompress-only') {
      // ========== DECOMPRESS ONLY MODE ==========
      const { fileId, fileName, blob, metadata, filter, listOnly, listAllExtractFiltered } =
        message;

      // Decompress with optional filter (for selective extraction)
      // If listOnly, returns file list without extracting content
      // If listAllExtractFiltered, lists all files but only extracts content for filtered ones
      const entries = await decompressCbz(fileName, blob, filter, listOnly, listAllExtractFiltered);

      // Send completion message
      const completeMessage: DownloadCompleteMessage = {
        type: 'complete',
        fileId,
        fileName,
        data: new ArrayBuffer(0),
        entries,
        // The blob the main thread handed over IS the archive.
        archiveSize: blob?.size,
        metadata
      };

      // Transfer ownership of ArrayBuffers to main thread
      const transferables = entries.map((entry) => entry.data);
      ctx.postMessage(completeMessage, transferables);

      console.log(`Worker: Sent complete message for ${fileName}`);
    } else if (message.mode === 'download-http-bundle') {
      const { fileId, fileName, archiveUrl, mokuroUrls, coverUrls } = message;

      const archive = await downloadFromUrl(
        archiveUrl,
        (loaded, total) => {
          const progressMessage: DownloadProgressMessage = {
            type: 'progress',
            fileId,
            loaded,
            total
          };
          ctx.postMessage(progressMessage);
        },
        message.scratch
      );

      const mokuro = await tryDownloadOptionalUrl(mokuroUrls);
      const cover = await tryDownloadOptionalUrl(coverUrls, mayBeImageType);

      const completeMessage: DownloadCompleteMessage = {
        type: 'complete',
        fileId,
        fileName,
        data: new ArrayBuffer(0),
        entries: [],
        bundle: {
          archive: {
            url: archiveUrl,
            data: archive.data,
            contentType: archive.contentType,
            ...(archive.onDisk ? { onDisk: true as const } : {})
          },
          ...(mokuro ? { mokuro } : {}),
          ...(cover ? { cover } : {})
        }
      };

      const transferables: Transferable[] = [archive.data];
      if (mokuro?.data) transferables.push(mokuro.data);
      if (cover?.data) transferables.push(cover.data);
      ctx.postMessage(completeMessage, transferables);

      console.log(`Worker: Sent HTTP bundle complete message for ${fileName}`);
    } else if (message.mode === 'compress-and-upload') {
      // ========== COMPRESS AND UPLOAD MODE ==========
      const { provider, volumeTitle, seriesTitle, metadata, filesData, credentials } = message;

      // Phase 1: Compression (0-100%)
      // Convert ArrayBuffers to Uint8Arrays for the shared compression function
      const filesDataUint8: { filename: string; data: Uint8Array }[] = filesData.map(
        ({ filename, data }) => ({
          filename,
          data: new Uint8Array(data)
        })
      );

      console.log(`Worker: Compressing ${volumeTitle}...`);
      let compressionProgress = 0;

      // compressVolume returns a Blob (uses BlobWriter to avoid memory allocation issues)
      const cbzBlob = await compressVolume(
        volumeTitle,
        metadata,
        filesDataUint8,
        (completed, total) => {
          compressionProgress = (completed / total) * 100; // 0-100% compression
          const progressMessage: UploadProgressMessage = {
            type: 'progress',
            phase: 'compressing',
            progress: compressionProgress
          };
          ctx.postMessage(progressMessage);
        }
      );

      console.log(`Worker: Compressed ${volumeTitle} (${cbzBlob.size} bytes)`);

      // Phase 2: Upload (0-100%)
      if (!credentials) {
        throw new Error(`Missing ${provider} worker credentials`);
      }
      const cloudProvider = cloudProviderFor(provider);
      const filename = `${volumeTitle}.cbz`;
      const uploaded = await cloudProvider.uploadFile({
        seriesTitle,
        filename,
        blob: cbzBlob,
        credentials,
        mimeType: 'application/x-cbz',
        onProgress: (loaded, total) => {
          const uploadProgress = total > 0 ? (loaded / total) * 100 : 0;
          const progressMessage: UploadProgressMessage = {
            type: 'progress',
            phase: 'uploading',
            progress: uploadProgress
          };
          ctx.postMessage(progressMessage);
        }
      });

      // Send completion message
      const completeMessage: UploadCompleteMessage = {
        type: 'complete',
        fileId: uploaded.fileId,
        modifiedTime: uploaded.modifiedTime
      };
      ctx.postMessage(completeMessage);

      console.log(`Worker: Backup complete for ${volumeTitle}`);
    } else if (message.mode === 'compress-and-return') {
      // ========== COMPRESS AND RETURN MODE (LOCAL EXPORT) ==========
      const { volumeTitle, metadata, filesData, downloadFilename } = message;

      // Phase 1: Compression (0-100%)
      // Convert ArrayBuffers to Uint8Arrays for the shared compression function
      const filesDataUint8: { filename: string; data: Uint8Array }[] = filesData.map(
        ({ filename, data }) => ({
          filename,
          data: new Uint8Array(data)
        })
      );

      console.log(`Worker: Compressing ${volumeTitle}...`);
      let compressionProgress = 0;

      // compressVolume returns a Blob (uses BlobWriter to avoid memory allocation issues)
      const cbzBlob = await compressVolume(
        volumeTitle,
        metadata,
        filesDataUint8,
        (completed, total) => {
          compressionProgress = (completed / total) * 100; // 0-100% compression
          const progressMessage: UploadProgressMessage = {
            type: 'progress',
            phase: 'compressing',
            progress: compressionProgress
          };
          ctx.postMessage(progressMessage);
        }
      );

      console.log(`Worker: Compressed ${volumeTitle} (${cbzBlob.size} bytes)`);
      console.log(`Worker: Returning compressed data for download`);

      // Convert Blob to ArrayBuffer for transfer back to main thread
      const cbzArrayBuffer = await cbzBlob.arrayBuffer();
      const cbzData = new Uint8Array(cbzArrayBuffer);

      // Send completion message with Transferable Object (zero-copy)
      const completeMessage: UploadCompleteMessage = {
        type: 'complete',
        data: cbzData,
        filename: downloadFilename || `${volumeTitle}.cbz`
      };
      ctx.postMessage(completeMessage, [cbzData.buffer]); // Transfer ownership
      console.log(`Worker: Export complete for ${volumeTitle}`);
    } else if (message.mode === 'compress-from-db') {
      // ========== COMPRESS FROM DB MODE ==========
      // Uses shared compressVolumeFromDb utility which:
      // 1. Reads files one at a time from IndexedDB
      // 2. Streams directly to zip
      // 3. Releases references immediately to prevent memory issues
      const { provider, volumeUuid, volumeTitle, seriesTitle, credentials, downloadFilename } =
        message;

      console.log(`Worker: Compressing volume ${volumeTitle} from IndexedDB...`);

      // Compress using shared utility (handles streaming from IndexedDB)
      const cbzBlob = await compressVolumeFromDb(
        volumeUuid,
        (completed, total) => {
          const progressMessage: UploadProgressMessage = {
            type: 'progress',
            phase: 'compressing',
            progress: (completed / total) * 100
          };
          ctx.postMessage(progressMessage);
        },
        {
          embedThumbnailSidecar: message.embedThumbnailSidecar === true,
          embedMokuroInArchive: message.embedMokuroInArchive !== false,
          embedSeriesFile: message.embedSeriesFile === true,
          // The queue sets this for exports alone. Guarded here as well so a
          // worker-driven cloud upload can never embed layers whatever it is
          // sent: in the cloud they are separate files, never archive entries.
          embedLayerFiles:
            provider === null &&
            message.includeSidecars === true &&
            message.embedLayerFiles === true
        }
      );

      console.log(`Worker: Compressed ${volumeTitle} (${cbzBlob.size} bytes)`);

      // Handle based on provider
      if (provider === null) {
        // Local export - return blob
        console.log(`Worker: Returning compressed data for download`);
        const cbzArrayBuffer = await cbzBlob.arrayBuffer();
        const cbzData = new Uint8Array(cbzArrayBuffer);
        let sidecars:
          | {
              mokuro?: { filename: string; blob: Blob };
              thumbnail?: { filename: string; blob: Blob };
              layers?: Array<{ layerId: string; filename: string; blob: Blob; updatedAt: string }>;
            }
          | undefined;
        // Generated regardless of the embed flag: this branch also serves the
        // main-thread cloud upload (Local Folder), which wants the sidecars
        // beside the archive like every other provider. Whether an EXPORT
        // downloads them separately is the queue's decision, at the download.
        if (message.includeSidecars === true) {
          const generated = await generateVolumeSidecarsFromDb(volumeUuid);
          if (generated.mokuro || generated.thumbnail || generated.layers?.length) {
            // Sidecars take the archive's base name, so an export named with
            // the series title ("Series - Vol 1.cbz") gets "Series - Vol 1.mokuro"
            // next to it and a re-import pairs them. A cloud upload's
            // downloadFilename is always "<volume title>.cbz", so its sidecar
            // names are unchanged.
            const baseName = downloadFilename
              ? downloadFilename.replace(/\.[^.]+$/, '')
              : volumeTitle;
            sidecars = {};
            if (generated.mokuro) {
              sidecars.mokuro = {
                ...generated.mokuro,
                filename: `${baseName}.mokuro`
              };
            }
            if (generated.thumbnail) {
              const ext = generated.thumbnail.filename.split('.').pop() || 'webp';
              sidecars.thumbnail = {
                ...generated.thumbnail,
                filename: `${baseName}.${ext}`
              };
            }
            if (generated.layers?.length) {
              sidecars.layers = generated.layers.map((layer) => ({
                ...layer,
                filename: `${baseName}.${layer.layerId}.mokuro`
              }));
            }
          }
        }
        const completeMessage: UploadCompleteMessage = {
          type: 'complete',
          data: cbzData,
          filename: downloadFilename || `${volumeTitle}.cbz`,
          sidecars
        };
        ctx.postMessage(completeMessage, [cbzData.buffer]);
        console.log(`Worker: Export complete for ${volumeTitle}`);
      } else {
        // Upload to cloud provider
        if (!credentials) {
          throw new Error(`Missing ${provider} worker credentials`);
        }
        const cloudProvider = cloudProviderFor(provider);
        const filename = `${volumeTitle}.cbz`;

        let layerSnapshots: UploadCompleteMessage['layerSnapshots'];
        let mokuroSidecar: UploadCompleteMessage['mokuroSidecar'];
        const uploadSidecar = async (sidecarFilename: string, sidecarBlob: Blob) =>
          cloudProvider.uploadFile({
            seriesTitle,
            filename: sidecarFilename,
            blob: sidecarBlob,
            credentials,
            mimeType: sidecarBlob.type || 'application/octet-stream'
          });

        const generatedSidecars =
          message.includeSidecars === true
            ? await generateVolumeSidecarsFromDb(volumeUuid, undefined, {
                serverCompilesMetadata: message.serverCompilesMetadata === true,
                editLayerSync: message.editLayerSync,
                provider: provider ?? undefined,
                account: message.accountScope,
                cloud: true
              })
            : undefined;
        const sidecarProgressMessage: UploadProgressMessage = {
          type: 'progress',
          phase: 'sidecars',
          progress: 100
        };
        if (
          generatedSidecars &&
          (generatedSidecars.mokuro ||
            generatedSidecars.thumbnail ||
            generatedSidecars.layers?.length)
        ) {
          ctx.postMessage(sidecarProgressMessage);
        }

        // A layer bunko anchors on the archive goes up after it
        // (`uploadVolumeFiles`); the rest before it (same idempotent overwrite).
        const { archive: uploaded, layers: sentLayers } = await uploadVolumeFiles(
          generatedSidecars,
          {
            sidecar: (sidecar) => {
              console.log(`Worker: Uploading sidecar ${sidecar.filename}...`);
              return uploadSidecar(sidecar.filename, sidecar.blob);
            },
            archive: () => {
              ctx.postMessage({
                type: 'progress',
                phase: 'uploading',
                progress: 0
              } satisfies UploadProgressMessage);
              return cloudProvider.uploadFile({
                seriesTitle,
                filename,
                blob: cbzBlob,
                credentials,
                mimeType: 'application/x-cbz',
                onProgress: (loaded, total) => {
                  const progressMessage: UploadProgressMessage = {
                    type: 'progress',
                    phase: 'uploading',
                    progress: total > 0 ? (loaded / total) * 100 : 0
                  };
                  ctx.postMessage(progressMessage);
                },
                onRetry: (retry) => {
                  ctx.postMessage({
                    type: 'progress',
                    phase: 'retrying',
                    progress: 0,
                    retry
                  } satisfies UploadProgressMessage);
                }
              });
            }
          },
          {
            onPrimary: async (sidecar, uploadedSidecar) => {
              const sha256 = await sha256Hex(sidecar.blob);
              if (sha256) {
                mokuroSidecar = {
                  sha256,
                  size: sidecar.blob.size,
                  ...(uploadedSidecar?.modifiedTime
                    ? { modifiedTime: uploadedSidecar.modifiedTime }
                    : {})
                };
              }
            },
            onSidecar: () => ctx.postMessage(sidecarProgressMessage)
          }
        );
        // Only what went up: a layer refused after the archive is pushed by
        // the next listing's layer sync instead.
        layerSnapshots = generatedSidecars?.layers
          ? sentLayers.map((layer) => ({
              layerId: layer.layerId,
              updatedAt: layer.updatedAt,
              size: layer.blob.size
            }))
          : undefined;

        const completeMessage: UploadCompleteMessage = {
          type: 'complete',
          fileId: uploaded.fileId,
          modifiedTime: uploaded.modifiedTime,
          size: cbzBlob.size,
          ...(layerSnapshots?.length ? { layerSnapshots } : {}),
          ...(mokuroSidecar ? { mokuroSidecar } : {}),
          ...(uploaded.serverOcr ? { serverOcr: uploaded.serverOcr } : {}),
          ...(uploaded.serverPutVerified ? { serverPutVerified: true } : {})
        };
        ctx.postMessage(completeMessage);
        console.log(`Worker: Backup complete for ${volumeTitle}`);
      }
    } else if (message.mode === 'upload-sidecars') {
      // ========== UPLOAD SIDECARS MODE (sidecar backfill, deferred feed) ==========
      const { provider, volumeUuid, seriesTitle, sidecarStem, wantMokuro, wantCover, credentials } =
        message;
      if (!credentials) {
        throw new Error(`Missing ${provider} worker credentials`);
      }
      const cloudProvider = cloudProviderFor(provider);
      const sidecarResults: SidecarUploadResult[] = [];
      let sidecarError: string | undefined;
      try {
        // Serialize from IndexedDB with NO title overrides: byte-identical to
        // what `loadVolumeSidecars`/`buildVolumeSidecarsFromData` produce from
        // the same rows on the main thread (pinned by the byte-identity test).
        // Only the upload FILENAME takes the archive's stem.
        const sidecars = await generateVolumeSidecarsFromDb(volumeUuid, undefined, { cloud: true });
        if (wantMokuro && sidecars.mokuro) {
          const uploaded = await cloudProvider.uploadFile({
            seriesTitle,
            filename: `${sidecarStem}.mokuro`,
            blob: sidecars.mokuro.blob,
            credentials,
            mimeType: 'application/json'
          });
          const sha256 = await sha256Hex(sidecars.mokuro.blob);
          sidecarResults.push({
            kind: 'mokuro',
            extension: 'mokuro',
            fileId: uploaded.fileId,
            modifiedTime: uploaded.modifiedTime,
            size: uploaded.size ?? sidecars.mokuro.blob.size,
            ...(sha256 ? { sha256 } : {})
          });
        }
        // Same guard as the main-thread core: a thumbnail whose type maps to
        // an unrecognized extension (png, avif, …) would upload fine and then
        // be invisible to every cover lookup — an orphan. Never upload it.
        if (
          wantCover &&
          sidecars.thumbnail &&
          hasCoverSidecarExtension(sidecars.thumbnail.filename)
        ) {
          const ext = sidecars.thumbnail.filename.split('.').pop() ?? 'webp';
          const uploaded = await cloudProvider.uploadFile({
            seriesTitle,
            filename: `${sidecarStem}.${ext}`,
            blob: sidecars.thumbnail.blob,
            credentials,
            mimeType: sidecars.thumbnail.blob.type || 'image/webp'
          });
          sidecarResults.push({
            kind: 'cover',
            extension: ext,
            fileId: uploaded.fileId,
            modifiedTime: uploaded.modifiedTime,
            size: uploaded.size ?? sidecars.thumbnail.blob.size
          });
        }
      } catch (error) {
        // Partial completions still count: whatever uploaded before the
        // failure is reported so the caller's cache add keeps convergence
        // exact; the error rides along instead of dropping the results.
        sidecarError = error instanceof Error ? error.message : String(error);
      }
      const completeMessage: SidecarsUploadCompleteMessage = {
        type: 'complete',
        sidecarResults,
        ...(sidecarError !== undefined ? { error: sidecarError } : {})
      };
      ctx.postMessage(completeMessage);
      console.log(
        `Worker: Sidecar backfill ${sidecarError ? 'failed after' : 'complete with'} ${sidecarResults.length} upload(s) for ${sidecarStem}`
      );
    } else {
      throw new Error(`Unknown mode: ${(message as any).mode}`);
    }
  } catch (error) {
    console.error('Worker: Error processing message:', error);
    const errorMessage: ErrorMessage = {
      type: 'error',
      fileId:
        'mode' in message &&
        (message.mode === 'download-and-decompress' ||
          message.mode === 'decompress-only' ||
          message.mode === 'inflate-entries')
          ? message.fileId
          : undefined,
      error: error instanceof Error ? error.message : String(error),
      ...(error &&
      typeof error === 'object' &&
      typeof (error as { detail?: unknown }).detail === 'string'
        ? { detail: (error as { detail: string }).detail }
        : {})
    };
    const kind = workerFailureKind(error);
    if (kind) errorMessage.kind = kind;
    if (error instanceof ArchiveUnreadableError) errorMessage.unreadable = true;
    ctx.postMessage(errorMessage);
  }
});
