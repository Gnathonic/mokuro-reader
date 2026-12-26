import { File as MegaFile, MutableFile, Storage } from 'megajs';
import type { UploadFileResult } from '#lib/util/sync/provider-interface.js';
import type { CloudProviderCore } from '../cloud-provider-core-types';
import { requireCredentialString } from '../cloud-provider-core-types';
import { linkLateNodes } from './mega-tree';

/**
 * The server timestamp of a completed-upload node, as an ISO string — the
 * SAME `timestamp` (epoch seconds, server-assigned) the listing mapper in
 * `mega-provider.ts` turns into `modifiedTime`, so an upload-time cache entry
 * stamped from it agrees with the next listing. `undefined` when the node
 * carries no finite timestamp (leave the cache entry provisional).
 */
export function megaNodeModifiedTime(node: unknown): string | undefined {
  const ts = (node as { timestamp?: unknown } | null | undefined)?.timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined;
  return new Date(ts * 1000).toISOString();
}

let uploadStoragePromise: Promise<Storage> | null = null;
let uploadSessionKey: string | null = null;

async function resetUploadStorage(): Promise<void> {
  const storagePromise = uploadStoragePromise;
  uploadStoragePromise = null;
  uploadSessionKey = null;
  if (!storagePromise) return;

  try {
    const storage = (await storagePromise) as any;
    // Release the keepalive/server-change poll WITHOUT terminating the session:
    // storage.close() issues {a:'sml'}, which kills the shared session sid (used by
    // the persisted token and every other storage). api.close() only aborts the poll.
    storage?.api?.close?.();
  } catch (error) {
    console.warn('Worker: Failed to release MEGA upload storage:', error);
  }
}

async function getUploadStorage(session: string, gateway?: string): Promise<Storage> {
  const parsed = JSON.parse(session);
  const sessionKey: string = parsed.sid;

  if (uploadStoragePromise && uploadSessionKey === sessionKey) {
    return await uploadStoragePromise;
  }

  if (uploadStoragePromise && uploadSessionKey !== sessionKey) {
    await resetUploadStorage();
  }

  uploadSessionKey = sessionKey;
  const pendingSession = (async () => {
    // keepalive:false: no server-change poll in the worker session (we don't need it,
    // and its handler crashes on delete events).
    const storage = Storage.fromJSON({
      ...parsed,
      options: {
        ...(parsed.options ?? {}),
        // A test build's simulator gateway, passed in the worker credentials.
        ...(__MOKURO_TEST_HOOKS__ && gateway ? { gateway } : {}),
        keepalive: false
      }
    }) as any;
    // fromJSON loads no tree; reload populates storage.root for folder navigation/upload.
    await loadUploadTree(storage);
    return storage as Storage;
  })();
  uploadStoragePromise = pendingSession;

  try {
    return await pendingSession;
  } catch (error) {
    if (uploadStoragePromise === pendingSession) {
      uploadStoragePromise = null;
      uploadSessionKey = null;
    }
    throw error;
  }
}

// Lightweight, per-sid API instances for owned-node downloads. A Storage built with
// autologin/autoload false makes no network call and loads no tree; we only need its
// `api` (with the session id) to authorize `a:"g", n:<nodeId>` requests.
const downloadApiBySid = new Map<string, any>();

function getDownloadApi(sid: string, gateway?: string): any {
  let api = downloadApiBySid.get(sid);
  if (!api) {
    const storage: any = new Storage({
      autologin: false,
      autoload: false,
      keepalive: false,
      // A test build's simulator gateway, passed in the worker credentials.
      ...(__MOKURO_TEST_HOOKS__ && gateway ? { gateway } : {})
    } as any);
    storage.api.sid = sid;
    api = storage.api;
    downloadApiBySid.set(sid, api);
  }
  return api;
}

/** In the Rubbish Bin, by this storage's own tree. A binned node still resolves by id. */
function isBinned(storage: any, node: any): boolean {
  for (let current = node; current; current = current.parent) {
    if (current === storage.trash) return true;
  }
  return false;
}

/**
 * Load the worker's tree. megajs's reload() skips every node it already knows,
 * so a folder moved to the bin since would keep its old place: the snapshot
 * goes into a fresh map. Without one (a failed load) the old tree stays.
 */
