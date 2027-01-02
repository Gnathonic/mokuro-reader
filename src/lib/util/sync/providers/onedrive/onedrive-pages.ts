import { PageAccessError, type PageAccess, type PageFile } from '../../provider-interface';
import { PAGE_CONCURRENCY } from '../../library-access';
import { evidenceInside, isIgnoredName, pagesOf } from '../../page-folders';
import { retryAfterMs } from '../../core/http-retry';
import { abortErrorOf, abortable, readBody, throwIfAborted } from '../../core/page-request';
import { graphBase } from './constants';
import { onedriveTokenManager } from './token-manager';

type Failure = ConstructorParameters<typeof PageAccessError>[2];
const failed = (message: string, reason: Failure, retryAfter?: number) =>
  new PageAccessError(message, 'onedrive', reason, retryAfter);

/** The account has to sign in again: MSAL says so, or there is no account at all. */
export function needsSignIn(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'InteractionRequiredAuthError' ||
      /Not authenticated with OneDrive/.test(error.message))
  );
}

function tokenFailure(error: unknown): PageAccessError {
  if (!needsSignIn(error)) return failed('OneDrive gave no answer', 'no-answer');
  onedriveTokenManager.markNeedsAttention();
  return failed('OneDrive needs a sign-in', 'sign-in');
}

async function send(url: string, token: string, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal
    });
  } catch {
    throwIfAborted(signal);
    throw failed('OneDrive gave no answer', 'no-answer');
  }
}

function reasonOf(status: number): Failure {
  // 509: SharePoint's bandwidth limit.
  if (status === 429 || status === 509) return 'rate-limit';
  if (status === 408 || status >= 500) return 'server';
  return status === 404 || status === 410 ? 'gone' : 'refused';
}

/** One GET; a refused token is renewed once and the request sent again once. */
async function get(url: string, signal?: AbortSignal): Promise<Response> {
  throwIfAborted(signal);
  const tokenOf = (token: Promise<string>) =>
    abortable(signal, token).catch((error) => {
      throwIfAborted(signal);
      throw tokenFailure(error);
    });
  const token = await tokenOf(onedriveTokenManager.getAccessToken());
  let response = await send(url, token, signal);
  if (response.status === 401) {
    void response.body?.cancel().catch(() => {});
    response = await send(url, await tokenOf(onedriveTokenManager.renewAccessToken(token)), signal);
  }
  if (response.ok) return response;
  void response.body?.cancel().catch(() => {});
  if (response.status === 401) {
    onedriveTokenManager.markNeedsAttention();
    throw failed('Graph 401', 'sign-in');
  }
  throw failed(`Graph ${response.status}`, reasonOf(response.status), retryAfterMs(response));
}

/** A body that broke off is no answer, unless the caller broke it off. */
async function whole<T>(body: Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await body;
  } catch {
    if (signal?.aborted) throw abortErrorOf(signal);
    throw failed('The answer of OneDrive broke off', 'no-answer');
  }
}

interface PageItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  cTag?: string;
  folder?: object;
  file?: object;
  image?: { width?: number; height?: number };
  photo?: { orientation?: number };
}

const PAGE_FIELDS = 'id,name,size,lastModifiedDateTime,cTag,folder,file,image,photo';

async function childrenOf(itemId: string, signal?: AbortSignal): Promise<PageItem[]> {
  let url = `${graphBase()}/me/drive/items/${encodeURIComponent(itemId)}/children?$select=${PAGE_FIELDS}&$top=999`;
  const items: PageItem[] = [];
  while (url) {
    const response = await get(url, signal);
    const answer = await whole(
      response.json() as Promise<{ value: PageItem[]; '@odata.nextLink'?: string }>,
      signal
    );
    items.push(...answer.value);
    url = answer['@odata.nextLink'] ?? '';
  }
  return items;
}

/**
 * The image facet gives the stored pixels. A photo turned by its orientation
 * tag is shown the other way round, so its size is left to be learnt from the
 * bytes, and so is one OneDrive has not worked out yet.
 */
function sizeOf({ image, photo }: PageItem): Pick<PageFile, 'width' | 'height'> {
  if (!image?.width || !image.height || (photo?.orientation ?? 1) > 1) return {};
  return { width: image.width, height: image.height };
}

/** What `PageAccess` needs of OneDrive, but `reconnect`. */
export const onedrivePages: Omit<PageAccess, 'reconnect'> = {
  concurrency: PAGE_CONCURRENCY.onedrive,

  async listPages(folder, { signal } = {}) {
    const files: PageFile[] = [];
    const waiting = [{ id: folder.folderId, prefix: '' }];
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      for (const item of await childrenOf(next.id, signal)) {
        const name = next.prefix + item.name;
        if (item.folder) {
          if (!isIgnoredName(item.name)) waiting.push({ id: item.id, prefix: `${name}/` });
        } else if (item.file) {
          files.push({
            name,
            id: item.id,
            size: item.size ?? 0,
            ...(item.lastModifiedDateTime ? { modifiedTime: item.lastModifiedDateTime } : {}),
            ...(item.cTag ? { revision: item.cTag } : {}),
            ...sizeOf(item)
          });
        }
      }
    }
    if (evidenceInside(files.map((file) => file.name)).archiveInside) {
      throw failed('This folder holds archives', 'nested');
    }
    return pagesOf(files);
  },

  async readPage(_folder, page, { signal, onBytes } = {}) {
    const url = `${graphBase()}/me/drive/items/${encodeURIComponent(page.id)}/content`;
    const response = await get(url, signal);
    onBytes?.();
    const pieces = await whole(readBody(response, onBytes), signal);
    return new Blob(pieces as BlobPart[], { type: response.headers.get('Content-Type') ?? '' });
  }
};
