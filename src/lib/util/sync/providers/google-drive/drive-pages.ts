import { abortable, abortErrorOf, readBody, throwIfAborted } from '../../core/page-request';
import { driveHttpErrorFromResponse, type DriveHttpError } from '../../core/providers/drive-http';
import { PAGE_CONCURRENCY } from '../../library-access';
import { evidenceInside, isIgnoredName, MAX_PAGE_DEPTH, pagesOf } from '../../page-folders';
import {
  PageAccessError,
  type PageAccess,
  type PageAccessFailure,
  type PageFile
} from '../../provider-interface';
import { recoverFromRefusedToken } from './api-client';
import { driveApiBase, GOOGLE_DRIVE_CONFIG, type DriveFile } from './constants';
import { tokenManager } from './token-manager';

const FOLDER_MIME = GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER;
const PAGE_FIELDS =
  'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,parents,' +
  'imageMediaMetadata(width,height,rotation))';
/** Subfolders named in one query. */
const FOLDERS_PER_QUERY = 40;
/** For one volume, however many folders somebody put into it. */
const MAX_REQUESTS = 40;

type DrivePage = DriveFile & {
  imageMediaMetadata?: { width?: number; height?: number; rotation?: number };
};

const failed = (message: string, reason: PageAccessFailure, retryAfterMs?: number) =>
  new PageAccessError(message, 'google-drive', reason, retryAfterMs);

function reasonOf({ kind, status }: DriveHttpError): PageAccessFailure {
  if (kind === 'rate-limit') return 'rate-limit';
  if (status === 408 || status >= 500) return 'server';
  return status === 404 || status === 410 ? 'gone' : 'refused';
}

type Recovery = ReturnType<typeof recoverFromRefusedToken>;
/** Renewals under way, by the token refused: four pages at once meet the same 401. */
const recoveries = new Map<string, Recovery>();
/** The last token only the user can replace: every further page would ask in vain. */
let refusedForGood: string | null = null;

function recover(status: number, token: string): Recovery {
  let recovery = recoveries.get(token);
  if (!recovery) {
    recovery = recoverFromRefusedToken(status, token)
      .then((outcome) => {
        if (outcome === 'sign-in') refusedForGood = token;
        return outcome;
      })
      .finally(() => recoveries.delete(token));
    recoveries.set(token, recovery);
  }
  return recovery;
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
    throw failed('Google Drive gave no answer', 'no-answer');
  }
}

/** One GET; a refused token is renewed once and the request sent again once. */
async function get(url: string, signal?: AbortSignal): Promise<Response> {
  for (let renewed = false; ; renewed = true) {
    throwIfAborted(signal);
    const token = await abortable(signal, tokenManager.getAccessToken());
    if (!token || token === refusedForGood) {
      throw failed('Google Drive needs a sign-in', 'sign-in');
    }
    const response = await send(url, token, signal);
    if (response.ok) return response;
    const error = await abortable(signal, driveHttpErrorFromResponse(response, 'Google Drive'));
    if (error.kind !== 'auth') throw failed(error.message, reasonOf(error), error.retryAfterMs);
    // A fresh token was refused as well: a 403 then is about this file.
    if (renewed) throw failed(error.message, error.status === 403 ? 'refused' : 'sign-in');
    const outcome = await abortable(signal, recover(error.status, token));
    if (outcome === 'sign-in') throw failed(error.message, 'sign-in');
    if (outcome === 'later') throw failed('Google Drive sign-in is not answering', 'no-answer');
  }
}

/** A body that broke off is no answer, unless the caller broke it off. */
async function whole<T>(body: Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await body;
  } catch {
    if (signal?.aborted) throw abortErrorOf(signal);
    throw failed('The answer of Google Drive broke off', 'no-answer');
  }
}

function pageOf(file: DrivePage, prefix: string): PageFile {
  const { width, height, rotation } = file.imageMediaMetadata ?? {};
  return {
    name: prefix + file.name,
    id: file.id,
    size: Number(file.size) || 0,
    ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}),
    ...(file.md5Checksum ? { revision: file.md5Checksum } : {}),
    // Drive does not say whether the size of a turned photo is that before or
    // after turning: it is left to be learnt from the bytes.
    ...(width && height && !rotation ? { width, height } : {})
  };
}

/** What `PageAccess` needs of Google Drive, but `reconnect`. */
export const drivePages: Omit<PageAccess, 'reconnect'> = {
  concurrency: PAGE_CONCURRENCY['google-drive'],

  async listPages(folder, { signal } = {}) {
    const files: PageFile[] = [];
    let requests = 0;
    /** The folders of one level, each with its path inside the page folder. */
    let level = new Map([[folder.folderId, '']]);
    for (let depth = 0; level.size > 0 && depth <= MAX_PAGE_DEPTH; depth++) {
      const below = new Map<string, string>();
      const ids = [...level.keys()];
      while (ids.length > 0) {
        const batch = ids.splice(0, FOLDERS_PER_QUERY).map((id) => `'${id}' in parents`);
        const query = new URLSearchParams({
          q: `(${batch.join(' or ')}) and trashed=false`,
          fields: PAGE_FIELDS,
          pageSize: '1000'
        });
        for (let more = true; more && requests < MAX_REQUESTS; requests++) {
          const response = await get(`${driveApiBase()}/drive/v3/files?${query}`, signal);
          const answer = await whole(
            response.json() as Promise<{ files?: DrivePage[]; nextPageToken?: string }>,
            signal
          );
          for (const file of answer.files ?? []) {
            const parent = file.parents?.find((id) => level.has(id));
            const prefix = level.get(parent ?? folder.folderId) ?? '';
            if (file.mimeType !== FOLDER_MIME) files.push(pageOf(file, prefix));
            else if (!isIgnoredName(file.name)) below.set(file.id, `${prefix}${file.name}/`);
          }
          more = !!answer.nextPageToken;
          if (answer.nextPageToken) query.set('pageToken', answer.nextPageToken);
        }
      }
      level = below;
    }
    if (evidenceInside(files.map((file) => file.name)).archiveInside) {
      throw failed('This folder holds archives', 'nested');
    }
    return pagesOf(files);
  },

  async readPage(_folder, page, { signal, onBytes } = {}) {
    const url = `${driveApiBase()}/drive/v3/files/${encodeURIComponent(page.id)}?alt=media`;
    const response = await get(url, signal);
    onBytes?.();
    const pieces = await whole(readBody(response, onBytes), signal);
    return new Blob(pieces as BlobPart[], { type: response.headers.get('Content-Type') ?? '' });
  }
};
