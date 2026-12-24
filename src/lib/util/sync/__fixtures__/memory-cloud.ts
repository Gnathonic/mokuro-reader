/**
 * A cloud in memory for the tests of the page-folder rules: a tree of files
 * behind the `SyncProvider` interface, which writes down every call. What it
 * lists comes from the shared recognition, so it cannot disagree with the
 * providers about what a page folder is.
 */
import { expect } from 'vitest';
import {
  evidenceInside,
  isOtherFolder,
  recogniseTree,
  withoutPageImages
} from '#lib/util/sync/page-folders.js';
import { ProviderError } from '#lib/util/sync/provider-interface.js';
import type {
  CloudFileMetadata,
  LibraryListing,
  PageFolder,
  ProviderStatus,
  ProviderType,
  RootListing,
  SeriesListing,
  SyncProvider
} from '#lib/util/sync/provider-interface.js';
import { isSyncableFile } from '#lib/util/sync/syncable-file.js';

export interface StoredFile {
  id: string;
  path: string;
  modifiedTime: string;
  body: string;
}

/** The requests that list: what `docs/agents/streaming.md` counts per event. */
const LISTINGS = ['listLibrary', 'listCloudVolumes', 'listSeriesFolder', 'listRoot', 'listFolder'];
const READS = [...LISTINGS, 'download', 'listPages'];

export class MemoryCloud {
  readonly files = new Map<string, StoredFile>();
  /** `<op> <path>`, a rename as `rename <from> -> <to>`. */
  calls: string[] = [];
  /** Every listing request rejects, as it does offline. */
  offline = false;
  /** A server without ids (WebDAV, Local Folder) knows a file by its path alone. */
  idsArePaths = false;
  status: Partial<ProviderStatus> = {};
  private clock = Date.parse('2026-12-01T00:00:00.000Z');
  private nextId = 1;

  constructor(
    paths: string[] | Record<string, string>,
    readonly type: ProviderType = 'webdav',
    readonly name = 'WebDAV'
  ) {
    const entries = Array.isArray(paths)
      ? paths.map((p) => [p, ''] as const)
      : Object.entries(paths);
    for (const [path, body] of entries) this.put(path, body);
  }

  /** What another device or a file manager does: not one of the app's calls. */
  put(path: string, body = ''): StoredFile {
    this.clock += 1000;
    const held = this.files.get(path);
    const file = {
      id: held?.id ?? `id-${this.nextId++}`,
      path,
      modifiedTime: new Date(this.clock).toISOString(),
      body
    };
    this.files.set(path, file);
    return file;
  }

  /** A second file of one path, as Google Drive and MEGA can hold. The first is the older one. */
  putAgain(path: string, body = ''): StoredFile {
    const first = this.files.get(path)!;
    this.files.delete(path);
    this.files.set(`${path}#${first.id}`, first);
    return this.put(path, body);
  }

  remove(path: string): void {
    this.files.delete(path);
  }

  /** A file, or a folder with all in it. */
  move(from: string, to: string): void {
    for (const file of [...this.files.values()]) {
      if (file.path !== from && !file.path.startsWith(`${from}/`)) continue;
      this.files.delete(file.path);
      const path = to + file.path.slice(from.length);
      this.files.set(path, { ...file, path });
    }
  }

  paths(): string[] {
    return [...this.files.values()].map((file) => file.path).sort();
  }

  /** The calls that change the cloud. */
  writes(): string[] {
    return this.calls.filter((call) => !READS.includes(call.split(' ')[0]));
  }

  listings(): string[] {
    return this.calls.filter((call) => LISTINGS.includes(call.split(' ')[0]));
  }

  private meta(file: StoredFile): CloudFileMetadata {
    return {
      provider: this.type,
      fileId: this.idOf(file),
      path: file.path,
      modifiedTime: file.modifiedTime,
      size: file.body.length || 10
    };
  }

  private idOf(file: StoredFile): string {
    return this.idsArePaths ? file.path : file.id;
  }

  private byId(id: string): StoredFile | undefined {
    return [...this.files.values()].find((file) => this.idOf(file) === id);
  }

  private log(op: string, detail = ''): void {
    this.calls.push(detail ? `${op} ${detail}` : op);
  }

  private async listed<T>(op: string, detail: string, answer: () => T): Promise<T> {
    this.log(op, detail);
    if (this.offline) throw new ProviderError('offline', this.type, 'NETWORK', false, true);
    return answer();
  }

  private library(): LibraryListing {
    const all = [...this.files.values()];
    const folders = new Set(
      all.map((f) => f.path.split('/').slice(0, 2)).filter((p) => p.length === 2)
    );
    const verdicts = recogniseTree(
      all.map((f) => f.path),
      [...folders].map((p) => p.join('/')).filter((p) => !this.files.has(p))
    );
    const pages = [...verdicts].filter(([, verdict]) => verdict === 'pages').map(([p]) => p);
    return {
      files: withoutPageImages(
        all.filter((f) => isSyncableFile(f.path)).map((f) => this.meta(f)),
        new Set(pages)
      ),
      pageFolders: pages.map((path): PageFolder => ({
        provider: this.type,
        folderId: `folder:${path}`,
        path
      }))
    };
  }

