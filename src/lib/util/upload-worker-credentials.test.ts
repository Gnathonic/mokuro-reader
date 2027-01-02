import { describe, expect, it, vi } from 'vitest';
import { prepareSeriesUploadTarget } from './upload-worker-credentials';
import type { SyncProvider } from './sync/provider-interface';

const providerWith = (prepareUploadTarget: (title: string) => Promise<Record<string, any>>) =>
  ({ type: 'google-drive', prepareUploadTarget }) as unknown as SyncProvider;

describe('prepareSeriesUploadTarget', () => {
  it('concurrent uploads to one series share a single preparation', async () => {
    const prepare = vi.fn(async () => ({ seriesFolderId: 'F1' }));
    const provider = providerWith(prepare);

    const targets = await Promise.all([
      prepareSeriesUploadTarget(provider, 'S'),
      prepareSeriesUploadTarget(provider, 'S')
    ]);

    expect(targets).toEqual([{ seriesFolderId: 'F1' }, { seriesFolderId: 'F1' }]);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('a later upload asks again: the folder may have been trashed since', async () => {
    const prepare = vi
      .fn()
      .mockResolvedValueOnce({ seriesFolderId: 'F1' })
      .mockResolvedValueOnce({ seriesFolderId: 'F2' });
    const provider = providerWith(prepare);

    await prepareSeriesUploadTarget(provider, 'S');
    expect(await prepareSeriesUploadTarget(provider, 'S')).toEqual({ seriesFolderId: 'F2' });
  });

  it('a failed preparation is not kept', async () => {
    const prepare = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ seriesFolderId: 'F1' });
    const provider = providerWith(prepare);

    await expect(prepareSeriesUploadTarget(provider, 'S')).rejects.toThrow('offline');
    expect(await prepareSeriesUploadTarget(provider, 'S')).toEqual({ seriesFolderId: 'F1' });
  });
});
