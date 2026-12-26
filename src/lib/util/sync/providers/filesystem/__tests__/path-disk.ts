/**
 * A folder as Chromium hands it out: a handle is a path, and finds whatever lies there when it
 * is used. So a file that another program replaced is read anew, and one it deleted is not found.
 * `calls` notes every call that would reach the disk, as `<call> <path>`.
 */
const named = (name: string) => Object.assign(new Error(name), { name });

export class PathDisk {
  readonly files = new Map<string, { bytes: Uint8Array; date: number }>();
  calls: string[] = [];
  /** The user took the permission back. */
  refused = false;
  /** The whole library went: unplugged, or deleted. */
  gone = false;
  /** The next `getFile` of this path fails with that name. */
  readonly failures = new Map<string, string>();
  /** Runs in every call, before it answers. */
  meanwhile: ((call: string) => void | Promise<void>) | undefined;
  private clock = 1_700_000_000_000;

  constructor(paths: string[] = []) {
    for (const path of paths) this.put(path);
  }

  put(path: string, bytes: Uint8Array | string = path): void {
    const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    this.files.set(path, { bytes: body, date: (this.clock += 1000) });
  }

  /** Another program moves a file, or a folder with all that is in it; no `to` deletes it. */
  move(from: string, to?: string): void {
    for (const [path, file] of [...this.files]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      this.files.delete(path);
      if (to !== undefined) this.files.set(to + path.slice(from.length), file);
    }
  }

  /** The calls since the last time, and none of them again. */
  taken(): string[] {
    return this.calls.splice(0);
  }

  root(name = 'Manga'): FileSystemDirectoryHandle {
    return this.folder('', name) as unknown as FileSystemDirectoryHandle;
  }

  private async call(call: string): Promise<void> {
    this.calls.push(call);
    await this.meanwhile?.(call);
    if (this.refused) throw named('NotAllowedError');
  }

  private isFolder(path: string): boolean {
    if (this.gone) return false;
    return path === '' || [...this.files.keys()].some((file) => file.startsWith(`${path}/`));
  }

  private folder(path: string, name = path.split('/').at(-1)!) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const disk = this;
    const under = path ? `${path}/` : '';
    return {
      kind: 'directory' as const,
      name,
      async getDirectoryHandle(child: string, options?: { create?: boolean }) {
        await disk.call(`folder ${under}${child}`);
        if (!options?.create && !disk.isFolder(under + child)) throw named('NotFoundError');
        return disk.folder(under + child);
      },
      async getFileHandle(child: string, options?: { create?: boolean }) {
        await disk.call(`file ${under}${child}`);
        if (disk.isFolder(under + child)) throw named('TypeMismatchError');
        if (!disk.files.has(under + child)) {
          if (!options?.create) throw named('NotFoundError');
          disk.put(under + child, '');
        }
        return disk.file(under + child);
      },
      async removeEntry(child: string) {
        await disk.call(`remove ${under}${child}`);
        disk.move(under + child);
      },
      async *values() {
        await disk.call(`list ${path || '/'}`);
        if (!disk.isFolder(path)) throw named('NotFoundError');
        const seen = new Set<string>();
        for (const file of [...disk.files.keys()]) {
          if (!file.startsWith(under)) continue;
          const [child, ...rest] = file.slice(under.length).split('/');
          if (seen.has(child)) continue;
          seen.add(child);
          yield rest.length > 0 ? disk.folder(under + child) : disk.file(under + child);
        }
      }
    };
  }

  private file(path: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const disk = this;
    const name = path.split('/').at(-1)!;
    return {
      kind: 'file' as const,
      name,
      async getFile() {
        await disk.call(`getFile ${path}`);
        const failure = disk.failures.get(path);
        if (failure) {
          disk.failures.delete(path);
          throw named(failure);
        }
        const file = disk.gone ? undefined : disk.files.get(path);
        if (!file) throw named('NotFoundError');
        const found = new File([file.bytes as BlobPart], name, { lastModified: file.date });
        const arrayBuffer = found.arrayBuffer.bind(found);
        found.arrayBuffer = () => disk.call(`bytes ${path}`).then(arrayBuffer);
        return found;
      },
      async createWritable() {
        const parts: BlobPart[] = [];
        return {
          write: async (part: BlobPart) => void parts.push(part),
          close: async () => disk.put(path, new Uint8Array(await new Blob(parts).arrayBuffer()))
        };
      }
    };
  }
}