  private series(series: string): SeriesListing {
    const under = (path: string) => path.startsWith(`${series}/`);
    const { files, pageFolders } = this.library();
    const own = pageFolders.filter((f) => under(f.path));
    const inside = new Map<string, string[]>();
    for (const path of this.files.keys()) {
      if (!under(path)) continue;
      const [name, ...rest] = path.slice(series.length + 1).split('/');
      if (rest.length > 0) inside.set(name, [...(inside.get(name) ?? []), rest.join('/')]);
    }
    const otherFolders = [...inside]
      .filter(([name, paths]) =>
        isOtherFolder(
          name,
          paths,
          own.some((f) => f.path === `${series}/${name}`)
            ? 'pages'
            : evidenceInside(paths).archiveInside
              ? 'nested'
              : 'hidden'
        )
      )
      .map(([name]) => name);
    return { files: files.filter((f) => under(f.path)), pageFolders: own, otherFolders };
  }

  private root(): RootListing {
    const folders = new Set<string>();
    for (const path of this.files.keys()) {
      if (path.includes('/')) folders.add(path.split('/')[0]);
    }
    return {
      files: this.library().files.filter((f) => !f.path.includes('/')),
      folders: [...folders]
    };
  }

  /** The provider the app sees. `without`: members an older or partial provider lacks. */
  provider(...without: (keyof SyncProvider)[]): SyncProvider {
    const provider = {
      type: this.type,
      name: this.name,
      isAuthenticated: () => true,
      getStatus: () => ({
        isAuthenticated: true,
        hasStoredCredentials: true,
        needsAttention: false,
        statusMessage: '',
        ...this.status
      }),
      listCloudVolumes: () => this.listed('listCloudVolumes', '', () => this.library().files),
      listLibrary: () => this.listed('listLibrary', '', () => this.library()),
      listSeriesFolder: (s: string) => this.listed('listSeriesFolder', s, () => this.series(s)),
      listFolder: (s: string) => this.listed('listFolder', s, () => this.series(s).files),
      listRoot: () => this.listed('listRoot', '', () => this.root()),
      uploadFile: async (path: string, blob: Blob) => {
        this.log('upload', path);
        const file = this.put(path, await blob.text());
        return {
          fileId: this.idOf(file),
          modifiedTime: file.modifiedTime,
          size: file.body.length || 10
        };
      },
      pages: {
        concurrency: 4,
        listPages: ({ path }: PageFolder) =>
          this.listed('listPages', path, () =>
            [...this.files.values()]
              .filter((f) => f.path.startsWith(`${path}/`))
              .map((f) => ({
                name: f.path.slice(path.length + 1),
                id: f.id,
                size: this.meta(f).size
              }))
          ),
        readPage: async () => {
          throw new Error('not in this fixture');
        },
        reconnect: () => {}
      },
      downloadFile: async (file: CloudFileMetadata) => {
        this.log('download', file.path);
        return new Blob([this.byId(file.fileId)?.body ?? '']);
      },
      deleteFile: async (file: CloudFileMetadata) => {
        const held = this.byId(file.fileId);
        this.log('delete', held?.path ?? file.path);
        for (const [key, file] of this.files) if (file === held) this.files.delete(key);
      },
      renameFile: async (file: CloudFileMetadata, newPath: string) => {
        const held = this.byId(file.fileId)!;
        this.log('rename', `${held.path} -> ${newPath}`);
        this.files.delete(held.path);
        this.files.set(newPath, { ...held, path: newPath });
        return { ...file, path: newPath };
      },
      renameFolder: async (from: string, to: string) => {
        this.log('renameFolder', `${from} -> ${to}`);
        const moved: CloudFileMetadata[] = [];
        for (const held of [...this.files.values()]) {
          if (!held.path.startsWith(`${from}/`)) continue;
          const path = `${to}${held.path.slice(from.length)}`;
          this.files.delete(held.path);
          this.files.set(path, { ...held, path });
          moved.push(this.meta(this.files.get(path)!));
        }
        return moved;
      },
      deleteSeriesFolder: async (series: string) => {
        this.log('deleteSeriesFolder', series);
        for (const path of [...this.files.keys()]) {
          if (path.startsWith(`${series}/`)) this.files.delete(path);
        }
      },
      removeDirectoryIfEmpty: async (series: string) => {
        this.log('removeDirectoryIfEmpty', series);
      }
    };
    for (const member of without) delete (provider as Record<string, unknown>)[member];
    return provider as unknown as SyncProvider;
  }

  /**
   * Run `act` and check that no call named one of `kept`, anything inside it,
   * or a folder it lies in, and that every byte of it is still there.
   */
  async keeps<T>(kept: string[], act: () => Promise<T>): Promise<T> {
    const isKept = (path: string) => kept.some((k) => path === k || path.startsWith(`${k}/`));
    const before = [...this.files.values()].filter((f) => isKept(f.path));
    expect(before.length, 'nothing to keep: the test is wrong').toBeGreaterThan(0);
    this.calls = [];
    try {
      return await act();
    } finally {
      for (const call of this.writes()) {
        const named = call.slice(call.indexOf(' ') + 1).split(' -> ');
        for (const path of named) {
          expect(isKept(path) || kept.some((k) => k.startsWith(`${path}/`)), call).toBe(false);
        }
      }
      for (const file of before) expect(this.files.get(file.path)).toEqual(file);
    }
  }
}
