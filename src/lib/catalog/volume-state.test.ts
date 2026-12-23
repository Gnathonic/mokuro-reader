import { describe, expect, it } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import {
  canOpen,
  isMetadataOnly,
  isStreamable,
  isVolumeInstalled,
  needsDownload
} from './volume-state';

function volume(overrides: Partial<VolumeMetadata> = {}): VolumeMetadata {
  return {
    volume_uuid: 'uuid-1',
    series_uuid: 'series-1',
    series_title: 'One Piece',
    volume_title: 'Volume 1',
    mokuro_version: '0.4.11',
    page_count: 200,
    character_count: 5000,
    page_char_counts: [],
    ...overrides
  };
}

describe('volume state', () => {
  it('treats a plain row as installed', () => {
    const v = volume();
    expect(isVolumeInstalled(v)).toBe(true);
    expect(needsDownload(v)).toBe(false);
    expect(isMetadataOnly(v)).toBe(false);
  });

  it('treats a row whose files were removed as not installed', () => {
    const v = volume({ metadata_only: true });
    expect(isVolumeInstalled(v)).toBe(false);
    expect(needsDownload(v)).toBe(true);
    expect(isMetadataOnly(v)).toBe(true);
  });

  it('treats a cloud placeholder as not installed', () => {
    const v = volume({ isPlaceholder: true });
    expect(isVolumeInstalled(v)).toBe(false);
    expect(needsDownload(v)).toBe(true);
    // A placeholder has no row, so it has no history to keep.
    expect(isMetadataOnly(v)).toBe(false);
  });
});

describe('page folders and volume state', () => {
  const cloudPageFolder = { provider: 'webdav' as const, folderId: 'S/V', path: 'S/V' };
  const stream = { account_scope: 'webdav:x', provider: 'webdav' as const, path: 'S/V' };

  // [state, row, installed, needsDownload, streamable, canOpen]: the design's table 0.2.
  it.each([
    ['installed', {}, true, false, false, true],
    ['installed, folder listed too', { cloudPageFolder }, true, false, false, true],
    ['archive, placeholder', { isPlaceholder: true }, false, true, false, false],
    ['archive, removed', { metadata_only: true }, false, true, false, false],
    ['page folder, no row', { isPlaceholder: true, cloudPageFolder }, false, true, true, true],
    ['page folder, removed', { metadata_only: true, cloudPageFolder }, false, true, true, true],
    ['streamed', { metadata_only: true, stream }, false, true, true, true]
  ] as const)('%s', (_name, row, installed, download, streamable, open) => {
    const v = volume(row);
    expect([isVolumeInstalled(v), needsDownload(v), isStreamable(v), canOpen(v)]).toEqual([
      installed,
      download,
      streamable,
      open
    ]);
  });
});
