/**
 * Volume fixtures for the import test framework: every shape a volume can be
 * picked in (an archive with its `.mokuro` inside, an archive beside its
 * `.mokuro`, images only, a folder, a pack of archives, ...), written to disk at
 * any size, with a manifest of what a correct import must store.
 *
 * Pages are noise PNGs: decodable, incompressible, and each one different, so
 * "the stored page is byte-identical to the page that went in" is checkable by
 * hash and a swapped or truncated page cannot pass.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { noisePngOfSize } from './images';
import {
  ZipFileWriter,
  type ZipEntryInput,
  type ZipMethod,
  type ZipWriterOptions
} from './zip-writer';

/** How the volume is handed to the importer. */
export type VolumeShape =
  /** `<Volume>/pages` + `<Volume>.mokuro` in one archive: the app's own export. */
  | 'embedded'
  /** An archive of `<Volume>/pages`, picked together with `<Volume>.mokuro` beside it: a cloud backup. */
  | 'sidecar'
  /** As `sidecar`, the OCR file gzipped (`<Volume>.mokuro.gz`). */
  | 'sidecar-gz'
  /** Pages and `.mokuro` at the archive root, no folder. */
  | 'root'
  /** An archive of pages and nothing else. */
  | 'image-only'
  /** `count` volumes, each `embedded`-shaped, in ONE archive. */
  | 'multi-volume'
  /** A `.zip` whose entries are `count` `embedded` `.cbz` files (a series pack). */
  | 'nested'
  /** A folder on disk: `<Volume>/pages` + `<Volume>.mokuro`. */
  | 'folder';

/** Layout quirks of the ZIP container itself, all legal, all seen in the wild. */
export interface ZipQuirks {
  /** Sizes and CRC after the data instead of in the local header (streamed writers). */
  dataDescriptor?: boolean;
  /** Zip64 structures on every entry, whatever its size. */
  zip64?: boolean;
  /** A local extra field whose length differs from the central one (Info-ZIP timestamps). */
  mismatchedExtra?: boolean;
  /** Junk before the first local header (self-extractor stub). */
  prefixBytes?: number;
  /** An archive comment after the end record. */
  comment?: string;
  /** macOS/Windows droppings beside the pages: `__MACOSX/`, `.DS_Store`, `Thumbs.db`. */
  systemFiles?: boolean;
}

export interface FixtureSpec {
  /** Names the fixture's files and its series; also its cache key, with everything below. */
  name: string;
  shape: VolumeShape;
  /** How entries are stored. A nested pack uses it for the inner archives AND the outer one. */
  method?: ZipMethod;
  pages?: number;
  /** Approximate size of each page file. */
  pageBytes?: number;
  /** Volumes in a `multi-volume` or `nested` fixture. */
  count?: number;
  quirks?: ZipQuirks;
}

export interface ExpectedPage {
  /** File name without any folder. */
  name: string;
  size: number;
  sha256: string;
}

export interface ExpectedVolume {
  seriesTitle: string;
  volumeTitle: string;
  /** Absent for image-only volumes: their uuid is minted at import. */
  volumeUuid?: string;
  hasOcr: boolean;
  characters: number;
  pages: ExpectedPage[];
}

export interface BuiltFixture {
  spec: FixtureSpec;
  /** What to hand the file picker: files, or (for `folder`) one directory. */
  pick: { files: string[] } | { directory: string };
  /** Every path the import reads from, for "source deleted" tests. */
  sources: string[];
  /** Bytes of page data across all volumes. */
  pageBytes: number;
  /** Bytes on disk of everything picked. */
  pickedBytes: number;
  volumes: ExpectedVolume[];
}

