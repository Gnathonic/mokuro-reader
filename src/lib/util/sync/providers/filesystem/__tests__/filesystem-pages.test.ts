import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: false }));

import { FilesystemProvider } from '../filesystem-provider';
import type { PageFolder } from '../../../provider-interface';
import { PAGE_FOLDER_VECTORS } from '../../../__fixtures__/page-folder-vectors';

const named = (name: string, message = name) => Object.assign(new Error(message), { name });

class FakeFile {
  readonly kind = 'file' as const;
  readonly getFile = vi.fn(async () => {
    const file = new File([this.bytes as BlobPart], this.name, { lastModified: 1_700_000_000_000 });
    this.handedOut = file;
    return file;
  });
  handedOut?: File;
  constructor(
    readonly name: string,
    readonly bytes: Uint8Array
  ) {}
}

class FakeDir {
  readonly kind = 'directory' as const;
  readonly children = new Map<string, FakeDir | FakeFile>();
  readonly values = vi.fn(() => this.entries());
  constructor(readonly name: string) {}
  private async *entries() {
    yield* this.children.values();
  }
  async getDirectoryHandle(name: string) {
    const child = this.children.get(name);
    if (!child) throw named('NotFoundError');
    if (child.kind !== 'directory') throw named('TypeMismatchError');
    return child;
  }
  async getFileHandle(name: string) {
    const child = this.children.get(name);
    if (!child) throw named('NotFoundError');
    if (child.kind !== 'file') throw named('TypeMismatchError');
    return child;
  }
  folder(path: string): FakeDir {
    let dir: FakeDir = this; // eslint-disable-line @typescript-eslint/no-this-alias
    for (const name of path.split('/')) {
      if (!dir.children.has(name)) dir.children.set(name, new FakeDir(name));
      dir = dir.children.get(name) as FakeDir;
    }
    return dir;
  }
  put(path: string, bytes: Uint8Array = new Uint8Array([1])): FakeFile {
    const cut = path.lastIndexOf('/');
    const name = path.slice(cut + 1);
    const file = new FakeFile(name, bytes);
    (cut < 0 ? this : this.folder(path.slice(0, cut))).children.set(name, file);
    return file;
  }
  everything(): (FakeDir | FakeFile)[] {
    return [...this.children.values()].flatMap((child) =>
      child.kind === 'file' ? [child] : [child, ...child.everything()]
    );
  }
}

function library(files: string[], emptyFolders: string[] = []) {
  const root = new FakeDir('');
  for (const file of files) root.put(file);
  for (const folder of emptyFolders) root.folder(folder);
  const provider = new FilesystemProvider();
  Object.assign(provider, { rootHandle: root });
  const opened = () =>
    root.everything().filter((e) => e.kind === 'file' && e.getFile.mock.calls.length > 0).length;
  const read = () =>
    root
      .everything()
      .filter((e) => e.kind === 'directory')
      .reduce((sum, dir) => sum + (dir as FakeDir).values.mock.calls.length, 0) +
    root.values.mock.calls.length;
  return { root, provider, opened, read };
}

const pathsOf = (items: { path: string }[]) => items.map(({ path }) => path).sort();
const folder = (path: string): PageFolder => ({ provider: 'filesystem', folderId: path, path });

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6], 24);
  return bytes;
}

describe('listLibrary', () => {
  it.each(PAGE_FOLDER_VECTORS)('$name', async ({ files, emptyFolders, pages }) => {
    const { provider } = library(files, emptyFolders);
    const listing = await provider.listLibrary();
    expect(pathsOf(listing.pageFolders)).toEqual([...pages].sort());
    // The files are the ordinary listing without the images of page folders.
    const inPages = (path: string) =>
      pages.some((p) => path.startsWith(`${p}/`)) && /\.(jpg|png|avif)$/.test(path);
    expect(pathsOf(listing.files)).toEqual(
      pathsOf(await provider.listCloudVolumes()).filter((path) => !inPages(path))
    );
  });

  it('says what listCloudVolumes says of a library of archives, folders of archives included', async () => {
    const { provider } = library([
      'volume-data.json',
      'history/dev/events.jsonl',
      'S/Vol 1.cbz',
      'S/Vol 1.mokuro',
      'S/loose.jpg',
      'S/Box/Vol 2.cbz',
      'S/Box/Vol 2.webp',
      'S/Notes/readme.txt'
    ]);
    const listing = await provider.listLibrary();
    expect(listing).toEqual({ files: await provider.listCloudVolumes(), pageFolders: [] });
  });

  it('opens no page, and reads each folder once', async () => {
    const files: string[] = [];
    for (let v = 0; v < 10; v++) {
      files.push(`S/Vol ${v}.mokuro`);
      for (let p = 0; p < 50; p++) files.push(`S/Vol ${v}/${p}.jpg`);
    }
    const { provider, opened, read } = library(files);
    const listing = await provider.listLibrary();
    expect(listing.pageFolders).toHaveLength(10);
    expect(opened()).toBe(10);
    expect(read()).toBe(12);
  });

  it('marks a folder without a page, and gives no date it did not read', async () => {
    const { provider } = library(['S/Vol 1.mokuro'], ['S/Vol 1']);
    const listing = await provider.listLibrary();
    expect(listing.pageFolders).toEqual([{ ...folder('S/Vol 1'), empty: true }]);
  });
});