async function loadUploadTree(storage: any): Promise<void> {
  const api = storage.api;
  const request = api.request;
  api.request = (json: any, done: (error: unknown, response?: any) => void, retry?: number) => {
    api.request = request;
    return request.call(
      api,
      json,
      (error: unknown, response?: any) => {
        const snapshot = !error && Array.isArray(response?.f);
        if (snapshot) storage.files = {};
        done(error, response);
        if (snapshot) linkLateNodes(storage.files, response.f);
      },
      retry
    );
  };
  try {
    await storage.reload(true);
  } finally {
    api.request = request;
  }
}

/**
 * Whether the SERVER now has `folder` in the Rubbish Bin. The worker's tree
 * cannot say: it follows no server changes. The answer always names the
 * folder's own parent; further up it is followed only as far as it goes, since
 * asking for the library folder would list the whole library for each file. A
 * failed look is not a failed upload, and a listing may be older than the move:
 * the page has the last word (`confirmWorkerUpload`).
 */
async function serverHasBinned(storage: any, folder: any): Promise<boolean> {
  const bin = storage.trash?.nodeId;
  if (!bin) return false;
  try {
    const response: any = await new Promise((resolve, reject) => {
      storage.api.request({ a: 'f', c: 1, n: folder.nodeId }, (error: unknown, result: unknown) =>
        error ? reject(error) : resolve(result)
      );
    });
    const parents = new Map<string, string>(response?.f?.map((node: any) => [node?.h, node?.p]));
    // Taken out as it is followed, so a malformed loop ends too.
    for (let at = folder.nodeId; parents.has(at);) {
      const parent = parents.get(at)!;
      if (parent === bin) return true;
      parents.delete(at);
      at = parent;
    }
    return false;
  } catch (error) {
    console.warn('Worker: could not check where the MEGA upload landed:', error);
    return false;
  }
}

/**
 * Resolve the series folder to upload into.
 *
 * The main thread's prepareUploadTarget() creates the folder once (coalesced by a mutex)
 * and passes its node id here. Parallel upload workers must NEVER mkdir the series folder:
 * each worker has its own Storage tree, so concurrent mkdir creates duplicate series
 * folders. We resolve the folder by id, reloading once if our cached tree predates its
 * creation. MEGA's listing can be older than the folder; the id is used all the same,
 * since a search by name in such a listing finds the binned folder it replaced. By name
 * only when no id was supplied, or the listing shows the folder in the Rubbish Bin.
 */
export async function resolveSeriesUploadFolder(
  storage: any,
  seriesFolderNodeId: string | undefined,
  seriesTitle: string
): Promise<any> {
  if (seriesFolderNodeId) {
    let folder = storage.files?.[seriesFolderNodeId];
    if (!folder || isBinned(storage, folder)) {
      await loadUploadTree(storage);
      folder = storage.files?.[seriesFolderNodeId];
    }
    if (!folder) {
      folder = new (MutableFile as any)({ h: seriesFolderNodeId, t: 1 }, storage);
      // megajs reads the keys of a shared library up the parents.
      folder.parent = storage.root?.children?.find(
        (child: any) => child.name === 'mokuro-reader' && child.directory
      );
      return folder;
    }
    if (!isBinned(storage, folder)) return folder;
  }

  // Fallback (no id, or its folder is in the bin): find by name, create if missing.
  let mokuroFolder = storage.root?.children?.find(
    (child: any) => child.name === 'mokuro-reader' && child.directory
  );
  if (!mokuroFolder) {
    mokuroFolder = await storage.root.mkdir('mokuro-reader');
  }
  let seriesFolder = mokuroFolder.children?.find(
    (child: any) => child.name === seriesTitle && child.directory
  );
  if (!seriesFolder) {
    seriesFolder = await mokuroFolder.mkdir(seriesTitle);
  }
  return seriesFolder;
}

const IMAGE_MIME_RE = /^image\//;
const IMAGE_EXT_RE = /\.(webp|jpe?g|png|gif|bmp|avif)$/i;

/** Whether an upload is an image MEGA's browser could show a thumbnail for. */
export function isImageUpload(mimeType: string | undefined, filename: string): boolean {
  if (mimeType && IMAGE_MIME_RE.test(mimeType)) return true;
  return IMAGE_EXT_RE.test(filename);
}

