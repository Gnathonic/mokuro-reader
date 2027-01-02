import type { ProviderType, UploadFileResult } from '#lib/util/sync/provider-interface.js';
import type { UploadRetryInfo } from '#lib/util/sync/providers/webdav/webdav-upload.js';

export type CloudCoreProviderType = ProviderType;

export type CloudCoreCredentials = Record<string, unknown>;

/**
 * A request carrying a bearer token was answered 401: ask the session for
 * fresh credentials (`staleAuthorization` is the header that was refused, so a
 * token someone else already replaced is not re-issued again). Null = no
 * fresh credentials because the re-issue was REFUSED (or nothing to re-issue
 * with): the request fails with its 401. Rejects with a
 * `TransientAuthRefreshError` (`worker-auth-refresh.ts`) when the re-issue was
 * rate-limited or the server unreachable: the request fails with THAT error,
 * never the 401, so no caller mistakes it for a rejected password.
 * Main thread: the provider's single-flight re-issue.
 * Worker: a round trip to the main thread (`worker-auth-refresh.ts`).
 */
export type CloudCoreAuthRefresher = (
  staleAuthorization: string
) => Promise<CloudCoreCredentials | null>;

export interface CloudCoreDownloadArgs {
  fileId: string;
  credentials: CloudCoreCredentials;
  onProgress?: (loaded: number, total: number) => void;
  refreshAuth?: CloudCoreAuthRefresher;
  /**
   * The file's size as the server reported it just now (`DownloadOptions.knownSize`):
   * a core may skip its own size probe (WebDAV's HEAD).
   */
  expectedSize?: number;
  /**
   * Where a core that receives the file in pieces may put them instead of
   * collecting them: `write(chunk, at)` with `at` the chunk's offset in the
   * file (a restarted transfer writes over what it wrote before). A core that
   * used it resolves with an EMPTY buffer. Cores that get the file in one
   * piece ignore it and return the bytes as ever.
   */
  sink?: CloudCoreDownloadSink;
}

export interface CloudCoreDownloadSink {
  write(chunk: Uint8Array, at: number): void;
}

export interface CloudCoreUploadArgs {
  seriesTitle: string;
  filename: string;
  blob: Blob;
  credentials: CloudCoreCredentials;
  mimeType?: string;
  existingFileId?: string;
  /** The caller knows that the folder is there: WebDAV asks for each one on the way otherwise. */
  folderIsThere?: boolean;
  /**
   * The caller asked, and nothing has this name. WebDAV removes what it finds
   * under the name before it sends, which must never be a page.
   */
  nameIsFree?: boolean;
  onProgress?: (loaded: number, total: number) => void;
  /** A transient failure is being retried (providers that retry archive uploads). */
  onRetry?: (info: UploadRetryInfo) => void;
  refreshAuth?: CloudCoreAuthRefresher;
}

export interface CloudProviderCore {
  downloadFile(args: CloudCoreDownloadArgs): Promise<ArrayBuffer>;
  uploadFile(args: CloudCoreUploadArgs): Promise<UploadFileResult>;
}

export function requireCredentialString(
  credentials: CloudCoreCredentials,
  key: string,
  label: string
): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing ${label}`);
  }
  return value;
}

export function optionalCredentialString(credentials: CloudCoreCredentials, key: string): string {
  const value = credentials[key];
  return typeof value === 'string' ? value : '';
}
