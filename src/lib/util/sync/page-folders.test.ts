import { describe, expect, it } from 'vitest';
import { PAGE_FOLDER_VECTORS, type PageFolderVector } from './__fixtures__/page-folder-vectors';
import {
  MAX_PAGES,
  addPageFolder,
  evidenceBeside,
  evidenceInside,
  groupPageFolders,
  isOtherFolder,
  isPageFolderCandidate,
  pagesOf,
  recogniseFolder,
  recogniseTree,
  removePageFolder,
  samePageFolders,
  storedVerdict,
  volumeNamesOf,
  withoutPageImages,
  type FolderEvidence
} from './page-folders';
import type { PageFile, PageFolder } from './provider-interface';

/** Which parts of the evidence a provider has before it looks. */
const PROVIDERS: Record<string, (inside: Partial<FolderEvidence>) => Partial<FolderEvidence>> = {
  'Google Drive': ({ archiveInside, bookInside }) => ({ archiveInside, bookInside }),
  'OneDrive, WebDAV shallow': () => ({}),
  'Local Folder': (inside) => inside
};

function recogniseWithLooks(vector: PageFolderVector, kind: string) {
  const folders = new Set(vector.emptyFolders ?? []);
  for (const file of vector.files) folders.add(file.split('/').slice(0, 2).join('/'));
  const out = { pages: [] as string[], nested: [] as string[], looks: [] as string[] };
  for (const folder of folders) {
    if (!isPageFolderCandidate(folder) || vector.files.includes(folder)) continue;
    const [series, name] = folder.split('/');
    const siblings = vector.files.filter((f) => f.split('/').length === 2);
    const beside = evidenceBeside(
      name,
      volumeNamesOf(siblings.filter((f) => f.startsWith(`${series}/`)).map((f) => f.split('/')[1]))
    );
    const inside = evidenceInside(
      vector.files.filter((f) => f.startsWith(`${folder}/`)).map((f) => f.slice(folder.length + 1))
    );
    let verdict = recogniseFolder({ ...PROVIDERS[kind](inside), ...beside });
    if (verdict === 'look') {
      out.looks.push(folder);
      verdict = recogniseFolder({ ...inside, ...beside });
    }
    if (verdict === 'pages' || verdict === 'nested') out[verdict].push(folder);
  }
  return { pages: out.pages.sort(), nested: out.nested.sort(), looks: out.looks };
}

describe.each(PAGE_FOLDER_VECTORS)('recognition: $name', (vector) => {
  it('on a provider that holds the whole tree (MEGA, WebDAV deep)', () => {
    const verdicts = [...recogniseTree(vector.files, vector.emptyFolders ?? [])];
    const of = (verdict: string) => verdicts.filter(([, v]) => v === verdict).map(([f]) => f);
    expect(of('pages').sort()).toEqual([...vector.pages].sort());
    expect(of('nested').sort()).toEqual([...vector.nested].sort());
  });

  it.each(Object.keys(PROVIDERS))('on %s', (kind) => {
    const { pages, nested } = recogniseWithLooks(vector, kind);
    const expected = (kind === 'OneDrive, WebDAV shallow' && vector.untilOpened) || vector;
    expect(pages).toEqual([...expected.pages].sort());
    expect(nested).toEqual([...expected.nested].sort());
  });
});

describe('recogniseFolder', () => {
  const name = 'Vol 1';

  it('asks nothing about a dotted name without a .mokuro, nor about junk', () => {
    expect(recogniseFolder({ name: '.thumbs', mokuroBeside: false })).toBe('hidden');
    expect(recogniseFolder({ name: '.hack 01', mokuroBeside: true })).toBe('pages');
    expect(isPageFolderCandidate('S/.hack 01')).toBe(true);
    expect(isPageFolderCandidate('S/@eaDir')).toBe(false);
  });

  it('beside an archive the .mokuro says nothing of the folder: what is in it does', () => {
    const beside = { name, mokuroBeside: true, archiveBeside: true };
    expect(recogniseFolder(beside)).toBe('look');
    // Google Drive sees everything in it but the images.
    expect(recogniseFolder({ ...beside, archiveInside: false, bookInside: true })).toBe('look');
    expect(recogniseFolder({ ...beside, imageInside: false })).toBe('hidden');
    expect(recogniseFolder({ ...beside, bookInside: true, imageInside: false })).toBe('hidden');
    expect(recogniseFolder({ ...beside, imageInside: true })).toBe('pages');
    expect(recogniseFolder({ ...beside, bookInside: true, imageInside: true })).toBe('pages');
    expect(recogniseFolder({ ...beside, stored: 'pages' })).toBe('pages');
    // Without the archive it is an upload that has just begun.
    expect(recogniseFolder({ name, mokuroBeside: true, imageInside: false })).toBe('pages');
  });

  it('knows a folder of books without a look, unless a .mokuro is beside it', () => {
    expect(recogniseFolder({ name, mokuroBeside: false, bookInside: true })).toBe('nested');
    expect(recogniseFolder({ name, mokuroBeside: true, bookInside: true })).toBe('pages');
  });

  it('asks nothing for a folder with a .mokuro beside it', () => {
    const vector = PAGE_FOLDER_VECTORS[0];
    for (const kind of Object.keys(PROVIDERS)) {
      expect(recogniseWithLooks(vector, kind).looks).toEqual([]);
    }
  });

  it('lets a stored verdict spare the look', () => {
    expect(recogniseFolder({ name, mokuroBeside: false, stored: 'pages' })).toBe('pages');
    expect(recogniseFolder({ name, mokuroBeside: false, stored: 'nested' })).toBe('nested');
    expect(recogniseFolder({ name, mokuroBeside: false })).toBe('look');
  });

  it('lets a stored `nested` overrule the .mokuro beside, until a whole tree knows better', () => {
    expect(recogniseFolder({ name, mokuroBeside: true, stored: 'nested' })).toBe('nested');
    expect(
      recogniseFolder({ name, mokuroBeside: true, stored: 'nested', archiveInside: false })
    ).toBe('pages');
  });

  it('believes an archive it sees over a stored `pages`', () => {
    expect(
      recogniseFolder({ name, mokuroBeside: true, stored: 'pages', archiveInside: true })
    ).toBe('nested');
  });
});