const TEXT = 'テスト';

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** A stable v4-shaped uuid from a string, so re-built fixtures name the same volume. */
function uuidFrom(text: string): string {
  const h = createHash('sha256').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

interface VolumePlan {
  expected: ExpectedVolume;
  /** `[file name, bytes]`, generated lazily so one page is in memory at a time. */
  pages: () => Iterable<[string, Buffer]>;
  mokuro: (pages: { name: string; width: number; height: number }[]) => Buffer;
}

function planVolume(spec: FixtureSpec, index: number, withOcr: boolean): VolumePlan {
  const pages = spec.pages ?? 6;
  const pageBytes = spec.pageBytes ?? 40_000;
  const seriesTitle = `Fx ${spec.name}`;
  const volumeTitle = `${seriesTitle} ${String(index + 1).padStart(2, '0')}`;
  const volumeUuid = uuidFrom(`volume:${spec.name}:${index}`);
  const expected: ExpectedVolume = {
    seriesTitle,
    volumeTitle,
    ...(withOcr ? { volumeUuid } : {}),
    hasOcr: withOcr,
    characters: withOcr ? TEXT.length * pages : 0,
    pages: []
  };
  const sizes: { name: string; width: number; height: number }[] = [];
  return {
    expected,
    pages: function* () {
      for (let i = 0; i < pages; i++) {
        const name = `${String(i + 1).padStart(4, '0')}.png`;
        const seed = (index + 1) * 100_003 + i * 7919 + pageBytes;
        const png = noisePngOfSize(pageBytes, seed);
        expected.pages.push({ name, size: png.data.length, sha256: sha256(png.data) });
        sizes.push({ name, width: png.width, height: png.height });
        yield [name, png.data];
      }
    },
    mokuro: () =>
      Buffer.from(
        JSON.stringify({
          version: '0.2.1',
          title: seriesTitle,
          title_uuid: uuidFrom(`series:${spec.name}`),
          volume: volumeTitle,
          volume_uuid: volumeUuid,
          chars: TEXT.length * pages,
          pages: sizes.map(({ name, width, height }) => ({
            version: '0.2.1',
            img_width: width,
            img_height: height,
            img_path: name,
            blocks: [
              {
                box: [10, 10, 60, 120],
                vertical: true,
                font_size: 24,
                lines: [TEXT],
                lines_coords: [
                  [
                    [12, 12],
                    [58, 12],
                    [58, 118],
                    [12, 118]
                  ]
                ]
              }
            ]
          }))
        })
      )
  };
}

function zipOptions(spec: FixtureSpec): ZipWriterOptions {
  const q = spec.quirks ?? {};
  return {
    method: spec.method ?? 'store',
    zip64: q.zip64 ? 'always' : 'auto',
    ...(q.comment ? { comment: q.comment } : {}),
    ...(q.prefixBytes ? { prefixBytes: q.prefixBytes } : {})
  };
}

/** A 9-byte local / 5-byte central extended-timestamp field, as Info-ZIP writes them. */
const LOCAL_TIMESTAMP = Buffer.from([0x55, 0x54, 0x09, 0x00, 0x03, 1, 2, 3, 4, 5, 6, 7, 8]);
const CENTRAL_TIMESTAMP = Buffer.from([0x55, 0x54, 0x05, 0x00, 0x03, 1, 2, 3, 4]);

function entry(spec: FixtureSpec, name: string, data: Uint8Array): ZipEntryInput {
  const q = spec.quirks ?? {};
  return {
    name,
    data,
    ...(q.dataDescriptor ? { dataDescriptor: true } : {}),
    ...(q.mismatchedExtra ? { localExtra: LOCAL_TIMESTAMP, centralExtra: CENTRAL_TIMESTAMP } : {})
  };
}

async function addSystemFiles(zip: ZipFileWriter, spec: FixtureSpec, folder: string) {
  if (!spec.quirks?.systemFiles) return;
  const junk = Buffer.from('not a page');
  await zip.add(entry(spec, `__MACOSX/${folder}/._0001.png`, junk));
  await zip.add(entry(spec, `${folder}/.DS_Store`, junk));
  await zip.add(entry(spec, `${folder}/Thumbs.db`, junk));
}

/** Write one volume's pages (and its `.mokuro`, when `withOcr`) into an open archive. */
async function addVolume(
  zip: ZipFileWriter,
  spec: FixtureSpec,
  plan: VolumePlan,
  layout: { folder: boolean; mokuro: boolean }
) {
  const folder = plan.expected.volumeTitle;
  if (layout.folder) await zip.add({ name: `${folder}/` });
  for (const [name, data] of plan.pages()) {
    await zip.add(entry(spec, layout.folder ? `${folder}/${name}` : name, data));
  }
  if (layout.folder) await addSystemFiles(zip, spec, folder);
  if (layout.mokuro) await zip.add(entry(spec, `${folder}.mokuro`, plan.mokuro([])));
}

function cacheKey(spec: FixtureSpec): string {
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 16);
}

/**
 * Build `spec` under `root` (reused when an identical spec was built there
 * before: large fixtures are expensive). `root` must be on a real disk: on a
 * tmpfs the "file on disk" an import streams from is RAM.
 */
