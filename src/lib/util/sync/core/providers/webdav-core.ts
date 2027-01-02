import { createClient } from 'webdav';
import {
  contentDigestOf,
  ensureFoldersExist,
  isVerifiedPutHeader,
  uploadFileWithClient,
  uploadWithRetry
} from '#lib/util/sync/providers/webdav/webdav-upload.js';
import type { UploadFileResult } from '#lib/util/sync/provider-interface.js';
import type {
  CloudCoreAuthRefresher,
  CloudCoreCredentials,
  CloudProviderCore
} from '../cloud-provider-core-types';
import { requireCredentialString } from '../cloud-provider-core-types';
import { webdavAuthOptions } from './webdav-auth';
import { authFromCredentials, bearerOf, webdavAuthHeaders } from './webdav-authorization';
import { webdavFileUrl } from './webdav-url';
import { isTransientAuthRefreshError } from '#lib/util/worker-auth-refresh.js';
import {
  RETRY_AFTER_MAX_RETRIES,
  retryAfterDelayMs,
  withRetryAfter,
  wrapWebdavClient
} from '#lib/util/sync/providers/webdav/webdav-retry-after.js';

/** Did this failure carry an HTTP 401 (webdav lib errors and `WebdavUploadError` both set `status`)? */
function isUnauthorized(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 401;
}

/** Does the server say, asked now, that it stages and verifies its PUTs? No answer is a no. */
async function advertisesVerifiedPuts(
  client: ReturnType<typeof createClient>,
  path: string
): Promise<boolean> {
  try {
    const response = await client.customRequest(path, { method: 'OPTIONS' });
    return isVerifiedPutHeader(response.headers.get('X-Mokuro-Put'));
  } catch {
    return false;
  }
}

/**
 * Fresh credentials after a 401, when the refused header was a bearer token
 * and a refresher exists; null otherwise (Basic and anonymous keep today's
 * behavior: the 401 is final). A TRANSIENT refresh failure (rate limited,
 * unreachable) is rethrown: the caller must fail with it, never with the 401,
 * or the write path would read a valid password as rejected.
 */
async function refreshedAfter401(
  sent: Record<string, string>,
  refreshAuth: CloudCoreAuthRefresher | undefined
): Promise<CloudCoreCredentials | null> {
  const authorization = sent.Authorization;
  if (!refreshAuth || !bearerOf(authorization)) return null;
  try {
    return await refreshAuth(authorization);
  } catch (error) {
    if (isTransientAuthRefreshError(error)) throw error;
    return null;
  }
}