/**
 * Render a MEGA-style thumbnail (120x120 JPEG, the type-0 convention) from an image
 * blob, in the worker. Returns null if the worker lacks OffscreenCanvas/createImageBitmap
 * or decoding fails — callers treat thumbnails as best-effort.
 */
async function renderMegaThumbnail(blob: Blob): Promise<Uint8Array | null> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return null;
  }
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    // MEGA type-0 thumbnails are square 120x120 (the official clients crop to a square,
    // and the browser's grid assumes square cells). We keep 120x120 but CONTAIN-fit so
    // nothing is cropped or stretched — important for portrait manga covers.
    const SIZE = 120;
    const canvas = new OffscreenCanvas(SIZE, SIZE);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // Dark letterbox fill (JPEG has no alpha, so the bars need an explicit colour).
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, 0, SIZE, SIZE);
    // Contain-fit: scale to fit inside the square (no stretch), then center.
    const scale = Math.min(SIZE / bitmap.width, SIZE / bitmap.height);
    const dw = bitmap.width * scale;
    const dh = bitmap.height * scale;
    ctx.drawImage(bitmap, (SIZE - dw) / 2, (SIZE - dh) / 2, dw, dh);
    const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    return new Uint8Array(await jpeg.arrayBuffer());
  } catch {
    return null;
  } finally {
    bitmap?.close?.();
  }
}

/**
 * Wrap bytes as a minimal readable source for megajs's streamToCb, which only uses
 * .on('data'|'end'|'error') and Buffer.concat. This avoids needing megajs's internal
 * (non-exported) Buffer class. The emit is deferred so streamToCb registers its handlers
 * synchronously first.
 */
function megaSourceFromBytes(bytes: Uint8Array): any {
  const handlers: Record<string, ((arg?: any) => void) | undefined> = {};
  queueMicrotask(() => {
    handlers['data']?.(bytes);
    handlers['end']?.();
  });
  return {
    on(event: string, cb: (arg?: any) => void) {
      handlers[event] = cb;
      return this;
    }
  };
}

/** Attach a MEGA thumbnail file-attribute to an uploaded image node. Best-effort; never throws. */
async function attachMegaThumbnail(fileNode: any, blob: Blob): Promise<void> {
  if (!fileNode || typeof fileNode.uploadAttribute !== 'function') return;
  const thumb = await renderMegaThumbnail(blob);
  if (!thumb) return;
  await new Promise<void>((resolve) => {
    try {
      fileNode.uploadAttribute('thumbnail', megaSourceFromBytes(thumb), (error: unknown) => {
        if (error) console.warn('Worker: MEGA thumbnail attach failed (non-fatal):', error);
        resolve();
      });
    } catch (error) {
      console.warn('Worker: MEGA thumbnail attach threw (non-fatal):', error);
      resolve();
    }
  });
}

