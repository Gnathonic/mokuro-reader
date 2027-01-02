import type { VolumeMetadata } from '#lib/types/index.js';
import { isImageExtension } from '#lib/import/types.js';
import { normalizeFilename } from '#lib/util/misc.js';
import { naturalSort } from '#lib/util/natural-sort.js';

/** Which of a volume's stored pages its cover is made from. */

/**
 * A page that may be a generated missing-page placeholder the row does not
 * list by path. Placeholders keep the missing page's own name (often `.jpg`)
 * and are always PNG blobs, so the type/name mismatch was once a usable hint.
 * It no longer is on its own: every stored page is now typed by its bytes, so
 * a real PNG page named `001.jpg` is `image/png` too. Callers apply this only
 * to a row that reports more missing pages than `missing_page_paths` lists
 * ({@link hasUnlistedPlaceholders}); every other row lists its placeholders.
 */
function isLikelyGeneratedMissingPlaceholder(path: string, file: File): boolean {
  if (!file?.type || file.type.toLowerCase() !== 'image/png') {
    return false;
  }

  const lowerPath = path.toLowerCase();
  return (
    lowerPath.endsWith('.jpg') ||
    lowerPath.endsWith('.jpeg') ||
    lowerPath.endsWith('.webp') ||
    lowerPath.endsWith('.avif') ||
    lowerPath.endsWith('.gif') ||
    lowerPath.endsWith('.bmp') ||
    lowerPath.endsWith('.tif') ||
    lowerPath.endsWith('.tiff')
  );
}

/**
 * Does this row report missing pages it does not name? Every import that
 * generates placeholders records both `missing_pages` and
 * `missing_page_paths`, so only a damaged or partially written row can.
 */
function hasUnlistedPlaceholders(volume: VolumeMetadata): boolean {
  return (volume.missing_pages ?? 0) > (volume.missing_page_paths?.length ?? 0);
}

export function isCoverCandidateImage(path: string, file: File): boolean {
  if (file.type?.toLowerCase().startsWith('image/')) {
    return true;
  }
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return isImageExtension(ext);
}

function basename(path: string): string {
  return path.split('/').pop() || path;
}

/** Orders stored pages as the OCR does, then naturally by name. */
export function pageOrderComparator(
  pages: readonly { img_path: string }[]
): (a: string, b: string) => number {
  const pageIndexByPath = new Map<string, number>();
  const pageIndexByBasename = new Map<string, number>();

  pages.forEach((page, index) => {
    const normalizedPath = normalizeFilename(page.img_path).toLowerCase();
    const normalizedBase = basename(normalizedPath);

    if (!pageIndexByPath.has(normalizedPath)) {
      pageIndexByPath.set(normalizedPath, index);
    }
    if (!pageIndexByBasename.has(normalizedBase)) {
      pageIndexByBasename.set(normalizedBase, index);
    }
  });

  return (a: string, b: string) => {
    const normalizedA = normalizeFilename(a).toLowerCase();
    const normalizedB = normalizeFilename(b).toLowerCase();

    const aIndex =
      pageIndexByPath.get(normalizedA) ??
      pageIndexByBasename.get(basename(normalizedA)) ??
      Infinity;
    const bIndex =
      pageIndexByPath.get(normalizedB) ??
      pageIndexByBasename.get(basename(normalizedB)) ??
      Infinity;

    if (aIndex !== bIndex) {
      return aIndex - bIndex;
    }

    return naturalSort(a, b);
  };
}

/** The pages a cover can be made from, first page first: no stand-in of a missing page. */
export function coverPagePaths(
  volume: VolumeMetadata,
  files: Record<string, File>,
  compareByPageOrder: (a: string, b: string) => number
): string[] {
  const placeholderPaths = new Set(volume.missing_page_paths || []);
  const guessPlaceholders = hasUnlistedPlaceholders(volume);
  return Object.keys(files)
    .filter((path) => {
      if (placeholderPaths.has(path)) return false;
      const file = files[path];
      if (!isCoverCandidateImage(path, file)) return false;
      return !guessPlaceholders || !isLikelyGeneratedMissingPlaceholder(path, file);
    })
    .sort(compareByPageOrder);
}
