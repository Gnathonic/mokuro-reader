import type { Page } from '#lib/types/index.js';
import { getBasename, normalizeFilename, removeExtension } from '#lib/util/misc.js';
import { naturalSort } from '#lib/util/natural-sort.js';

export interface MatchedPages<T> {
  /** One entry per page; undefined = the folder has no image for it. */
  items: (T | undefined)[];
  /** The indexes of those. */
  missing: number[];
}

/** A `.mokuro` may be written on Windows, and a server may list decomposed names. */
const plain = (path: string) => normalizeFilename(path).replaceAll('\\', '/').normalize('NFC');

/** The name strategies of `matchFilesToPages`, strictest first. */
const STRATEGIES: ((path: string) => string)[] = [
  (path) => plain(path),
  (path) => getBasename(plain(path)),
  (path) => removeExtension(plain(path)),
  (path) => removeExtension(getBasename(plain(path)))
];

/**
 * Which image of a page folder belongs to which page. Unlike
 * `matchFilesToPages`, which needs EVERY page to match and otherwise pairs by
 * order, an image that is not there yet leaves a gap: by order, one missing
 * image would show every later page under the wrong text. Order decides only
 * when no name says anything and the counts agree.
 */
export function matchPages<T extends { name: string }>(
  images: readonly T[],
  pages: readonly Pick<Page, 'img_path'>[]
): MatchedPages<T> {
  let best: (T | undefined)[] = new Array(pages.length).fill(undefined);
  let most = 0;
  for (const keyOf of STRATEGIES) {
    const byKey = uniqueByKey(images, (image) => keyOf(image.name));
    const wanted = uniqueByKey(pages, (page) => keyOf(page.img_path));
    const items = pages.map((page) => {
      const key = keyOf(page.img_path);
      return wanted.has(key) ? byKey.get(key) : undefined;
    });
    const matches = items.filter((item) => item !== undefined).length;
    if (matches > most) [best, most] = [items, matches];
  }
  if (most === 0 && images.length === pages.length) {
    best = [...images].sort((a, b) => naturalSort(a.name, b.name));
  }
  const missing = best.flatMap((item, index) => (item === undefined ? [index] : []));
  return { items: best, missing };
}

/** A key that two of them share says nothing about either. */
function uniqueByKey<T>(all: readonly T[], keyOf: (item: T) => string): Map<string, T> {
  const unique = new Map<string, T>();
  const shared = new Set<string>();
  for (const item of all) {
    const key = keyOf(item);
    if (unique.has(key)) shared.add(key);
    else unique.set(key, item);
  }
  for (const key of shared) unique.delete(key);
  return unique;
}