export const megaCore: CloudProviderCore = {
  async downloadFile({ credentials, onProgress, sink }): Promise<ArrayBuffer> {
    const sid = requireCredentialString(credentials, 'sid', 'MEGA session id');
    const nodeId = requireCredentialString(credentials, 'nodeId', 'MEGA node id');
    const fileKey = requireCredentialString(credentials, 'fileKey', 'MEGA file key');
    const gateway =
      __MOKURO_TEST_HOOKS__ && typeof credentials.gateway === 'string'
        ? credentials.gateway
        : undefined;
    const api = getDownloadApi(sid, gateway);

    return await new Promise<ArrayBuffer>((resolve, reject) => {
      try {
        // formatKey(fileKey) base64url-decodes into a real megajs Buffer.
        const file: any = new MegaFile({ downloadId: nodeId, key: fileKey, api });
        // Force the owned-node download path (req.n = nodeId, authorized by api.sid).
        file.nodeId = nodeId;

        const stream = file.download({});
        const chunks: Uint8Array[] = [];
        // The stream delivers the file in order: with a sink, each piece goes
        // to its offset and nothing is kept here.
        let received = 0;

        stream.on('data', (chunk: Uint8Array) => {
          if (sink) {
            try {
              sink.write(chunk, received);
            } catch (error) {
              stream.destroy?.();
              reject(error instanceof Error ? error : new Error(String(error)));
              return;
            }
          } else {
            chunks.push(chunk);
          }
          received += chunk.byteLength;
        });
        stream.on('progress', (p: { bytesLoaded: number; bytesTotal: number }) => {
          onProgress?.(p.bytesLoaded, p.bytesTotal);
        });
        stream.on('end', async () => {
          if (sink) {
            resolve(new ArrayBuffer(0));
            return;
          }
          try {
            const blob = new Blob(chunks as BlobPart[]);
            const buffer = await blob.arrayBuffer();
            chunks.length = 0;
            resolve(buffer);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
        stream.on('error', (streamError: Error) => {
          reject(new Error(`MEGA download failed: ${streamError.message}`));
        });
      } catch (error) {
        reject(
          new Error(
            `MEGA download init failed: ${error instanceof Error ? error.message : 'Unknown error'}`
          )
        );
      }
    });
  },

  async uploadFile({
    seriesTitle,
    filename,
    blob,
    credentials,
    onProgress,
    mimeType
  }): Promise<UploadFileResult> {
    const session = requireCredentialString(credentials, 'megaSession', 'MEGA session');
    const gateway =
      __MOKURO_TEST_HOOKS__ && typeof credentials.gateway === 'string'
        ? credentials.gateway
        : undefined;
    const storage = await getUploadStorage(session, gateway);

    try {
      const CHUNK_SIZE = 1024 * 1024;

      // Upload into the folder the main thread already created (passed as a node id).
      // Never mkdir here — parallel workers would each create a duplicate series folder.
      const seriesFolderNodeId =
        typeof credentials?.megaSeriesFolderNodeId === 'string'
          ? credentials.megaSeriesFolderNodeId
          : undefined;
      const seriesFolder = await resolveSeriesUploadFolder(
        storage,
        seriesFolderNodeId,
        seriesTitle
      );

      const uploadStream: any = seriesFolder.upload({ name: filename, size: blob.size });
      let uploadedFileId: string | undefined;
      let uploadedFile: any;

      await new Promise<void>((resolve, reject) => {
        let offset = 0;

        uploadStream.on('progress', (stats: any) => {
          const uploaded = stats?.bytesUploaded || stats?.loaded || 0;
          const total = stats?.bytesTotal || stats?.total || blob.size;
          if (onProgress) {
            onProgress(uploaded, total);
          }
        });

        uploadStream.on('complete', (file: any) => {
          uploadedFile = file;
          uploadedFileId = file?.nodeId || file?.id || uploadedFileId;
          resolve();
        });

        uploadStream.on('error', (error: unknown) => {
          reject(error);
        });

        const writeNextChunk = async () => {
          if (offset >= blob.size) {
            uploadStream.end();
            return;
          }

          const chunk = blob.slice(offset, Math.min(offset + CHUNK_SIZE, blob.size));
          const arrayBuffer = await chunk.arrayBuffer();
          uploadStream.write(new Uint8Array(arrayBuffer));
          offset += CHUNK_SIZE;
          setTimeout(() => writeNextChunk(), 0);
        };

        writeNextChunk();
      });

      if (!uploadedFileId) {
        throw new Error('MEGA upload succeeded but did not return file ID');
      }

      // The series was deleted or renamed meanwhile: MEGA still took the file, into the bin
      // (with the folder, or on its own when the folder is gone: its parent says so).
      // Never report that as a backup; a retry asks for the folder again.
      if (isBinned(storage, uploadedFile) || (await serverHasBinned(storage, seriesFolder))) {
        throw new Error(`the folder '${seriesTitle}' was moved to the Rubbish Bin meanwhile`);
      }

      // Give image files a thumbnail so MEGA's file browser previews them without opening.
      // Best-effort: a failure here never fails the upload.
      if (isImageUpload(mimeType, filename)) {
        await attachMegaThumbnail(uploadedFile, blob);
      }

      const nodeSize = (uploadedFile as { size?: unknown } | undefined)?.size;
      return {
        fileId: uploadedFileId,
        modifiedTime: megaNodeModifiedTime(uploadedFile),
        size: typeof nodeSize === 'number' && Number.isFinite(nodeSize) ? nodeSize : undefined
      };
    } catch (error: any) {
      throw new Error(`MEGA upload failed: ${error.message || error}`);
    }
  }
};