export async function buildFixture(root: string, spec: FixtureSpec): Promise<BuiltFixture> {
  const dir = join(root, `${spec.name}-${cacheKey(spec)}`);
  const manifestPath = join(dir, 'fixture.json');
  if (existsSync(manifestPath)) {
    const cached = JSON.parse(readFileSync(manifestPath, 'utf8')) as BuiltFixture;
    if (cached.sources.every((p) => existsSync(p))) return cached;
  }
  mkdirSync(dir, { recursive: true });

  const count = spec.shape === 'multi-volume' || spec.shape === 'nested' ? (spec.count ?? 2) : 1;
  const withOcr = spec.shape !== 'image-only';
  const plans = Array.from({ length: count }, (_, i) => planVolume(spec, i, withOcr));
  const first = plans[0];
  const title = first.expected.volumeTitle;
  let pick: BuiltFixture['pick'];
  let sources: string[];

  switch (spec.shape) {
    case 'embedded':
    case 'root':
    case 'image-only':
    case 'multi-volume': {
      const path = join(
        dir,
        spec.shape === 'multi-volume' ? `${first.expected.seriesTitle}.zip` : `${title}.cbz`
      );
      const zip = new ZipFileWriter(path, zipOptions(spec));
      for (const plan of plans) {
        await addVolume(zip, spec, plan, { folder: spec.shape !== 'root', mokuro: withOcr });
      }
      await zip.close();
      pick = { files: [path] };
      sources = [path];
      break;
    }
    case 'sidecar':
    case 'sidecar-gz': {
      const path = join(dir, `${title}.cbz`);
      const zip = new ZipFileWriter(path, zipOptions(spec));
      await addVolume(zip, spec, first, { folder: true, mokuro: false });
      await zip.close();
      const mokuro = first.mokuro([]);
      const mokuroPath = join(
        dir,
        spec.shape === 'sidecar' ? `${title}.mokuro` : `${title}.mokuro.gz`
      );
      writeFileSync(mokuroPath, spec.shape === 'sidecar' ? mokuro : gzipSync(mokuro));
      pick = { files: [mokuroPath, path] };
      sources = [mokuroPath, path];
      break;
    }
    case 'nested': {
      const inner: string[] = [];
      for (const plan of plans) {
        const path = join(dir, `${plan.expected.volumeTitle}.cbz`);
        const zip = new ZipFileWriter(path, zipOptions(spec));
        await addVolume(zip, spec, plan, { folder: true, mokuro: true });
        await zip.close();
        inner.push(path);
      }
      const path = join(dir, `${first.expected.seriesTitle} pack.zip`);
      const zip = new ZipFileWriter(path, { method: spec.method ?? 'store' });
      for (const file of inner) {
        await zip.add({ name: file.split('/').pop()!, file });
      }
      await zip.close();
      pick = { files: [path] };
      sources = [path];
      break;
    }
    case 'folder': {
      const top = join(dir, 'pick');
      const pages = join(top, title);
      mkdirSync(pages, { recursive: true });
      const written: string[] = [];
      for (const [name, data] of first.pages()) {
        writeFileSync(join(pages, name), data);
        written.push(join(pages, name));
      }
      const mokuroPath = join(top, `${title}.mokuro`);
      writeFileSync(mokuroPath, first.mokuro([]));
      pick = { directory: top };
      sources = [...written, mokuroPath];
      break;
    }
  }

  const volumes = plans.map((p) => p.expected);
  const built: BuiltFixture = {
    spec,
    pick,
    sources,
    pageBytes: volumes.reduce((n, v) => n + v.pages.reduce((m, p) => m + p.size, 0), 0),
    pickedBytes: sources.reduce((n, p) => n + statSync(p).size, 0),
    volumes
  };
  writeFileSync(manifestPath, JSON.stringify(built));
  return built;
}

/**
 * A private copy of a fixture under `dir`, for tests that delete or change what
 * they imported from: cached fixtures are shared by every test of a run.
 */
export function copyFixture(built: BuiltFixture, dir: string): BuiltFixture {
  const root =
    'directory' in built.pick ? dirname(built.pick.directory) : dirname(built.sources[0]);
  const moved = (path: string) => join(dir, relative(root, path));
  cpSync(root, dir, { recursive: true });
  return {
    ...built,
    pick:
      'directory' in built.pick
        ? { directory: moved(built.pick.directory) }
        : { files: built.pick.files.map(moved) },
    sources: built.sources.map(moved)
  };
}
