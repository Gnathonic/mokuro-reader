import { ArchiveUnreadableError, readSource } from '#lib/import/archive-limits.js';
import type { UploadFileResult } from '#lib/util/sync/provider-interface.js';
import type {
  CloudProviderCore,
  CloudCoreDownloadArgs,
  CloudCoreUploadArgs
} from '../cloud-provider-core-types';

const PROGRESS_MS = 100;

/**
 * Local Folder in a worker. The folder's handles live in the window, so the
 * window looks the file up and hands it over, unread, as `credentials.file`.
 */
export const filesystemCore: CloudProviderCore = {
  /**
   * Copies it to the sink in ONE pass: Android opens the file anew for every read
   * of it, however small, and each of those is dear (docs/agents/streaming.md). It
   * is unpacked from the copy, so a file that goes away or changes half-way fails
   * the download, and not only the pages after that.
   */
  async downloadFile({
    credentials: { file },
    onProgress,
    sink
  }: CloudCoreDownloadArgs): Promise<ArrayBuffer> {
    if (!(file instanceof Blob) || !sink) throw new Error('Missing the file, or a place for it');
    const reader = file.stream().getReader();
    let at = 0;
    let told = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((error) => {
          throw new ArchiveUnreadableError(error);
        });
        if (done) break;
        sink.write(value, at);
        at += value.byteLength;
        const now = Date.now();
        if (now - told < PROGRESS_MS && at < file.size) continue;
        told = now;
        onProgress?.(at, file.size);
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    if (at !== file.size) throw new ArchiveUnreadableError(new Error('another size'));
    // Written anew meanwhile, it can be as long as it was. The browser goes by its date,
    // but only when it opens it.
    await readSource(file, 0, 1);
    return new ArrayBuffer(0);
  },
  uploadFile(_args: CloudCoreUploadArgs): Promise<UploadFileResult> {
    throw new Error('FilesystemProvider does not use worker-based uploads');
  }
};
