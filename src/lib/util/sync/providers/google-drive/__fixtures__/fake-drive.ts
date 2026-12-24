import type { DriveChange, DriveFile } from '../constants';

const FOLDER = 'application/vnd.google-apps.folder';
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  json: 'application/json',
  mokuro: 'application/json',
  events: 'application/octet-stream'
};
export const T0 = '2026-11-01T10:00:00.000Z';

export type Node = DriveFile & {
  imageMediaMetadata?: { width?: number; height?: number; rotation?: number };
};

/**
 * One Google Drive account behind `gapi` and `fetch`. It answers the query terms
 * the reader uses and throws on any other, gives back only the fields asked for,
 * and logs every request.
 */
export class FakeDrive {
  readonly nodes = new Map<string, Node>();
  /** Every `files.list` request, in order: one per page of results. */
  readonly lists: { q: string; pageSize: number }[] = [];
  readonly lookups: string[] = [];
  feedReads = 0;
  /** Queries Drive answers with HTTP 400. */
  refuses: (q: string) => boolean = () => false;
  /** Runs before a `files.list` answer. */
  beforeList: (q: string) => void | Promise<void> = () => {};
  /** Runs before a `files.get` answer. */
  beforeGet: (id: string) => void | Promise<void> = () => {};
  /** Runs before a `changes.list` answer. */
  beforeFeed: () => void | Promise<void> = () => {};
  private log: DriveChange[] = [];
  private ids = 0;

  constructor() {
    this.nodes.set('reader', { id: 'reader', name: 'mokuro-reader', mimeType: FOLDER });
  }

  /** The folder at `path` below `mokuro-reader`, made with those above it when missing. */
  folder(path: string, extra: Partial<Node> = {}): Node {
    let at = this.nodes.get('reader')!;
    for (const name of path.split('/').filter(Boolean)) {
      at =
        this.childrenOf(at.id).find((n) => n.name === name && n.mimeType === FOLDER) ??
        this.add({ name, mimeType: FOLDER, parents: [at.id] });
    }
    return Object.assign(at, extra);
  }

  /** Another folder of this path, whether there is one already or not. */
  twin(path: string, extra: Partial<Node> = {}): Node {
    const cut = path.lastIndexOf('/');
    const parent = this.folder(path.slice(0, Math.max(cut, 0)));
    return this.add({
      name: path.slice(cut + 1),
      mimeType: FOLDER,
      parents: [parent.id],
      ...extra
    });
  }

  file(path: string, extra: Partial<Node> = {}): Node {
    const cut = path.lastIndexOf('/');
    return this.fileIn(this.folder(path.slice(0, Math.max(cut, 0))), path.slice(cut + 1), extra);
  }

  fileIn(folder: Node, name: string, extra: Partial<Node> = {}): Node {
    const type = TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
    return this.add({
      name,
      mimeType: type ?? 'application/x-cbz',
      parents: [folder.id],
      size: '10',
      ...extra
    });
  }

  add(node: Partial<Node> & { name: string; mimeType: string }): Node {
    const id = node.id ?? `n${++this.ids}`;
    const made: Node = { modifiedTime: T0, ...node, id };
    this.nodes.set(id, made);
    return made;
  }

  childrenOf(id: string): Node[] {
    return [...this.nodes.values()].filter((n) => n.parents?.includes(id));
  }

  /** `id` as it is now goes into the change feed; one that is gone goes in as a removal. */
  tell(...nodes: (Node | string)[]): void {
    for (const node of nodes) {
      const id = typeof node === 'string' ? node : node.id;
      const held = this.nodes.get(id);
      this.log.push(
        held
          ? { fileId: id, removed: false, file: { ownedByMe: true, trashed: false, ...held } }
          : { fileId: id, removed: true }
      );
    }
  }

  trash(node: Node): void {
    this.log.push({ fileId: node.id, file: { ...node, ownedByMe: true, trashed: true } });
    this.drop(node.id);
  }

  private drop(id: string): void {
    for (const child of this.childrenOf(id)) this.drop(child.id);
    this.nodes.delete(id);
  }

  resetLog(): void {
    this.lists.length = 0;
    this.lookups.length = 0;
    this.feedReads = 0;
  }

  /** `files.list`. */
  async list(params: { q: string; fields: string; pageSize?: number; pageToken?: string }) {
    const { q, pageSize = 100 } = params;
    this.lists.push({ q, pageSize });
    await this.beforeList(q);
    if (this.refuses(q)) throw refusal(400, 'invalid');
    const found = [...this.nodes.values()].filter(matcher(q));
    const from = Number(params.pageToken ?? 0);
    const wanted = params.fields.match(/files\((.*)\)/)![1].replace(/\([^)]*\)/g, '');
    const fields = wanted.split(',').map((field) => field.trim());
    return {
      files: found
        .slice(from, from + pageSize)
        .map((node) => Object.fromEntries(fields.map((f) => [f, node[f as keyof Node]]))),
      ...(from + pageSize < found.length ? { nextPageToken: String(from + pageSize) } : {})
    };
  }

  /** What the API client calls. */
  get gapi() {
    const changes = {
      getStartPageToken: async () => ({ result: { startPageToken: String(this.log.length) } }),
      list: async ({ pageToken, pageSize }: { pageToken: string; pageSize: number }) => {
        this.feedReads += 1;
        await this.beforeFeed();
        const from = Number(pageToken);
        const to = from + pageSize;
        return {
          result: {
            changes: this.log.slice(from, to),
            ...(to < this.log.length
              ? { nextPageToken: String(to) }
              : { newStartPageToken: String(this.log.length) })
          }
        };
      }
    };
    const files = {
      list: async (params: Parameters<FakeDrive['list']>[0]) => ({
        result: await this.list(params)
      }),
      get: async ({ fileId }: { fileId: string }) => {
        this.lookups.push(fileId);
        await this.beforeGet(fileId);
        const node = this.nodes.get(fileId);
        if (!node) throw refusal(404, 'notFound');
        return { result: { ownedByMe: true, trashed: false, ...node } };
      }
    };
    return {
      load: (_what: string, ready: () => void) => ready(),
      client: { init: async () => {}, getToken: () => null, drive: { files, changes } }
    };
  }
}

/** A gapi rejection. */
export function refusal(status: number, reason: string) {
  const error = { code: status, message: reason, errors: [{ reason }] };
  return { result: { error }, body: JSON.stringify({ error }), status, headers: {} };
}

function matcher(q: string): (node: Node) => boolean {
  const tests = q.split(' and ').map(termOf);
  return (node) => tests.every((test) => test(node));
}

function termOf(term: string): (node: Node) => boolean {
  const type = term.match(/^(not )?mimeType contains '([^']+)'$/);
  if (type) return (node) => node.mimeType.startsWith(type[2]) !== !!type[1];
  const equal = term.match(/^(mimeType|name)(!?=)'([^']+)'$/);
  if (equal) {
    const [, field, sign, value] = equal;
    return (node) => (node[field as 'name'] === value) === (sign === '=');
  }
  const parents = term.replace(/^\(|\)$/g, '').split(' or ');
  if (parents.every((part) => /^'[^']+' in parents$/.test(part))) {
    const ids = parents.map((part) => part.split("'")[1]);
    return (node) => ids.some((id) => node.parents?.includes(id));
  }
  if (term === `'me' in owners`) return (node) => node.ownedByMe !== false;
  if (term === 'trashed=false') return (node) => !node.trashed;
  throw new Error(`The fake Drive does not know the term: ${term}`);
}
