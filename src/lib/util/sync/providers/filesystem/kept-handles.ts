import { getBasename, getParentPath } from './filesystem-paths';

/** A library can have more; those used last stay. */
const MAX_SERIES = 3000;
const MAX_VOLUMES = 1000;
/** Page folders whose pages are kept: the open one, the next one, an install, an upload. */
const MAX_PAGE_FOLDERS = 4;

/**
 * Handles found below one picked folder, by path. On Android every lookup by name reads the
 * whole folder it is in, and one of a folder everything below that too; a kept handle costs
 * nothing. A handle can be stale: another program moves, deletes and replaces.
 */
export class KeptHandles {
  private readonly series = new Map<string, FileSystemDirectoryHandle>();
  /** And deeper ones. Apart, or a large library's would push out the series, which lead to them. */
  private readonly volumes = new Map<string, FileSystemDirectoryHandle>();
  /** By page folder, then by the page's path. */
  private readonly pages = new Map<string, Map<string, FileSystemFileHandle>>();
  /** Folders being looked up: an open asks for the names and for the first page at the same time. */
  private readonly lookups = new Map<string, Promise<FileSystemDirectoryHandle>>();

  constructor(private readonly root: FileSystemDirectoryHandle) {}

  keepFolder(path: string, folder: FileSystemDirectoryHandle): void {
    const most = path.includes('/') ? MAX_VOLUMES : MAX_SERIES;
    putLast(this.foldersLike(path), path, folder, most);
  }

  keepPages(folder: string, pages: Map<string, FileSystemFileHandle>): void {
    putLast(this.pages, folder, pages, MAX_PAGE_FOLDERS);
  }

  /** Looked up from the nearest folder that is kept. `onStep`: the disk answered. */
  async folderAt(path: string, onStep?: () => void): Promise<FileSystemDirectoryHandle> {
    if (!path) return this.root;
    let folder = this.foldersLike(path).get(path);
    if (!folder) {
      let lookup = this.lookups.get(path);
      if (!lookup) this.lookups.set(path, (lookup = this.lookUp(path, onStep)));
      try {
        folder = await lookup;
      } finally {
        if (this.lookups.get(path) === lookup) this.lookups.delete(path);
      }
      onStep?.();
    }
    this.keepFolder(path, folder);
    return folder;
  }

  private async lookUp(path: string, onStep?: () => void): Promise<FileSystemDirectoryHandle> {
    const parent = await this.folderAt(getParentPath(path), onStep);
    return parent.getDirectoryHandle(getBasename(path));
  }

  async fileAt(path: string, onStep?: () => void): Promise<FileSystemFileHandle> {
    const parent = await this.folderAt(getParentPath(path), onStep);
    const file = await parent.getFileHandle(getBasename(path));
    onStep?.();
    return file;
  }

  async pageAt(folder: string, path: string, onStep?: () => void): Promise<FileSystemFileHandle> {
    const pages = this.pages.get(folder) ?? new Map<string, FileSystemFileHandle>();
    this.keepPages(folder, pages);
    let page = pages.get(path);
    if (!page) pages.set(path, (page = await this.fileAt(path, onStep)));
    return page;
  }

  private foldersLike(path: string) {
    return path.includes('/') ? this.volumes : this.series;
  }

  /** Is anything kept that {@link fileAt}, {@link folderAt} or {@link pageAt} would go by? */
  leadsTo(path: string): boolean {
    for (let at = path; at; at = getParentPath(at)) if (this.foldersLike(at).has(at)) return true;
    return [...this.pages.values()].some((pages) => pages.has(path));
  }

  /** `path` was changed by us: it and what is below it. The folder it is in is still that one. */
  forget(path: string): void {
    for (const folders of [this.series, this.volumes]) {
      for (const folder of [...folders.keys()]) if (isIn(folder, path)) folders.delete(folder);
    }
    // One that began before says nothing of what is there now.
    for (const folder of [...this.lookups.keys()]) {
      if (isIn(folder, path)) this.lookups.delete(folder);
    }
    for (const [folder, pages] of [...this.pages]) {
      if (isIn(folder, path)) this.pages.delete(folder);
      else pages.delete(path);
    }
  }

  /** What was kept did not lead to `path`: nothing of the way there may do so again. */
  forgetWayTo(path: string): void {
    this.forget(path);
    for (let at = getParentPath(path); at; at = getParentPath(at)) {
      this.foldersLike(at).delete(at);
      this.lookups.delete(at);
    }
  }
}

const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** The entry becomes the last one, and what was not used for longest goes. */
function putLast<T>(map: Map<string, T>, key: string, value: T, most: number): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= most) return;
    map.delete(oldest);
  }
}
