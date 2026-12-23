/**
 * Image cache for preloading and decoding manga pages
 * Maintains a windowed cache: previous 2 + current + next 3 pages
 *
 * Public API is index-based for clean caller usage.
 * Uses fuzzy matching to align files with pages when paths don't match exactly.
 */

import type { Page } from '#lib/types/index.js';
import { getBasename, normalizeFilename, removeExtension } from '#lib/util/misc.js';
import { acquireBlobUrl, releaseBlobUrl } from './blob-urls';

export interface CachedImage {
  image: HTMLImageElement; // Image element holds decoded bitmap and blob URL (in img.src)
  file: File; // holds the shared object URL (blob-urls.ts) until removed
  decoded: boolean;
  loading: Promise<void> | null;
}

import { naturalSort } from '#lib/util/natural-sort.js';

/**
 * Match files to pages using fuzzy matching strategies
 * Returns an indexed array of Files aligned with page order
 *
 * Strategy order:
 * 1. Exact path match - all page.img_path values match file keys exactly
 * 2. Basename match - match just the filename portion without directories
 * 3. Path without extension - full path match ignoring extension (e.g., dir/page.png -> dir/page.webp)
 * 4. Basename without extension - handles format conversions (e.g., png->webp, jpg->avif)
 * 5. Page order fallback - sort files naturally and align by index
 */
export function matchFilesToPages(files: Record<string, File>, pages: Page[]): File[] {
  const fileKeys = Object.keys(files);
  const result: File[] = new Array(pages.length);

  // Build a normalized path -> original key mapping for lookups
  const normalizedToKey = new Map<string, string>();
  for (const key of fileKeys) {
    normalizedToKey.set(normalizeFilename(key), key);
  }

  // Strategy 1: Try exact path matching (with normalization)
  let allExactMatches = true;
  for (let i = 0; i < pages.length; i++) {
    const imgPath = pages[i].img_path;
    const normalizedImgPath = normalizeFilename(imgPath);

    // Try direct match first, then normalized match
    if (files[imgPath]) {
      result[i] = files[imgPath];
    } else if (normalizedToKey.has(normalizedImgPath)) {
      result[i] = files[normalizedToKey.get(normalizedImgPath)!];
    } else {
      allExactMatches = false;
      break;
    }
  }

  if (allExactMatches) {
    return result;
  }

  // Strategy 2: Try basename matching (with normalization)
  // Build a map of normalized basename -> file for all files
  const basenameToFile = new Map<string, File>();
  const basenameConflicts = new Set<string>();

  for (const key of fileKeys) {
    const basename = normalizeFilename(getBasename(key));
    if (basenameToFile.has(basename)) {
      basenameConflicts.add(basename);
    } else {
      basenameToFile.set(basename, files[key]);
    }
  }

  let allBasenameMatches = true;
  for (let i = 0; i < pages.length; i++) {
    const imgPath = pages[i].img_path;
    const basename = normalizeFilename(getBasename(imgPath));

    if (basenameConflicts.has(basename)) {
      allBasenameMatches = false;
      break;
    }

    const file = basenameToFile.get(basename);
    if (file) {
      result[i] = file;
    } else {
      allBasenameMatches = false;
      break;
    }
  }

  if (allBasenameMatches) {
    return result;
  }

  // Strategy 3: Try exact path without extension (handles format conversions with same path)
  const pathNoExtToFile = new Map<string, File>();
  const pathNoExtConflicts = new Set<string>();

  for (const key of fileKeys) {
    const pathNoExt = normalizeFilename(removeExtension(key));
    if (pathNoExtToFile.has(pathNoExt)) {
      pathNoExtConflicts.add(pathNoExt);
    } else {
      pathNoExtToFile.set(pathNoExt, files[key]);
    }
  }

  let allPathNoExtMatches = true;
  for (let i = 0; i < pages.length; i++) {
    const imgPath = pages[i].img_path;
    const pathNoExt = normalizeFilename(removeExtension(imgPath));

    if (pathNoExtConflicts.has(pathNoExt)) {
      allPathNoExtMatches = false;
      break;
    }

    const file = pathNoExtToFile.get(pathNoExt);
    if (file) {
      result[i] = file;
    } else {
      allPathNoExtMatches = false;
      break;
    }
  }

  if (allPathNoExtMatches) {
    return result;
  }

  // Strategy 4: Try basename without extension (handles format conversions like png->webp)
  const basenameNoExtToFile = new Map<string, File>();
  const basenameNoExtConflicts = new Set<string>();

  for (const key of fileKeys) {
    const basenameNoExt = normalizeFilename(removeExtension(getBasename(key)));
    if (basenameNoExtToFile.has(basenameNoExt)) {
      basenameNoExtConflicts.add(basenameNoExt);
    } else {
      basenameNoExtToFile.set(basenameNoExt, files[key]);
    }
  }

  let allBasenameNoExtMatches = true;
  for (let i = 0; i < pages.length; i++) {
    const imgPath = pages[i].img_path;
    const basenameNoExt = normalizeFilename(removeExtension(getBasename(imgPath)));

    if (basenameNoExtConflicts.has(basenameNoExt)) {
      allBasenameNoExtMatches = false;
      break;
    }

    const file = basenameNoExtToFile.get(basenameNoExt);
    if (file) {
      result[i] = file;
    } else {
      allBasenameNoExtMatches = false;
      break;
    }
  }

  if (allBasenameNoExtMatches) {
    return result;
  }

  // Strategy 5: Fall back to page order (sort files naturally)
  const sortedKeys = fileKeys.sort(naturalSort);
  for (let i = 0; i < pages.length && i < sortedKeys.length; i++) {
    result[i] = files[sortedKeys[i]];
  }

  return result;
}

