import { getBasename, getParentPath } from './filesystem-paths';

/** Series and volume folders. A library can have more; those used last stay. */
const MAX_FOLDERS = 1000;
/** Page folders whose pages are kept: the open one, the next one, an install, an upload. */
const MAX_PAGE_FOLDERS = 4;

/**
 * Handles found below one picked folder, by path. On Android every lookup by name reads the
 * whole folder it is in, and one of a folder everything below that too; a kept handle costs
 * nothing. A handle can be stale: another program moves, deletes and replaces.
 */
export class KeptHandles {
  private readonly folders = new Map<string, FileSystemDirectoryHandle>();
  /** By page folder, then by the page's path. */
  private readonly pages = new Map<string, Map<string, FileSystemFileHandle>>();

  constructor(private readonly root: FileSystemDirectoryHandle) {}

  keepFolder(path: string, folder: FileSystemDirectoryHandle): void {
    putLast(this.folders, path, folder, MAX_FOLDERS);
  }

  keepPages(folder: string, pages: Map<string, FileSystemFileHandle>): void {
    putLast(this.pages, folder, pages, MAX_PAGE_FOLDERS);
  }

  /** Looked up from the nearest folder that is kept. `onStep`: the disk answered. */
  async folderAt(path: string, onStep?: () => void): Promise<FileSystemDirectoryHandle> {
    if (!path) return this.root;
    let folder = this.folders.get(path);
    if (!folder) {
      const parent = await this.folderAt(getParentPath(path), onStep);
      folder = await parent.getDirectoryHandle(getBasename(path));
      onStep?.();
    }
    this.keepFolder(path, folder);
    return folder;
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

  /** Is anything kept that {@link fileAt}, {@link folderAt} or {@link pageAt} would go by? */
  leadsTo(path: string): boolean {
    for (let at = path; at; at = getParentPath(at)) if (this.folders.has(at)) return true;
    return [...this.pages.values()].some((pages) => pages.has(path));
  }

  /** `path` changed: what is below it and what leads to it is looked up again. */
  forget(path: string): void {
    for (const folder of [...this.folders.keys()]) {
      if (isIn(path, folder) || isIn(folder, path)) this.folders.delete(folder);
    }
    for (const [folder, pages] of [...this.pages]) {
      if (isIn(folder, path)) this.pages.delete(folder);
      else pages.delete(path);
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