describe('storedVerdict', () => {
  const row = { stamp: 'a', verdict: 'pages' as const };
  it('holds while the stamp stands still', () => {
    expect(storedVerdict(row, 'a')).toBe('pages');
    expect(storedVerdict(row, 'b')).toBeUndefined();
    expect(storedVerdict(undefined, 'a')).toBeUndefined();
  });
  it('is ignored when the user looks again', () => {
    expect(storedVerdict(row, 'a', true)).toBeUndefined();
  });
});

describe('withoutPageImages', () => {
  it('drops the images inside page folders and nothing else', () => {
    const files = [
      'S/Vol 1.webp',
      'S/loose.jpg',
      'S/Vol 1/001.jpg',
      'S/Vol 1/ch1/002.webp',
      'S/Vol 1/@eaDir/003.jpg',
      'S/Extras/a.cbz',
      'S/Extras/a.jpg'
    ].map((path) => ({ path }));
    expect(withoutPageImages(files, new Set(['S/Vol 1'])).map((f) => f.path)).toEqual([
      'S/Vol 1.webp',
      'S/loose.jpg',
      'S/Extras/a.cbz',
      'S/Extras/a.jpg'
    ]);
  });

  it('hands back the very same list when there are no page folders', () => {
    const files = [{ path: 'S/Extras/a.jpg' }];
    expect(withoutPageImages(files, new Set())).toBe(files);
  });
});

describe('pagesOf', () => {
  const page = (name: string, extra: Partial<PageFile> = {}): PageFile => ({
    name,
    id: name,
    size: 1,
    ...extra
  });

  it('keeps pages only, in natural order, and never resolves a path', () => {
    const names = [
      '10.jpg',
      '2.jpg',
      'ch2/1.png',
      '../secret.jpg',
      'a//b.jpg',
      '/1.jpg',
      '._2.jpg',
      '_ocr/1.jpg',
      'a/b/c/d/1.jpg',
      'notes.txt',
      'info.json'
    ];
    expect(pagesOf(names.map((n) => page(n))).map((p) => p.name)).toEqual([
      '2.jpg',
      '10.jpg',
      'ch2/1.png'
    ]);
  });

  it('takes the newer of two files of one name, then the smaller id', () => {
    const pages = pagesOf([
      page('1.jpg', { id: 'old', modifiedTime: '2026-01-01T00:00:00Z' }),
      page('1.jpg', { id: 'new', modifiedTime: '2026-02-01T00:00:00Z' }),
      page('2.jpg', { id: 'b' }),
      page('2.jpg', { id: 'a' })
    ]);
    expect(pages.map((p) => p.id)).toEqual(['new', 'a']);
  });

  it('stops at the page limit', () => {
    const many = Array.from({ length: MAX_PAGES + 5 }, (_, i) => page(`${i}.jpg`));
    expect(pagesOf(many)).toHaveLength(MAX_PAGES);
  });
});

