import { beforeEach, describe, expect, it, vi } from 'vitest';

const listFiles = vi.hoisted(() => vi.fn());
vi.mock('./sync/providers/google-drive/api-client', () => ({
  driveApiClient: { listFiles },
  escapeNameForDriveQuery: (name: string) => name
}));
vi.mock('./sync/unified-cloud-manager', () => ({ unifiedCloudManager: {} }));

import { findFile } from './backup';

describe('findFile', () => {
  beforeEach(() => listFiles.mockReset());

  it('takes only the file spelled as asked, whatever the name query matches', async () => {
    listFiles.mockResolvedValue([
      { id: 'other', name: 'Vol 2.mokuro' },
      { id: 'asked', name: 'vol 2.mokuro' }
    ]);
    await expect(findFile('vol 2.mokuro', 'folder')).resolves.toBe('asked');

    listFiles.mockResolvedValue([{ id: 'other', name: 'Vol 2.mokuro' }]);
    await expect(findFile('vol 2.mokuro', 'folder')).resolves.toBeNull();
  });
});