describe('listSeriesFolder and listRoot', () => {
  it('lists one series folder, and names what nobody was told about', async () => {
    const { provider } = library(
      [
        'S/Vol 1/1.jpg',
        'S/Vol 2.cbz',
        'S/Box/a.cbz',
        'S/Notes/a.txt',
        'S/@eaDir/x',
        'T/Vol 1/1.jpg'
      ],
      ['S/Empty']
    );
    const listing = await provider.listSeriesFolder('S');
    expect(pathsOf(listing.files)).toEqual(['S/Box/a.cbz', 'S/Vol 2.cbz']);
    expect(pathsOf(listing.pageFolders)).toEqual(['S/Vol 1']);
    expect(listing.otherFolders).toEqual(['Notes']);
  });

  it('a series that is not there is empty; a title with a slash is a deeper folder', async () => {
    const { provider } = library(['A/B/v.cbz', 'A/B/more/x.txt']);
    const nothing = { files: [], pageFolders: [], otherFolders: [] };
    expect(await provider.listSeriesFolder('Nope')).toEqual(nothing);
    const listing = await provider.listSeriesFolder('A/B');
    expect(pathsOf(listing.files)).toEqual(['A/B/v.cbz']);
    expect(listing.otherFolders).toEqual(['more']);
  });

  it('rejects when the folder cannot be read', async () => {
    const { provider, root } = library(['S/v.cbz']);
    root.folder('S').values.mockImplementation(() => {
      throw named('NotAllowedError');
    });
    await expect(provider.listSeriesFolder('S')).rejects.toMatchObject({ isAuthError: true });
  });

  it('lists the root without reading a series folder', async () => {
    const { provider, read } = library(['volume-data.json', 'notes.txt', 'S/v.cbz', 'T/v.cbz']);
    const root = await provider.listRoot();
    expect(pathsOf(root.files)).toEqual(['volume-data.json']);
    expect(root.folders.sort()).toEqual(['S', 'T']);
    expect(read()).toBe(1);
  });
});

describe('pages', () => {
  it('lists the pages in reading order, with their pixels', async () => {
    const { provider, root } = library(['S/V/10.png', 'S/V/a/1.png', 'S/V/x.txt', 'S/V/.h.png']);
    root.put('S/V/2.png', png(1200, 1800));
    const pages = await provider.pages.listPages(folder('S/V'));
    expect(pages.map(({ name }) => name)).toEqual(['2.png', '10.png', 'a/1.png']);
    expect(pages[0]).toEqual({
      name: '2.png',
      id: 'S/V/2.png',
      size: 40,
      modifiedTime: new Date(1_700_000_000_000).toISOString(),
      width: 1200,
      height: 1800
    });
    expect(pages[1]).not.toHaveProperty('width');
  });

  it('hands out the file itself', async () => {
    const { provider, root } = library([]);
    const file = root.put('S/V/a/1.png');
    const [page] = await provider.pages.listPages(folder('S/V'));
    expect(await provider.pages.readPage(folder('S/V'), page)).toBe(file.handedOut);
  });

  it('refuses a folder of archives', async () => {
    const { provider } = library(['S/V/1.png', 'S/V/deep/a.cbz']);
    await expect(provider.pages.listPages(folder('S/V'))).rejects.toMatchObject({
      reason: 'nested'
    });
  });

  it('tells a missing page from a lost permission and a broken disk', async () => {
    const { provider, root } = library(['S/V/1.png']);
    const file = root.folder('S/V').children.get('1.png') as FakeFile;
    const [page] = await provider.pages.listPages(folder('S/V'));
    const read = (id = page.id) => provider.pages.readPage(folder('S/V'), { ...page, id });

    await expect(read('S/V/2.png')).rejects.toMatchObject({ reason: 'gone' });
    await expect(provider.pages.listPages(folder('S/W'))).rejects.toMatchObject({ reason: 'gone' });
    file.getFile.mockRejectedValueOnce(named('NotReadableError'));
    await expect(read()).rejects.toMatchObject({ reason: 'server' });
    file.getFile.mockRejectedValueOnce(named('NotAllowedError'));
    await expect(read()).rejects.toMatchObject({ reason: 'sign-in' });
    expect(provider.isAuthenticated()).toBe(false);
    await expect(read()).rejects.toMatchObject({ reason: 'sign-in' });
  });

  it('ends at once when aborted', async () => {
    const { provider, root } = library(['S/V/1.png']);
    const [page] = await provider.pages.listPages(folder('S/V'));
    const file = root.folder('S/V').children.get('1.png') as FakeFile;
    file.getFile.mockImplementationOnce(() => new Promise(() => {}));
    const control = new AbortController();
    const reading = provider.pages.readPage(folder('S/V'), page, { signal: control.signal });
    control.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      provider.pages.listPages(folder('S/V'), { signal: control.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
