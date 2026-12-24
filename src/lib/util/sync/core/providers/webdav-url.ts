/**
 * The URL of a file or folder on a WebDAV server. `path` is the decoded path
 * below the server URL, as listings give it (`CloudFileMetadata.fileId`,
 * `PageFile.id`). Dependency-free: workers use it too.
 */
export function webdavFileUrl(serverUrl: string, path: string): string {
  const base = serverUrl.endsWith('/') ? serverUrl.slice(0, -1) : serverUrl;
  return base + path.split('/').map(encodeURIComponent).join('/');
}
