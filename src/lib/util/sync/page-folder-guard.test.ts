import { describe, expect, it } from 'vitest';
import {
  pageFolderHarmedByUpload,
  pageFolderOfVolume,
  pageFolderRefusal,
  pageFolderUsing,
  serverWouldTakeFromPageFolder
} from './page-folder-guard';
import type { PageFolder } from './provider-interface';

const folder = (path: string): PageFolder => ({ provider: 'webdav', folderId: `/${path}`, path });
const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe('pageFolderOfVolume', () => {
  it('takes the exact name before one that folds alike, then the first in natural order', () => {
    const both = [folder('S/vol 1'), folder('S/Vol 1')];
    expect(pageFolderOfVolume(both, 'Vol 1')?.path).toBe('S/Vol 1');
    expect(pageFolderOfVolume(both, 'VOL 1')?.path).toBe(
      pageFolderOfVolume([...both].reverse(), 'VOL 1')?.path
    );
    expect(pageFolderOfVolume(both, 'Vol 2')).toBeNull();
  });
});

describe('pageFolderUsing', () => {
  const folders = [folder('S/Vol 1')];

  it.each([
    'S/Vol 1',
    'S/Vol 1/001.jpg',
    'S/Vol 1/part/002.webp',
    'S/Vol 1.mokuro',
    'S/Vol 1.mokuro.gz',
    'S/Vol 1.webp',
    'S/vol 1.JPG',
    'S/Vol 1.gcv.mokuro',
    'S/Vol 1.edit.mokuro.gz',
    '/s/VOL 1.mokuro'
  ])('keeps %s', (path) => {
    expect(pageFolderUsing(path, files('S/Vol 1.cbz'), folders)?.path).toBe('S/Vol 1');
  });

  it.each([
    'S/Vol 1.cbz',
    'S/series.json',
    'S/Vol 10.mokuro',
    'S/Vol 2.webp',
    'S/Vol 2.gcv.mokuro',
    'S2/Vol 1.mokuro',
    'S/Sub/Vol 1.webp',
    'volume-data.json'
  ])('has no claim on %s', (path) => {
    expect(pageFolderUsing(path, files('S/Vol 1.cbz', 'S/Vol 2.cbz'), folders)).toBeNull();
  });

  it('tells a primary from a layer by the volumes of the folder', () => {
    const path = 'S/Vol 1.5.mokuro';
    expect(pageFolderUsing(path, files(path), folders)?.path).toBe('S/Vol 1');
    expect(pageFolderUsing(path, files(path, 'S/Vol 1.5.cbz'), folders)).toBeNull();
    expect(pageFolderUsing(path, files(path, 'S/Vol 1.cbz'), [folder('S/Vol 1.5')])?.path).toBe(
      'S/Vol 1.5'
    );
  });

  it('compares unicode forms', () => {
    const composed = 'S/ポケ 1';
    expect(
      pageFolderUsing(`${composed.normalize('NFD')}.mokuro`, [], [folder(composed)])
    ).not.toBeNull();
  });
});

describe('pageFolderHarmedByUpload', () => {
  const folders = [folder('S/Vol 1')];

  it('refuses a new text or cover while the volume has no archive', () => {
    for (const path of ['S/Vol 1.mokuro', 'S/Vol 1.webp']) {
      expect(pageFolderHarmedByUpload(path, [], folders)?.path).toBe('S/Vol 1');
    }
  });

  it('lets another volume send its text before its archive, but never over a listed layer', () => {
    const path = 'S/Vol 1.5.mokuro';
    expect(pageFolderHarmedByUpload(path, [], folders)).toBeNull();
    expect(pageFolderHarmedByUpload(path, files(path), folders)?.path).toBe('S/Vol 1');
    expect(pageFolderHarmedByUpload(path, files(`${path}.gz`), folders)?.path).toBe('S/Vol 1');
  });

  it('lets a missing sidecar through beside the archive', () => {
    const listed = files('S/Vol 1.cbz', 'S/Vol 1.gcv.mokuro');
    expect(pageFolderHarmedByUpload('S/Vol 1.mokuro', listed, folders)).toBeNull();
    expect(pageFolderHarmedByUpload('S/Vol 1.webp', listed, folders)).toBeNull();
  });

  it('refuses to replace or hide what is listed', () => {
    const listed = files('S/Vol 1.cbz', 'S/Vol 1.mokuro.gz', 'S/Vol 1.jpg');
    expect(pageFolderHarmedByUpload('S/Vol 1.mokuro', listed, folders)).not.toBeNull();
    expect(pageFolderHarmedByUpload('S/Vol 1.webp', listed, folders)).not.toBeNull();
  });

  it('refuses a file inside the folder, and lets the archive and series.json through', () => {
    const listed = files('S/Vol 1.cbz');
    expect(pageFolderHarmedByUpload('S/Vol 1/001.jpg', listed, folders)).not.toBeNull();
    expect(pageFolderHarmedByUpload('S/Vol 1.cbz', [], folders)).toBeNull();
    expect(pageFolderHarmedByUpload('S/series.json', [], folders)).toBeNull();
  });
});

describe('serverWouldTakeFromPageFolder', () => {
  const listed = files('S/Vol 1.cbz', 'S/Vol 2.cbz', 'S/Vol 1.5.mokuro', 'S/Vol 2.mokuro');

  it('is so for the archive of the same volume, and for one whose layer the text seems', () => {
    expect(serverWouldTakeFromPageFolder('S/Vol 1.cbz', listed, [folder('S/Vol 1')])).toBe(true);
    expect(serverWouldTakeFromPageFolder('S/Vol 1.cbz', listed, [folder('S/Vol 1.5')])).toBe(true);
  });

  it('is not so for any other archive', () => {
    expect(serverWouldTakeFromPageFolder('S/Vol 2.cbz', listed, [folder('S/Vol 1.5')])).toBe(false);
    expect(serverWouldTakeFromPageFolder('S/Vol 1.cbz', listed, [])).toBe(false);
  });
});

describe('pageFolderRefusal', () => {
  const provider = { name: 'WebDAV', type: 'webdav' } as const;

  it('names the provider and carries a code the UI can tell apart', () => {
    expect(pageFolderRefusal.deleteFolder(provider)).toMatchObject({
      message: 'This volume is a page folder. Delete it in WebDAV itself.',
      code: 'PAGE_FOLDER'
    });
    expect(pageFolderRefusal.notChecked(provider, 'deleted there')).toMatchObject({
      message: 'Could not check the folder in WebDAV. Nothing was deleted there.',
      code: 'LISTING_FAILED'
    });
  });
});