describe('page folder maps', () => {
  const folder = (path: string, folderId: string, modifiedTime?: string): PageFolder => ({
    provider: 'mega',
    folderId,
    path,
    modifiedTime
  });
  const old = folder('S/Vol 1', 'z', '2026-01-01T00:00:00Z');
  const recent = folder('S/Vol 1', 'y', '2026-02-01T00:00:00Z');

  it('uses the newest of two folders of one path, then the smaller id', () => {
    expect(groupPageFolders([recent, old]).get('S')).toEqual([recent]);
    expect(groupPageFolders([old, recent]).get('S')).toEqual([recent]);
    const [a, b] = [folder('S/V', 'a'), folder('S/V', 'b')];
    expect(groupPageFolders([b, a]).get('S')).toEqual([a]);
  });

  it('adds in place, replaces its own older record, and leaves a newer other one', () => {
    const map = groupPageFolders([recent, folder('S/Vol 2', 'v2')]);
    expect(addPageFolder(map, old)).toBe(map);
    const again = { ...recent, stamp: 'moved' };
    expect(addPageFolder(map, again).get('S')).toEqual([again, folder('S/Vol 2', 'v2')]);
    expect(map.get('S')).toEqual([recent, folder('S/Vol 2', 'v2')]);
  });

  it('removes by path, and hands back the same map for a stranger', () => {
    const map = groupPageFolders([recent]);
    expect(removePageFolder(map, 'S/Vol 9')).toBe(map);
    expect(removePageFolder(map, 'S/Vol 1').size).toBe(0);
  });

  it('prefers the folder with pages to a newer empty twin, whatever the order', () => {
    const empty = { ...recent, empty: true as const };
    expect(groupPageFolders([old, empty]).get('S')).toEqual([old]);
    expect(groupPageFolders([empty, old]).get('S')).toEqual([old]);
    expect(addPageFolder(groupPageFolders([old]), empty).get('S')).toEqual([old]);
    expect(addPageFolder(groupPageFolders([empty]), old).get('S')).toEqual([old]);
    expect(groupPageFolders([empty]).get('S')).toEqual([empty]);
    expect(samePageFolders(groupPageFolders([empty]), groupPageFolders([recent]))).toBe(false);
  });

  it('judged by id, a twin of archives does not hide the folder of pages', () => {
    const beside = evidenceBeside('Vol 1', volumeNamesOf([]));
    const twins = [
      { folder: old, inside: ['001.jpg', '002.jpg'] },
      { folder: recent, inside: ['a.cbz'] }
    ];
    const verdicts = twins.map(({ inside }) =>
      recogniseFolder({ ...evidenceInside(inside), ...beside })
    );
    expect(verdicts).toEqual(['pages', 'nested']);
  });

  it('compares contents, not order', () => {
    const two = folder('S/Vol 2', 'v2');
    expect(samePageFolders(groupPageFolders([old, two]), groupPageFolders([two, old]))).toBe(true);
    expect(samePageFolders(groupPageFolders([old]), groupPageFolders([recent]))).toBe(false);
    expect(samePageFolders(groupPageFolders([old]), groupPageFolders([]))).toBe(false);
  });
});

describe('isOtherFolder: what a series delete must not take with it', () => {
  it('is a folder with a file the listing does not account for', () => {
    expect(isOtherFolder('Notes', ['readme.txt'], 'hidden')).toBe(true);
    expect(isOtherFolder('Books', ['a.pdf', 'a.jpg'], 'nested')).toBe(true);
    // Nobody looked inside, and nothing says it is a folder of archives.
    expect(isOtherFolder('Unknown', undefined, 'hidden')).toBe(true);
  });

  it('is not a page folder, a folder of archives, an empty one, or junk', () => {
    expect(isOtherFolder('Vol 1', ['001.jpg'], 'pages')).toBe(false);
    expect(isOtherFolder('Box', ['a.cbz', 'a.jpg'], 'nested')).toBe(false);
    expect(isOtherFolder('Box', undefined, 'nested')).toBe(false);
    expect(isOtherFolder('Empty', [], 'hidden')).toBe(false);
    expect(isOtherFolder('OnlyJunk', ['@eaDir/x.jpg', '.DS_Store'], 'hidden')).toBe(false);
    for (const junk of ['@eaDir', '_ocr', '.trash', '__MACOSX']) {
      expect(isOtherFolder(junk, ['x.json'], 'hidden')).toBe(false);
    }
  });

  it('is a folder whose name only looks hidden: ".hack 02" without its .mokuro', () => {
    expect(isOtherFolder('.hack 02', ['001.jpg'], 'hidden')).toBe(true);
    expect(isOtherFolder('@Home', ['ch1/001.jpg'], 'hidden')).toBe(true);
    expect(isOtherFolder('.hack 02', undefined, 'hidden')).toBe(true);
    expect(isOtherFolder('Raw', ['.old/001.jpg'], 'hidden')).toBe(true);
    expect(isOtherFolder('Raw', ['.001.jpg'], 'hidden')).toBe(true);
    // What a Mac leaves beside every file on a foreign disk.
    expect(isOtherFolder('Raw', ['._001.jpg'], 'hidden')).toBe(false);
  });
});
