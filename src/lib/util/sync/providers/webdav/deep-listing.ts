import { HISTORY_FOLDER } from '#lib/reading-history/paths.js';
import {
  candidateOf,
  isArchiveName,
  isBookName,
  isImageName,
  recogniseTree
} from '../../page-folders';
import { isSyncableFile } from '../../syncable-file';
import { libraryOfTree, libraryPathOf, MOKURO_FOLDER, type WalkedLibrary } from './library-listing';
import type { ListingParser } from './listing-parser';
import { hrefOf, isCollection, MultistatusScanner } from './multistatus-scanner';

/**
 * Reads one `Depth: infinity` answer without holding or parsing its page
 * entries: their names are read, and when the whole tree is known the entries
 * inside page folders are dropped as text. Everything else reaches the parser
 * exactly as the server wrote it.
 *
 * Null: more than `limit` entries were there for pages alone, and the download
 * is broken off. Only entries of folders that ARE page folders by what has
 * arrived count: a library of archives is always read to the end.
 */
export async function readDeepListing(
  response: Response,
  parser: ListingParser,
  limit: number
): Promise<WalkedLibrary | null> {
  const body = response.body?.getReader();
  if (!body) return libraryOfTree(await parser.items(await response.text(), MOKURO_FOLDER));

  const scanner = new MultistatusScanner();
  const tree = new ListedTree(parser, limit);
  const decoder = new TextDecoder();
  let whole = '';
  for (;;) {
    const { done, value } = await body.read();
    const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
    if (whole) whole += text;
    else {
      for (const entry of scanner.push(text)) tree.add(entry);
      if (scanner.unreadable) whole = scanner.rest;
      else if (tree.hasTooManyPages()) {
        void body.cancel().catch(() => {});
        return null;
      }
    }
    if (done) break;
  }
  scanner.finish();
  if (scanner.unreadable) {
    return libraryOfTree(await parser.items(whole || scanner.rest, MOKURO_FOLDER));
  }
  const kept = tree.entriesOutsidePageFolders();
  const items = kept.length ? await parser.items(scanner.documentOf(kept), MOKURO_FOLDER) : [];
  return libraryOfTree(items, tree.insides);
}

class ListedTree {
  /** Files inside candidates that tell what the folder is, by library path. */
  readonly insides: string[] = [];
  private readonly beside: string[] = [];
  private readonly folders: string[] = [];
  private readonly entries: { xml: string; imageIn: string | null }[] = [];
  private images = 0;
  /** Files under folders that never hold a volume, such as mokuro's `_ocr`. */
  private junk = 0;
  private checkAt: number;

  constructor(
    private readonly parser: ListingParser,
    private readonly limit: number
  ) {
    this.checkAt = limit;
  }

  add(xml: string): void {
    const href = hrefOf(xml);
    const filename = href === null ? null : this.nameOf(href);
    if (href === null || !filename?.startsWith(`${MOKURO_FOLDER}/`)) {
      this.entries.push({ xml, imageIn: null });
      return;
    }
    const path = libraryPathOf(filename);
    const segments = path.split('/');
    const folder = isCollection(href, xml);
    if (segments.length < 3 || segments[0] === HISTORY_FOLDER) {
      if (segments.length === 2) (folder ? this.folders : this.beside).push(path);
      this.entries.push({ xml, imageIn: null });
      return;
    }
    if (folder) return;
    const name = segments[segments.length - 1];
    const candidate = candidateOf(path);
    const image = isImageName(name);
    if (!candidate) this.junk++;
    else if (image || isArchiveName(name) || isBookName(name)) {
      this.insides.push(path);
      if (image) this.images++;
    }
    if (isSyncableFile(path)) this.entries.push({ xml, imageIn: image ? candidate : null });
  }

  /** A name that cannot be decoded: the parser will say so, as it always did. */
  private nameOf(href: string): string | null {
    try {
      return this.parser.filename(href);
    } catch {
      return null;
    }
  }

  private pageFolders(): Set<string> {
    const verdicts = recogniseTree([...this.beside, ...this.insides], this.folders);
    return new Set([...verdicts].filter(([, v]) => v === 'pages').map(([path]) => path));
  }

  /** What asking folder by folder would have spared so far, against the limit. */
  hasTooManyPages(): boolean {
    const most = this.images + this.junk;
    if (most <= this.checkAt) return false;
    const pageFolders = this.pageFolders();
    const spared =
      pageFolders.size === 0
        ? 0
        : this.junk +
          this.insides.filter((path) => isImageName(path) && pageFolders.has(candidateOf(path)!))
            .length;
    this.checkAt = most + (this.limit - spared);
    return spared > this.limit;
  }

  entriesOutsidePageFolders(): string[] {
    const pageFolders = this.pageFolders();
    return this.entries
      .filter(({ imageIn }) => !imageIn || !pageFolders.has(imageIn))
      .map(({ xml }) => xml);
  }
}