export const webdavCore: CloudProviderCore = {
  async downloadFile({
    fileId,
    credentials,
    onProgress,
    refreshAuth,
    expectedSize,
    sink
  }): Promise<ArrayBuffer> {
    const url = requireCredentialString(credentials, 'webdavUrl', 'WebDAV URL');

    const fullUrl = webdavFileUrl(url, fileId);

    // Bearer when the session holds a token, else UTF-8-safe Basic iff a
    // password is set, else anonymous (`webdavAuthorization`).
    let headers: Record<string, string> = webdavAuthHeaders(authFromCredentials(credentials));
    // A refused token is replaced at most once per download.
    let authRefreshed = false;

    const MAX_ERROR_RETRIES = 5;
    const MAX_PARTIAL_RESUME_RETRIES = 8;
    const BASE_RETRY_DELAY_MS = 400;
    const MAX_RETRY_DELAY_MS = 5000;
    const PROGRESS_THROTTLE_MS = 67; // ~15 updates per second

    const chunks: Uint8Array[] = [];
    let receivedLength = 0;
    let expectedTotal = 0;
    // Whether the last body came to its own end, rather than breaking off.
    let bodyEnded = false;
    let lastProgressUpdate = 0;
    let lastError: Error | null = null;
    let errorRetries = 0;
    let partialResumeRetries = 0;
    let lastRetryResetOffset = 0;
    // Server-named waits taken; never reset by progress (one request's bound).
    let namedWaits = 0;

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const isRetryableStatus = (status: number) => status === 408 || status === 429 || status >= 500;
    const isRetryableError = (error: unknown) => {
      const message = error instanceof Error ? error.message.toLowerCase() : '';
      return (
        message.includes('network') ||
        message.includes('timeout') ||
        message.includes('failed to fetch') ||
        message.includes('fetch')
      );
    };

    const parseContentRangeTotal = (value: string | null): number => {
      if (!value) return 0;
      const match = value.match(/\/(\d+)$/);
      return match ? parseInt(match[1], 10) : 0;
    };

    const getRetryResetThreshold = (): number => {
      // Reset retry budgets after meaningful forward progress:
      // max(1MB, 5% of expected size when known)
      if (expectedTotal > 0) {
        return Math.max(1024 * 1024, Math.floor(expectedTotal * 0.05));
      }
      return 1024 * 1024;
    };

    // Every request revalidates with the server (`no-cache`, not `no-store`:
    // an unchanged file still answers 304 cheaply). mokuro-bunko serves
    // `.mokuro`/`.mokuro.gz` with Last-Modified and no Cache-Control, so the
    // default mode gives an older sidecar HEURISTIC freshness, and after a
    // server re-OCR the browser kept returning the OLD bytes — the OCR upgrade
    // then hashed stale bytes and never saw the new revision.
    const cache: RequestCache = 'no-cache';

    // Best-effort size probe: helps detect truncation even when GET is chunked
    // without Content-Length. If HEAD fails/is unsupported, we'll continue without it.
    // A caller that stat'ed the file just now already knows the size: no HEAD.
    if (typeof expectedSize === 'number' && expectedSize > 0) {
      expectedTotal = expectedSize;
    } else {
      try {
        const headResponse = await fetch(fullUrl, { method: 'HEAD', headers, cache });
        if (headResponse.ok) {
          const headSize = parseInt(headResponse.headers.get('Content-Length') || '0', 10);
          if (headSize > 0) {
            expectedTotal = headSize;
          }
        }
      } catch {
        // ignore
      }
    }

    while (true) {
      const requestHeaders: Record<string, string> = { ...headers };
      if (receivedLength > 0) {
        requestHeaders.Range = `bytes=${receivedLength}-`;
      }

      try {
        const response = await fetch(fullUrl, { headers: requestHeaders, cache });

        if (response.status === 401 && !authRefreshed) {
          authRefreshed = true;
          const fresh = await refreshedAfter401(headers, refreshAuth);
          if (fresh) {
            headers = webdavAuthHeaders(authFromCredentials(fresh));
            continue;
          }
        }

        if (!response.ok) {
          // 416: the file has nothing after what we hold. It is whole, then, also when a
          // size was named that is larger: that of the packed file (Nextcloud).
          if (
            response.status === 416 &&
            receivedLength > 0 &&
            (bodyEnded || (expectedTotal > 0 && receivedLength >= expectedTotal))
          ) {
            expectedTotal = receivedLength;
            break;
          }

          const error = new Error(
            `WebDAV download failed: ${response.status} ${response.statusText}`
          );
          lastError = error;
          if (isRetryableStatus(response.status) && errorRetries < MAX_ERROR_RETRIES) {
            errorRetries += 1;
            const jitter = Math.floor(Math.random() * 150);
            // A short wait the server named (`Retry-After`) replaces the
            // backoff step, at most RETRY_AFTER_MAX_RETRIES times; the retry
            // budget stays this loop's own.
            const named =
              namedWaits < RETRY_AFTER_MAX_RETRIES
                ? retryAfterDelayMs(response.status, response.headers.get('Retry-After'))
                : null;
            if (named !== null) namedWaits += 1;
            const delay =
              named ??
              Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** (errorRetries - 1) + jitter);
            await sleep(delay);
            continue;
          }
          throw error;
        }

        // If server ignores Range on resumed attempts, restart from scratch.
        if (receivedLength > 0 && response.status === 200) {
          chunks.length = 0;
          receivedLength = 0;
        }

        const contentLength = parseInt(response.headers.get('Content-Length') || '0', 10);
        const contentRangeTotal = parseContentRangeTotal(response.headers.get('Content-Range'));
        if (contentRangeTotal > 0) {
          expectedTotal = contentRangeTotal;
        } else if (contentLength > 0) {
          expectedTotal = receivedLength + contentLength;
        }

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error('Response body is not readable');
        }

        bodyEnded = false;
        while (true) {
          const { done, value } = await reader.read();
          bodyEnded = done;
          if (done) break;
          if (!value) continue;

          // To the caller's sink at its offset, when there is one: a resumed or
          // restarted transfer lands on the right bytes, and nothing is held here.
          if (sink) sink.write(value, receivedLength);
          else chunks.push(value);
          receivedLength += value.length;

          // Connection is making forward progress; clear retry pressure periodically.
          if (receivedLength - lastRetryResetOffset >= getRetryResetThreshold()) {
            errorRetries = 0;
            partialResumeRetries = 0;
            lastRetryResetOffset = receivedLength;
          }

          const now = Date.now();
          if (now - lastProgressUpdate >= PROGRESS_THROTTLE_MS) {
            onProgress?.(receivedLength, expectedTotal || receivedLength);
            lastProgressUpdate = now;
          }
        }

        // If stream ended early, retry with Range from current offset.
        if (expectedTotal > 0 && receivedLength < expectedTotal) {
          if (partialResumeRetries >= MAX_PARTIAL_RESUME_RETRIES) {
            throw new Error('WebDAV download incomplete after partial-resume retries');
          }
          partialResumeRetries += 1;
          const jitter = Math.floor(Math.random() * 150);
          const delay = Math.min(
            MAX_RETRY_DELAY_MS,
            BASE_RETRY_DELAY_MS * 2 ** (partialResumeRetries - 1) + jitter
          );
          await sleep(delay);
          continue;
        }

        break;
      } catch (error) {
        // The token could not be renewed right now: fail with that, at once —
        // a fetch retry would only meet the same 401 again.
        if (isTransientAuthRefreshError(error)) throw error;
        const wrapped =
          error instanceof Error ? error : new Error('Unknown error during WebDAV download');
        lastError = wrapped;

        if (isRetryableError(wrapped) && errorRetries < MAX_ERROR_RETRIES) {
          errorRetries += 1;
          const jitter = Math.floor(Math.random() * 150);
          const delay = Math.min(
            MAX_RETRY_DELAY_MS,
            BASE_RETRY_DELAY_MS * 2 ** (errorRetries - 1) + jitter
          );
          await sleep(delay);
          continue;
        }

        throw wrapped;
      }
    }

    if (expectedTotal > 0 && receivedLength < expectedTotal) {
      throw lastError || new Error('WebDAV download incomplete after retries');
    }

    onProgress?.(receivedLength, expectedTotal || receivedLength);
    if (sink) return new ArrayBuffer(0);

    const blob = new Blob(chunks as BlobPart[]);
    const buffer = await blob.arrayBuffer();
    chunks.length = 0;
    return buffer;
  },

  async uploadFile({
    seriesTitle,
    filename,
    blob,
    credentials,
    folderIsThere,
    nameIsFree,
    onProgress,
    onRetry,
    refreshAuth
  }): Promise<UploadFileResult> {
    const serverUrl = requireCredentialString(credentials, 'webdavUrl', 'WebDAV URL');
    const auth = authFromCredentials(credentials);
    // Its folder checks and delete-before-PUT wait out a short 503 or 429 too.
    const client = wrapWebdavClient(
      createClient(
        serverUrl,
        webdavAuthOptions(auth.username ?? '', auth.password ?? '', {}, auth.token)
      )
    );
    // Across both runs below: the second finds no archive to delete.
    let replacedByDelete = false;
    try {
      return await uploadWithClient(client);
    } catch (error) {
      // A refused bearer token: replace it once (single-flight on the main
      // thread) and run the whole upload again — the folder checks before the
      // PUT were refused too and silently skipped.
      if (!isUnauthorized(error)) throw error;
      const fresh = await refreshedAfter401(client.getHeaders(), refreshAuth);
      if (!fresh) throw error;
      client.setHeaders(webdavAuthHeaders(authFromCredentials(fresh)));
      return await uploadWithClient(client);
    }

    async function uploadWithClient(
      client: ReturnType<typeof createClient>
    ): Promise<UploadFileResult> {
      const folderPath = seriesTitle ? `mokuro-reader/${seriesTitle}` : 'mokuro-reader';
      if (!folderIsThere) await ensureFoldersExist(client, folderPath);

      const filePath = `/${folderPath}/${filename}`;

      // Delete-before-upload to avoid duplicate renames on servers that don't
      // overwrite on PUT. Never on a server that stages and verifies its PUTs
      // (`X-Mokuro-Put: verified`): there a PUT replaces the file in place only
      // once it verified, and deleting first would leave NO copy if it failed.
      // Nor on a mokuro-bunko that did not say so (`webdavReplacesInPlace`).
      // Deleting an archive on mokuro-bunko also takes every file beside it that
      // belongs to the volume, so an archive about to be deleted asks the server
      // once more (the probe at login may have failed), and one that was deleted
      // is reported (`replacedByDelete`): the backup then sends its sidecars again.
      const isArchive = /\.cbz$/i.test(filename);
      let putsVerified = credentials.webdavPutVerified === true;
      if (!putsVerified && credentials.webdavReplacesInPlace !== true && !nameIsFree) {
        try {
          const exists = await client.exists(filePath);
          if (exists && isArchive) putsVerified = await advertisesVerifiedPuts(client, filePath);
          if (exists && !putsVerified) {
            // Set before the request: one that fails may still have been applied.
            if (isArchive) replacedByDelete = true;
            await client.deleteFile(filePath);
          }
        } catch {
          // ignore existence/delete checks here; upload attempt will report fatal errors
        }
      }

      // A WebDAV PUT response carries no usable resource mtime, and probing one
      // (a PROPFIND per upload) is exactly the extra round trip a bulk backup
      // must not pay — so no `modifiedTime` here: the upload-time cache entry
      // stays provisional until the next real listing replaces it. Its `ETag`,
      // when the server sends and exposes one, is the receipt's `revision`.
      // (The provider stats a ROOT file it could not get one for.)
      // An archive PUT is retried with backoff on a transient failure (network,
      // timeout, 5xx, a server `retry: true`, a size mismatch); a small sidecar
      // or progress file gets one attempt — its callers have their own recovery —
      // but for a refusal that named a short wait: the server did not apply it, and
      // the body is a Blob, read afresh by every send.
      // A whole-body digest, computed ONCE (the body does not change between
      // attempts), only for a server that advertised verified PUTs: a cross-origin
      // PUT's preflight must allow every request header, and a plain WebDAV server
      // with a fixed Access-Control-Allow-Headers list would refuse the upload.
      const contentDigest = putsVerified ? await contentDigestOf(blob) : null;
      const putOptions = contentDigest ? { contentDigest } : undefined;
      const attempt = () => uploadFileWithClient(client, filePath, blob, onProgress, putOptions);
      const put = isArchive
        ? await uploadWithRetry(attempt, { onRetry })
        : await withRetryAfter(attempt);
      if (put.digestVerified) {
        console.log(`[WebDAV] ${filename}: verified end to end (${put.digestVerified})`);
      }
      // Only an archive enters a server's OCR queue; a header on anything else is noise.
      return {
        fileId: put.path,
        ...(put.etag ? { revision: put.etag } : {}),
        ...(put.serverOcr && isArchive ? { serverOcr: put.serverOcr } : {}),
        ...(put.putVerified ? { serverPutVerified: true } : {}),
        ...(replacedByDelete ? { replacedByDelete: true } : {}),
        ...(put.digestVerified ? { serverDigestVerified: put.digestVerified } : {})
      };
    }
  }
};