export class ImageCache {
  private cache = new Map<number, CachedImage>(); // Keyed by page index
  private files: File[] = []; // Indexed array aligned with pages
  private pages: Page[] = [];
  private sourceFiles: Record<string, File> | null = null;
  private currentIndex = 0;
  private windowSize = { prev: 2, next: 3 };

  /**
   * Initialize or update the cache with new files and current page
   * Returns immediately - all preloading happens in the background
   */
  updateCache(files: Record<string, File>, pages: Page[], currentIndex: number): void {
    // Re-match when either input is a new object, but only drop the entries
    // whose File actually changed: an OCR layer swap hands in new pages with
    // the same images, and throwing away their decoded bitmaps would make
    // every visible page load (and flash) again.
    if (this.sourceFiles !== files || this.pages !== pages) {
      const next = matchFilesToPages(files, pages);
      for (const [index] of [...this.cache]) {
        if (next[index] !== this.files[index]) this.removeFromCache(index);
      }
      this.files = next;
      this.pages = pages;
      this.sourceFiles = files;
    }

    this.currentIndex = currentIndex;

    // Calculate window range
    const startIndex = Math.max(0, currentIndex - this.windowSize.prev);
    const endIndex = Math.min(pages.length - 1, currentIndex + this.windowSize.next);

    // Get indices in the window
    const windowIndices = new Set<number>();
    for (let i = startIndex; i <= endIndex; i++) {
      windowIndices.add(i);
    }

    // Remove items outside the window
    for (const [index] of this.cache.entries()) {
      if (!windowIndices.has(index)) {
        this.removeFromCache(index);
      }
    }

    // Preload all items in the window (non-blocking)
    for (let i = startIndex; i <= endIndex; i++) {
      this.preloadImage(i).catch((err) => {
        console.error(`Failed to preload image at index ${i}:`, err);
      });
    }
  }

  /**
   * Get the File for a page index (for MangaPage fallback rendering)
   */
  getFile(index: number): File | undefined {
    return this.files[index];
  }

  /**
   * Get a cached image URL synchronously if it's ready, null otherwise
   */
  getImageSync(index: number): string | null {
    const cached = this.cache.get(index);
    if (cached && cached.decoded) {
      return cached.image.src;
    }
    return null;
  }

  /**
   * Get a cached image URL, waiting for it to be ready if necessary. Null when
   * the image could not be loaded (never a rejection): the next request for
   * the page tries again.
   */
  async getImage(index: number): Promise<string | null> {
    try {
      await this.preloadImage(index);
    } catch {
      return null;
    }
    return this.getImageSync(index);
  }

  /**
   * Preload and decode an image by its page index. Rejects when the load
   * fails, and forgets the entry, so the next request loads it afresh.
   */
  private async preloadImage(index: number): Promise<void> {
    // Already cached
    if (this.cache.has(index)) {
      const cached = this.cache.get(index)!;
      if (cached.loading) {
        await cached.loading;
      }
      return;
    }

    const file = this.files[index];
    if (!file) {
      return;
    }

    // The file's shared object URL: a MangaPage showing this page uses the
    // same one, so it paints the bitmap decoded here (blob-urls.ts)
    const url = acquireBlobUrl(file);

    // Create Image element
    const img = new Image();

    // Create loading promise
    const loading = this.decodeImage(img, url);

    // Add to cache with Image element (img.src will hold the blob URL)
    const entry: CachedImage = { image: img, file, decoded: false, loading };
    this.cache.set(index, entry);

    // Settle THIS entry only: by now the index may hold another file's.
    try {
      await loading;
    } catch (error) {
      if (this.cache.get(index) === entry) this.removeFromCache(index);
      throw error;
    }
    entry.decoded = true;
    entry.loading = null;
  }

  /**
   * Decode an image using the browser's image decoder
   * Keeps the Image element alive in memory to prevent browser from evicting decoded data
   */
  private async decodeImage(img: HTMLImageElement, url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      img.onload = () => {
        // Use decode() API for better performance
        if ('decode' in img) {
          img
            .decode()
            .then(() => resolve())
            .catch(() => resolve()); // Fallback if decode fails
        } else {
          resolve();
        }
      };

      img.onerror = () => {
        reject(new Error(`Failed to load image: ${url}`));
      };

      img.src = url;
    });
  }

  /**
   * Remove an image from cache and revoke its blob URL
   */
  private removeFromCache(index: number): void {
    const cached = this.cache.get(index);
    if (cached) {
      releaseBlobUrl(cached.file);
      this.cache.delete(index);
    }
  }

  /**
   * Clean up all cached images
   */
  cleanup(): void {
    for (const [index] of this.cache) {
      this.removeFromCache(index);
    }
    this.cache.clear();
  }

  /**
   * Get cache statistics for debugging
   */
  getStats() {
    return {
      size: this.cache.size,
      currentIndex: this.currentIndex,
      fileCount: this.files.length,
      cached: Array.from(this.cache.keys()),
      decoded: Array.from(this.cache.entries())
        .filter(([_, v]) => v.decoded)
        .map(([k]) => k)
    };
  }
}
