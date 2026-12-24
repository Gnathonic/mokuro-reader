import { parseRetryAfterMs } from '../../core/http-retry';
import { abortErrorOf, readBody } from '../../core/page-request';
import { webdavFileUrl } from '../../core/providers/webdav-url';
import { PAGE_CONCURRENCY } from '../../library-access';
import {
  evidenceInside,
  isIgnoredName,
  MAX_PAGE_DEPTH,
  MAX_PAGES,
  pagesOf
} from '../../page-folders';
import {
  PageAccessError,
  type PageAccess,
  type PageAccessFailure,
  type PageFile,
  type PageFolder
} from '../../provider-interface';
import { limited } from './library-walk';
import { ListingParser } from './listing-parser';

/** What page requests need from the WebDAV session. */
export interface PageSession {
  /** Where to ask and as whom, now. Rejects with the {@link PageAccessError} that says why not. */
  account(): Promise<{ serverUrl: string; authorization: string | null }>;
  /**
   * A request sent with `authorization` was answered 401. `retry`: the session
   * has another one to send by now; `transient`: a new one could not be had
   * right now; `final`: the user has to sign in. `again`: it was a retry.
   */
  refused(authorization: string | null, again: boolean): Promise<'retry' | 'transient' | 'final'>;
  reconnect(): void;
}

export function pageError(reason: PageAccessFailure, message: string, retryAfterMs?: number) {
  return new PageAccessError(message, 'webdav', reason, retryAfterMs);
}

function failureOf(response: Response): PageAccessError {
  const { status } = response;
  const message = `The server answered ${status}`;
  if (status === 404 || status === 410) return pageError('gone', message);
  const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
  if (status === 429) return pageError('rate-limit', message, retryAfterMs);
  if (status === 408 || status >= 500) return pageError('server', message, retryAfterMs);
  return pageError('refused', message);
}

/** Pages and page listings of a WebDAV server: plain requests, no probe before and no retry. */
export function webdavPageAccess(session: PageSession): PageAccess {
  /** A successful answer, or a rejection that keeps {@link PageAccess}' promises. */
  async function request<T>(
    path: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    read: (response: Response, serverUrl: string) => Promise<T>
  ): Promise<T> {
    for (let again = false; ; again = true) {
      const { serverUrl, authorization } = await session.account();
      if (signal?.aborted) throw abortErrorOf(signal);
      let response: Response;
      try {
        response = await fetch(webdavFileUrl(serverUrl, path), {
          ...init,
          // The page cache is the app's own. The browser's would hold every page
          // twice, and serve a replaced one for as long as `max-age` says.
          cache: 'no-store',
          headers: { ...init.headers, ...(authorization ? { Authorization: authorization } : {}) },
          signal
        });
        if (response.ok) return await read(response, serverUrl);
      } catch (error) {
        if (signal?.aborted) throw abortErrorOf(signal);
        if (error instanceof PageAccessError) throw error;
        throw pageError('no-answer', error instanceof Error ? error.message : 'No answer');
      }
      void response.body?.cancel().catch(() => {});
      if (response.status !== 401) throw failureOf(response);
      const next = await session.refused(authorization, again);
      if (next === 'transient') throw pageError('no-answer', 'The sign-in could not be renewed');
      if (next === 'final') throw pageError('sign-in', 'The server asks for a new sign-in');
    }
  }

  /** The direct children of a folder: the PROPFIND `getDirectoryContents` sends. */
  function children(folder: string, signal: AbortSignal | undefined) {
    const init = {
      method: 'PROPFIND',
      headers: { Accept: 'text/plain,application/xml', Depth: '1' }
    };
    return request(`${folder}/`, init, signal, async (response, serverUrl) => {
      const xml = await response.text();
      try {
        return await new ListingParser(serverUrl).items(xml, folder);
      } catch {
        throw pageError('server', 'The server sent no readable listing');
      }
    });
  }

  return {
    concurrency: PAGE_CONCURRENCY.webdav,

    async listPages(folder: PageFolder, { signal } = {}): Promise<PageFile[]> {
      const list = limited((path) => children(path, signal), PAGE_CONCURRENCY.webdav);
      const files: PageFile[] = [];
      let level = [folder.folderId];
      for (let depth = 0; depth <= MAX_PAGE_DEPTH && level.length > 0; depth++) {
        const items = (await Promise.all(level.map(list))).flat();
        for (const item of items) {
          // As listed, never resolved: what is not below the folder is not its page.
          if (item.type === 'directory' || !item.filename.startsWith(`${folder.folderId}/`)) {
            continue;
          }
          files.push({
            name: item.filename.slice(folder.folderId.length + 1),
            id: item.filename,
            size: item.size || 0,
            ...(item.lastmod ? { modifiedTime: item.lastmod } : {}),
            ...(item.etag ? { revision: item.etag } : {})
          });
        }
        if (evidenceInside(files.map((file) => file.name)).archiveInside) {
          throw pageError('nested', `${folder.path} holds archives`);
        }
        // A hostile tree gets no more requests than a volume can have pages.
        const room = MAX_PAGES - files.length;
        level = items
          .filter((item) => item.type === 'directory' && !isIgnoredName(item.basename))
          .map((item) => item.filename)
          .slice(0, Math.max(0, room));
      }
      return pagesOf(files);
    },

    readPage(_folder, page, { signal, onBytes } = {}): Promise<Blob> {
      return request(page.id, { method: 'GET' }, signal, async (response) => {
        onBytes?.();
        return new Blob((await readBody(response, onBytes)) as BlobPart[]);
      });
    },

    reconnect: () => session.reconnect()
  };
}
