/**
 * Minimal in-memory File System Access API fake (just enough for the provider:
 * getDirectoryHandle / getFileHandle / removeEntry / values / createWritable).
 *
 * `caseInsensitive` makes the disk behave like Windows or macOS: a name finds
 * the entry of any other case, the entry keeps the spelling it was created
 * with, and `values()` lists that spelling. The default is case-sensitive.
 */
let clock = 1000;

function notFound(name: string): Error {
  const e = new Error(`A requested entry was not found: ${name}`);
  e.name = 'NotFoundError';
  return e;
}

function typeMismatch(message: string): Error {
  const e = new Error(`TypeMismatch: ${message}`);
  e.name = 'TypeMismatchError';
  return e;
}

class FakeWritable {
  private parts: BlobPart[] = [];
  constructor(private handle: FakeFileHandle) {}
  async write(data: BlobPart) {
    this.parts.push(data);
  }
  async close() {
    this.handle._blob = new Blob(this.parts);
    this.handle._lastModified = clock++;
  }
}

export class FakeFileHandle {
  readonly kind = 'file' as const;
  _blob: Blob = new Blob([]);
  _lastModified = clock++;
  /** Its entry was removed: the handle no longer reads anything. */
  _removed = false;
  constructor(public name: string) {}
  async getFile(): Promise<File> {
    if (this._removed) throw notFound(this.name);
    return new File([this._blob], this.name, { lastModified: this._lastModified });
  }
  async createWritable() {
    // Real createWritable truncates existing content by default.
    this._blob = new Blob([]);
    return new FakeWritable(this);
  }
}

export class FakeDirHandle {
  readonly kind = 'directory' as const;
  children = new Map<string, FakeDirHandle | FakeFileHandle>();
  constructor(
    public name: string,
    private readonly caseInsensitive = false
  ) {}
  /** The spelling `name`'s entry is stored under, as this disk looks names up. */
  private stored(name: string): string {
    if (!this.caseInsensitive || this.children.has(name)) return name;
    const lower = name.toLowerCase();
    return [...this.children.keys()].find((key) => key.toLowerCase() === lower) ?? name;
  }
  async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
    let h = this.children.get(this.stored(name));
    if (!h) {
      if (!opts?.create) throw notFound(name);
      h = new FakeDirHandle(name, this.caseInsensitive);
      this.children.set(name, h);
    }
    if (h.kind !== 'directory') throw typeMismatch(`${name} is a file`);
    return h;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    let h = this.children.get(this.stored(name));
    if (!h) {
      if (!opts?.create) throw notFound(name);
      h = new FakeFileHandle(name);
      this.children.set(name, h);
    }
    if (h.kind !== 'file') throw typeMismatch(`${name} is a directory`);
    return h;
  }
  async removeEntry(name: string, _opts?: { recursive?: boolean }) {
    const key = this.stored(name);
    const entry = this.children.get(key);
    if (!entry) throw notFound(name);
    if (entry.kind === 'file') entry._removed = true;
    this.children.delete(key);
  }
  async *values() {
    yield* this.children.values();
  }
}

export async function seedFile(root: FakeDirHandle, path: string, content: string) {
  const segments = path.split('/');
  const filename = segments.pop() as string;
  let dir = root;
  for (const s of segments) dir = await dir.getDirectoryHandle(s, { create: true });
  const fh = await dir.getFileHandle(filename, { create: true });
  const w = await fh.createWritable();
  await w.write(new Blob([content]));
  await w.close();
}

/** Every file of the tree as `path → content`, spelled as the disk stores it. */
export async function readTree(dir: FakeDirHandle, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, entry] of dir.children) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === 'directory') Object.assign(out, await readTree(entry, path));
    else out[path] = await entry._blob.text();
  }
  return out;
}
