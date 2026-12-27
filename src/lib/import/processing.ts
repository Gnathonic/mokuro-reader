/**
 * Unified Volume Processing
 *
 * This module handles the core processing of volume data:
 * - Parsing mokuro files
 * - Matching images to pages
 * - Generating thumbnails
 * - Calculating character counts
 * - Preparing data for database storage
 *
 * Used by both local imports and cloud downloads.
 */

import type {
  DecompressedVolume,
  ProcessedVolume,
  ProcessedMetadata,
  ProcessedPage,
  PairedSource,
  ArchiveSource
} from './types';
import { isBlankCover } from '#lib/catalog/blank-cover.js';
import { generateThumbnail, type ThumbnailResult } from '#lib/catalog/thumbnails.js';
import { sha256Hex } from '#lib/catalog/mokuro-hash.js';
import { provenanceOfFile, type OcrProvenance } from '#lib/catalog/ocr-provenance.js';
import {
  extractSeriesName,
  extractTitlesFromPath,
  generateDeterministicUUID
} from '#lib/util/series-extraction.js';
import { generateUUID } from '#lib/util/uuid.js';
import { naturalSort } from '#lib/util/natural-sort.js';
import { ArchiveUnreadableError, readSource } from './archive-limits';
import { readImageSize } from './image-size';
import {
  RASTER_FORMAT_NAMES,
  rasterTypeForName,
  toRasterImageFile
} from '#lib/util/raster-image.js';

// ============================================
// TYPES
// ============================================

/**
 * Parsed mokuro file data
 */
export interface ParsedMokuro {
  version: string;
  series: string;
  seriesUuid: string;
  volume: string;
  volumeUuid: string;
  pages: MokuroPage[];
  chars: number;
  spineWidth?: number;
  /** The file's `ocr_engine` block, verbatim, when it is a plain object (`ocr-provenance.ts`). */
  ocrEngine?: Record<string, unknown>;
  /** The file's `edited` block (a person's text), verbatim, when it is a plain object. */
  edited?: Record<string, unknown>;
}

/**
 * A page from the mokuro file
 */
interface MokuroPage {
  version?: string;
  img_width?: number;
  img_height?: number;
  img_path: string;
  blocks: MokuroBlock[];
}

/**
 * A text block from mokuro
 */
interface MokuroBlock {
  lines?: string[];
  [key: string]: unknown;
}

/**
 * Result of matching images to mokuro pages
 */
export interface ImageMatchResult {
  /** Pages that were successfully matched */
  matched: string[];
  /** Page paths from mokuro that have no corresponding image */
  missing: string[];
  /** Image files that aren't referenced in mokuro */
  extra: string[];
  /** Map of original path → actual file path (for remapped extensions) */
  remapped: Map<string, string>;
}

/**
 * Extracted volume info from path
 */
export interface VolumeInfo {
  series: string;
  volume: string;
}

// ============================================
// MOKURO PARSING
// ============================================

/**
 * Read file content as text (compatible with both browser and jsdom)
 */
async function readFileAsText(file: File | Blob): Promise<string> {
  // Try the modern text() method first
  if (typeof file.text === 'function') {
    return file.text();
  }

  // Fallback to FileReader (works in jsdom)
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

/** Page headers read at once: a few kilobytes each, one round trip to the browser process. */
const HEADER_READ_CONCURRENCY = 16;
/** Pages DECODED at once: each is its full bitmap in memory (a 2000×3000 page is 24 MB). */
const DECODE_CONCURRENCY = 2;
/** The size a page is given when neither its header nor a decode tells. */
const UNKNOWN_PAGE_SIZE = { width: 1000, height: 1400 };

/**
 * The pixel size of every page of an image-only volume, in order.
 *
 * From the file's first bytes wherever they say for certain (`image-size.ts`):
 * decoding every page of a volume to learn two numbers allocated the whole
 * volume as bitmaps at once — gigabytes, and most of an import's time on a
 * tablet. Only a page whose header leaves a doubt is decoded, two at a time.
 */
async function pageDimensions(
  files: (File | undefined)[]
): Promise<{ width: number; height: number }[]> {
  const sizes: ({ width: number; height: number } | null)[] = files.map(() => null);
  const each = async (indices: number[], limit: number, run: (index: number) => Promise<void>) => {
    let next = 0;
    const lane = async () => {
      while (next < indices.length) await run(indices[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(limit, indices.length) }, lane));
  };
  const readable = files.flatMap((file, index) => (file && file.size > 0 ? [index] : []));
  await each(readable, HEADER_READ_CONCURRENCY, async (index) => {
    sizes[index] = await readImageSize(files[index]!);
  });
  const undecided = readable.filter((index) => sizes[index] === null);
  await each(undecided, DECODE_CONCURRENCY, async (index) => {
    sizes[index] = await getImageDimensions(files[index]!).catch(() => null);
  });
  return sizes.map((size) => size ?? UNKNOWN_PAGE_SIZE);
}

/**
 * Get image dimensions from a File by decoding it: for the pages whose header
 * does not settle it (`pageDimensions`).
 */
async function getImageDimensions(file: File): Promise<{ width: number; height: number }> {
  // Try createImageBitmap first (most efficient, works in workers too)
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      const { width, height } = bitmap;
      bitmap.close();
      return { width, height };
    } catch {
      // Fall through to Image approach
    }
  }

  // Fallback to Image element (works in browser main thread)
  if (typeof Image !== 'undefined') {
    const img = new Image();
    const imgUrl = URL.createObjectURL(file);
    try {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Failed to load image'));
        img.src = imgUrl;
      });
      return { width: img.naturalWidth, height: img.naturalHeight };
    } finally {
      URL.revokeObjectURL(imgUrl);
    }
  }

  // Default dimensions if we can't determine them
  return { width: 1000, height: 1400 };
}

/**
 * Parse a mokuro JSON file and extract metadata
 *
 * @param file - The mokuro File object
 * @returns Parsed mokuro data
 * @throws If the file is invalid or missing required fields
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export async function parseMokuroFile(file: File): Promise<ParsedMokuro> {
  const text = await readFileAsText(file);
  let data: unknown;

  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Invalid mokuro file: not valid JSON');
  }

  // Validate required fields
  const obj = data as Record<string, unknown>;
  const requiredFields = ['version', 'title', 'title_uuid', 'volume', 'volume_uuid', 'pages'];
  const missingFields = requiredFields.filter((field) => !(field in obj));

  if (missingFields.length > 0) {
    throw new Error(`Invalid mokuro file: missing required fields: ${missingFields.join(', ')}`);
  }

  return {
    version: obj.version as string,
    series: obj.title as string,
    seriesUuid: obj.title_uuid as string,
    volume: obj.volume as string,
    volumeUuid: obj.volume_uuid as string,
    pages: obj.pages as MokuroPage[],
    chars: (obj.chars as number) ?? 0,
    ...(obj.spine_width != null && { spineWidth: obj.spine_width as number }),
    ...(isPlainObject(obj.ocr_engine) ? { ocrEngine: obj.ocr_engine } : {}),
    ...(isPlainObject(obj.edited) ? { edited: obj.edited } : {})
  };
}

// ============================================
// IMAGE MATCHING
// ============================================

/**
 * Get the stem (filename without extension) from a path
 */
function getStem(path: string): string {
  const filename = path.split('/').pop() || path;
  const lastDot = filename.lastIndexOf('.');
  return lastDot > 0 ? filename.slice(0, lastDot) : filename;
}

/**
 * Normalize path for comparison (lowercase, forward slashes)
 */
function normalizePath(path: string): string {
  return path.toLowerCase().replace(/\\/g, '/');
}

/**
 * Match image files to mokuro page paths
 *
 * Matching strategy (in order of preference):
 * 1. Exact path matches (normalized for case and slashes)
 * 2. Stem-based matching (handles extension changes like .png → .webp)
 * 3. Count-based fallback: if name matching fails but counts match,
 *    sort both lists and pair them positionally (handles renamed files)
 *
 * @param pages - Pages from the mokuro file
 * @param files - Map of available image files
 * @returns Match result with matched, missing, extra, and remapped paths
 */
export function matchImagesToPages(
  pages: MokuroPage[],
  files: Map<string, File>
): ImageMatchResult {
  const matched: string[] = [];
  const missing: string[] = [];
  const remapped = new Map<string, string>();

  // Create normalized lookup maps
  const normalizedFiles = new Map<string, string>(); // normalized → original
  const stemFiles = new Map<string, string>(); // stem → original (for extension remapping)

  for (const filePath of files.keys()) {
    normalizedFiles.set(normalizePath(filePath), filePath);
    stemFiles.set(getStem(filePath).toLowerCase(), filePath);
  }

  // Track which files have been used
  const usedFiles = new Set<string>();

  for (const page of pages) {
    const pagePath = page.img_path;
    const normalizedPagePath = normalizePath(pagePath);

    // Try exact match (normalized)
    if (normalizedFiles.has(normalizedPagePath)) {
      const actualPath = normalizedFiles.get(normalizedPagePath)!;
      matched.push(pagePath);
      usedFiles.add(actualPath);
      continue;
    }

    // Try stem-based match (extension remapping)
    const pageStem = getStem(pagePath).toLowerCase();
    if (stemFiles.has(pageStem)) {
      const actualPath = stemFiles.get(pageStem)!;
      if (!usedFiles.has(actualPath)) {
        matched.push(pagePath);
        remapped.set(pagePath, actualPath);
        usedFiles.add(actualPath);
        continue;
      }
    }

    // No match found
    missing.push(pagePath);
  }

  // Find extra files (not referenced in mokuro)
  const extra: string[] = [];
  for (const filePath of files.keys()) {
    if (!usedFiles.has(filePath)) {
      extra.push(filePath);
    }
  }

  // FALLBACK: Count-based matching
  // If name-based matching largely failed but we have the same number of
  // unmatched images as missing pages, assume they correspond positionally.
  // This handles cases where images were renamed after mokuro processing.
  if (missing.length > 0 && missing.length === extra.length) {
    // Only use fallback if most pages failed to match (>50% missing)
    const matchRatio = matched.length / pages.length;
    if (matchRatio < 0.5) {
      // Sort both lists naturally (numeric-aware)
      const sortedMissing = [...missing].sort(naturalSort);
      const sortedExtra = [...extra].sort(naturalSort);

      // Pair them positionally
      for (let i = 0; i < sortedMissing.length; i++) {
        const pagePath = sortedMissing[i];
        const filePath = sortedExtra[i];
        matched.push(pagePath);
        remapped.set(pagePath, filePath);
      }

      // Clear missing and extra since we've matched them all
      missing.length = 0;
      extra.length = 0;
    }
  }

  return { matched, missing, extra, remapped };
}

// ============================================
// VOLUME INFO EXTRACTION
// ============================================

/**
 * Extract series and volume info from a base path
 *
 * Uses sophisticated extraction that handles:
 * - Metadata stripping: "(2023) (Digital) (1r0n)" removed
 * - Volume patterns: "v01", "Vol 1", "第01巻", etc.
 * - Suspect parent detection: "Downloads", "Manga", etc. are skipped
 *
 * @param basePath - The base path of the volume
 * @returns Extracted series and volume names
 */
export function extractVolumeInfo(basePath: string): VolumeInfo {
  if (!basePath) {
    return { series: 'Untitled', volume: 'Untitled' };
  }

  // Use the sophisticated extraction from shared module
  const { seriesTitle, volumeTitle } = extractTitlesFromPath(basePath);

  return {
    series: seriesTitle,
    volume: volumeTitle
  };
}

// ============================================
// PLACEHOLDER IMAGE GENERATION
// ============================================

/**
 * Generate a placeholder image for missing pages
 * Creates a simple gray image with "File Missing" text
 * Falls back to a minimal placeholder if canvas isn't available (e.g., in tests)
 */
function generatePlaceholderImage(filename: string, width = 800, height = 1200): File {
  const outputFilename = filename.split('/').pop() || 'missing.png';

  // Check if we're in an environment without canvas support (e.g., jsdom tests)
  if (typeof document === 'undefined') {
    // Return minimal placeholder for environments without document
    return new File([new ArrayBuffer(0)], outputFilename, { type: 'image/png' });
  }

  // Create a canvas to generate the placeholder
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // If canvas context isn't available, return a minimal placeholder
  if (!ctx) {
    console.warn('Canvas 2D context not available, using minimal placeholder');
    return new File([new ArrayBuffer(0)], outputFilename, { type: 'image/png' });
  }

  // Dark gray background
  ctx.fillStyle = '#2a2a2a';
  ctx.fillRect(0, 0, width, height);

  // Border
  ctx.strokeStyle = '#444';
  ctx.lineWidth = 4;
  ctx.strokeRect(10, 10, width - 20, height - 20);

  // Icon (simple X)
  ctx.strokeStyle = '#666';
  ctx.lineWidth = 8;
  ctx.lineCap = 'round';
  const iconSize = 80;
  const iconX = width / 2;
  const iconY = height / 2 - 60;
  ctx.beginPath();
  ctx.moveTo(iconX - iconSize / 2, iconY - iconSize / 2);
  ctx.lineTo(iconX + iconSize / 2, iconY + iconSize / 2);
  ctx.moveTo(iconX + iconSize / 2, iconY - iconSize / 2);
  ctx.lineTo(iconX - iconSize / 2, iconY + iconSize / 2);
  ctx.stroke();

  // "File Missing" text
  ctx.fillStyle = '#888';
  ctx.font = 'bold 32px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('File Missing', width / 2, height / 2 + 40);

  // Filename text (truncated if too long)
  ctx.font = '16px monospace';
  ctx.fillStyle = '#666';
  const displayName = filename.length > 40 ? '...' + filename.slice(-37) : filename;
  ctx.fillText(displayName, width / 2, height / 2 + 80);

  // Convert canvas to blob synchronously using toDataURL
  const dataUrl = canvas.toDataURL('image/png');
  const byteString = atob(dataUrl.split(',')[1]);
  const mimeString = dataUrl.split(',')[0].split(':')[1].split(';')[0];
  const ab = new ArrayBuffer(byteString.length);
  const ia = new Uint8Array(ab);
  for (let i = 0; i < byteString.length; i++) {
    ia[i] = byteString.charCodeAt(i);
  }
  const blob = new Blob([ab], { type: mimeString });

  return new File([blob], outputFilename, { type: 'image/png' });
}

// ============================================
// CHARACTER COUNT CALCULATION
// ============================================

/**
 * Count characters in a mokuro block
 */
function countBlockChars(block: MokuroBlock): number {
  if (!block.lines || !Array.isArray(block.lines)) {
    return 0;
  }
  return block.lines.reduce((sum, line) => sum + (typeof line === 'string' ? line.length : 0), 0);
}

/**
 * Count characters in a page
 */
function countPageChars(page: MokuroPage): number {
  if (!page.blocks || !Array.isArray(page.blocks)) {
    return 0;
  }
  return page.blocks.reduce((sum, block) => sum + countBlockChars(block), 0);
}

/**
 * Calculate cumulative character counts for pages
 *
 * @param pages - Array of mokuro pages
 * @returns Array of cumulative character counts
 */
function calculateCumulativeChars(pages: MokuroPage[]): number[] {
  const counts: number[] = [];
  let cumulative = 0;

  for (const page of pages) {
    cumulative += countPageChars(page);
    counts.push(cumulative);
  }

  return counts;
}

// ============================================
// MAIN PROCESSING
// ============================================

/**
 * Process a decompressed volume into a format ready for database storage
 *
 * This is the main entry point for volume processing. It handles:
 * 1. Parsing mokuro file (if present)
 * 2. Matching images to pages
 * 3. Generating thumbnails
 * 4. Calculating character counts
 * 5. Creating nested source pairings for discovered archives
 *
 * An image-only volume reviewed at import (#285) is saved under exactly the
 * names and uuid the review chose (`input.importNames`); any other image-only
 * volume (a cloud download) is named by the cleaned-up path extraction.
 *
 * @param input - Decompressed volume data
 * @returns Processed volume ready for database
 */
/**
 * The page the cover will be made from, as far as can be told before the pages
 * have been checked and matched: the same choice the real one makes below.
 */
function likelyCoverPath(
  files: Map<string, File>,
  mokuro: ParsedMokuro | null
): string | undefined {
  const paths = Array.from(files.keys());
  const named = paths.find((path) => path.toLowerCase().includes('cover'));
  if (named) return named;
  if (!mokuro) return paths.sort(naturalSort)[0];
  const first = mokuro.pages[0]?.img_path;
  if (first === undefined) return undefined;
  // Under the name the matching will give it (another folder, another extension).
  const path = matchImagesToPages(mokuro.pages, files).remapped.get(first) ?? first;
  return files.has(path) ? path : undefined;
}

/**
 * Start on the cover thumbnail while the pages are still being checked: decoding
 * a page is the longest single step of a small import, and it needs nothing the
 * check produces but this one file. `null` when it cannot be made this way —
 * the caller then makes it the ordinary way, as it does when the guess was wrong.
 */
function startCoverThumbnail(
  files: Map<string, File>,
  mokuro: ParsedMokuro | null
): { path: string; thumbnail: Promise<ThumbnailResult | null> } | null {
  const path = likelyCoverPath(files, mokuro);
  const file = path === undefined ? undefined : files.get(path);
  if (path === undefined || !file || file.size === 0) return null;
  return {
    path,
    thumbnail: toRasterImageFile(file, file.name)
      .then((cover) => (cover ? generateThumbnail(cover) : null))
      .catch(() => null)
  };
}

/**
 * The volume's images, each typed by its magic bytes — raster formats only.
 *
 * Every install path (local files, archives, cloud downloads, deep links)
 * converges here, so this is where an image's stored type is decided. An
 * archive entry arrives untyped and a loose file with whatever its extension
 * implied; neither is trusted. A non-empty file that is not a supported raster
 * format (SVG, HTML, anything else) is left out with a warning, so a volume's
 * OCR treats it as a missing page. An empty file carries no bytes to sniff and
 * none to run: it keeps its place, labelled by its name's raster type. A file
 * that cannot be READ is no verdict on its format: the import fails
 * (`ArchiveUnreadableError`) instead of saving a volume without that page.
 */
export async function keepRasterImages(
  imageFiles: Map<string, File>
): Promise<{ images: Map<string, File>; rejected: string[] }> {
  const entries = await Promise.all(
    Array.from(imageFiles, async ([path, file]): Promise<[string, File | null]> => {
      try {
        if (file.size === 0) {
          // A file that is gone looks empty too; reading it tells.
          await file.arrayBuffer();
          const type = rasterTypeForName(file.name) ?? rasterTypeForName(path) ?? 'image/png';
          return [
            path,
            file.type === type
              ? file
              : new File([file], file.name, { type, lastModified: file.lastModified })
          ];
        }
        const image = await toRasterImageFile(file, file.name);
        // Not an image, or a file cut short meanwhile: then its end is gone too.
        if (!image) await readSource(file, file.size - 1, file.size);
        return [path, image];
      } catch (error) {
        console.warn(`Could not read image ${path}:`, error);
        throw error instanceof ArchiveUnreadableError ? error : new ArchiveUnreadableError(error);
      }
    })
  );
  const images = new Map<string, File>();
  const rejected: string[] = [];
  for (const [path, file] of entries) {
    if (file) images.set(path, file);
    else rejected.push(path);
  }
  if (rejected.length > 0) {
    console.warn(
      `Skipped ${rejected.length} file(s) that are not a supported raster image (${RASTER_FORMAT_NAMES}):`,
      rejected
    );
  }
  return { images, rejected };
}

export async function processVolume(input: DecompressedVolume): Promise<ProcessedVolume> {
  const { mokuroFile, basePath, sourceType, nestedArchives } = input;
  const titlePath = input.titlePath ?? basePath;

  // The cover before anything else that reads pages, when its page is already
  // known (no OCR, or OCR the caller parsed): a browser serves file reads in the
  // order they were asked for, and the check below asks for every page at once.
  const coverKnown = !input.thumbnailSidecar && (!mokuroFile || !!input.parsedMokuro);
  let earlyCover = coverKnown
    ? startCoverThumbnail(input.imageFiles, input.parsedMokuro ?? null)
    : null;

  // Raster images only, typed by their bytes (see `keepRasterImages`). Started
  // now and awaited below: a read per page, which the OCR's own reading and
  // hashing need not wait behind. (A failure is thrown where it is awaited.)
  const rasterImages = keepRasterImages(input.imageFiles);
  rasterImages.catch(() => {});
  let thumbnailSidecar: File | null = null;
  if (input.thumbnailSidecar) {
    thumbnailSidecar = await toRasterImageFile(
      input.thumbnailSidecar,
      input.thumbnailSidecar.name
    ).catch(() => null);
    if (!thumbnailSidecar) {
      console.warn(
        'Thumbnail sidecar is not a supported raster image; the cover is built from the pages:',
        input.thumbnailSidecar.name
      );
    } else if (await isBlankCover(thumbnailSidecar)) {
      console.warn(
        'Thumbnail sidecar is blank; the cover is built from the pages:',
        input.thumbnailSidecar.name
      );
      thumbnailSidecar = null;
    }
  }

  // Parse mokuro or extract info from path
  let mokuroData: ParsedMokuro | null = null;
  let volumeInfo: VolumeInfo;
  let isImageOnly = false;

  // The identity of the bytes the primary OCR comes from (`mokuro_sha256`):
  // these exact bytes, whichever path delivered them — an imported file, an
  // archive entry, a cloud sidecar (already gunzipped), a deep link's fetch.
  let mokuroSha256: string | undefined;
  // What the file says made its OCR (or that a person did), with a digest of
  // the FILE's pages: taken before the image matching below remaps any
  // `img_path`.
  let ocrProvenance: OcrProvenance | undefined;
  if (mokuroFile) {
    const [parsed, sha256] = await Promise.all([
      input.parsedMokuro ?? parseMokuroFile(mokuroFile),
      sha256Hex(mokuroFile)
    ]);
    mokuroData = parsed;
    mokuroSha256 = sha256;
    ocrProvenance = await provenanceOfFile(mokuroData, mokuroData.pages);
    volumeInfo = {
      series: mokuroData.series,
      volume: mokuroData.volume
    };
  } else {
    // Image-only volume
    isImageOnly = true;
    if (input.importNames) {
      volumeInfo = { series: input.importNames.series, volume: input.importNames.volume };
    } else {
      volumeInfo = extractVolumeInfo(basePath);
    }
  }

  if (!coverKnown && !thumbnailSidecar) {
    earlyCover = startCoverThumbnail(input.imageFiles, mokuroData);
  }
  const { images: imageFiles } = await rasterImages;

  // Match images to pages
  let matchResult: ImageMatchResult;
  let pages: ProcessedPage[];
  let pageCount: number;
  let totalChars: number;

  if (mokuroData) {
    matchResult = matchImagesToPages(mokuroData.pages, imageFiles);

    // Calculate cumulative character counts
    const cumulativeCounts = calculateCumulativeChars(mokuroData.pages);

    // Create processed pages (preserve all mokuro page fields)
    pages = mokuroData.pages.map((page, index) => ({
      version: page.version,
      img_width: page.img_width,
      img_height: page.img_height,
      img_path: matchResult.remapped.get(page.img_path) || page.img_path,
      blocks: page.blocks,
      cumulativeChars: cumulativeCounts[index]
    }));

    pageCount = mokuroData.pages.length;
    totalChars = mokuroData.chars || cumulativeCounts[cumulativeCounts.length - 1] || 0;
  } else {
    // Image-only: sort images and create minimal pages with dimensions
    const sortedImages = Array.from(imageFiles.keys()).sort(naturalSort);

    const sizes = await pageDimensions(sortedImages.map((imgPath) => imageFiles.get(imgPath)));
    pages = sortedImages.map((imgPath, index) => ({
      img_path: imgPath,
      img_width: sizes[index].width,
      img_height: sizes[index].height,
      blocks: [],
      cumulativeChars: 0
    }));

    matchResult = {
      matched: sortedImages,
      missing: [],
      extra: [],
      remapped: new Map()
    };

    pageCount = sortedImages.length;
    totalChars = 0;
  }

  // Generate thumbnail from first image
  let thumbnail: Blob | null = null;
  let thumbnailWidth = 0;
  let thumbnailHeight = 0;

  // First try to find a file with "cover" in the name (case-insensitive)
  let coverImagePath: string | undefined;
  const imagePaths = Array.from(imageFiles.keys());

  coverImagePath = imagePaths.find((path) => path.toLowerCase().includes('cover'));

  // If no cover file found, use the first page (already sorted)
  if (!coverImagePath && pages.length > 0) {
    coverImagePath = pages[0]?.img_path;
  }

  const firstImage = coverImagePath ? imageFiles.get(coverImagePath) : null;

  // If a thumbnail sidecar is provided, use it directly as the local cover thumbnail.
  // This preserves externally curated covers and skips generation from page images.
  if (thumbnailSidecar) {
    thumbnail = thumbnailSidecar;
    try {
      const dims = await getImageDimensions(thumbnailSidecar);
      thumbnailWidth = dims.width;
      thumbnailHeight = dims.height;
    } catch (error) {
      // Keep sidecar as-is even if dimension probing fails.
      // Use first page dimensions as a best-effort fallback to avoid triggering
      // background thumbnail regeneration that would overwrite custom covers.
      console.warn('Failed to read sidecar thumbnail dimensions; keeping sidecar as-is:', error);
      thumbnailWidth = pages[0]?.img_width || 1;
      thumbnailHeight = pages[0]?.img_height || 1;
    }
  } else if (firstImage) {
    try {
      const result =
        (earlyCover && earlyCover.path === coverImagePath ? await earlyCover.thumbnail : null) ??
        (await generateThumbnail(firstImage));
      thumbnail = result.file;
      thumbnailWidth = result.width;
      thumbnailHeight = result.height;
    } catch (error) {
      console.warn('Failed to generate thumbnail:', error);
    }
  }

  // Create file data (use matched files + extra files)
  const files: Record<string, File> = {};
  for (const [path, file] of imageFiles) {
    files[path] = file;
  }

  // Generate placeholder images for missing files
  // Build a lookup map for page dimensions to avoid O(n²) lookups
  const pageDimensionsMap = new Map<string, { width?: number; height?: number }>();
  if (mokuroData) {
    for (const page of mokuroData.pages) {
      pageDimensionsMap.set(page.img_path, {
        width: page.img_width,
        height: page.img_height
      });
    }
  }

  for (const missingPath of matchResult.missing) {
    const dimensions = pageDimensionsMap.get(missingPath);
    const width = dimensions?.width || 800;
    const height = dimensions?.height || 1200;
    files[missingPath] = generatePlaceholderImage(missingPath, width, height);
  }

  // Create mismatch warning if needed
  let mismatchWarning: string | undefined;
  if (matchResult.missing.length > 0) {
    mismatchWarning = `Missing images: ${matchResult.missing.join(', ')}`;
  }

  // Create nested sources for discovered archives
  const nestedSources: PairedSource[] = nestedArchives.map((archiveFile) => {
    const archiveSource: ArchiveSource = {
      type: 'archive',
      file: archiveFile
    };

    const archiveStem = archiveFile.name.replace(/\.(zip|cbz|cbr|rar|7z)$/i, '');

    return {
      id: generateUUID(),
      mokuroFile: null,
      source: archiveSource,
      basePath: archiveStem,
      titlePath: `${titlePath}/${archiveStem}`,
      estimatedSize: archiveFile.size * 2.5,
      imageOnly: false
    };
  });

  // Build metadata
  // For image-only volumes, use deterministic series UUID based on extracted series name
  // This ensures volumes from the same series are grouped together
  let seriesUuid: string;
  let seriesName: string;

  if (mokuroData) {
    seriesUuid = mokuroData.seriesUuid;
    seriesName = volumeInfo.series;
  } else {
    // Image-only: the reviewed series, else the extracted one, and a
    // deterministic UUID from that name
    seriesName = input.importNames ? volumeInfo.series : extractSeriesName(basePath);
    seriesUuid = generateDeterministicUUID(seriesName);
  }

  // Generate deterministic volume UUID from series + volume name
  // This ensures the same volume gets the same UUID across devices.
  // A reviewed image-only volume carries its uuid: its literal location's, or
  // the row the library already has for it (#285).
  const volumeUuid =
    mokuroData?.volumeUuid ||
    (!mokuroData && input.importNames
      ? input.importNames.uuid
      : generateDeterministicUUID(`${seriesName}/${volumeInfo.volume}`));

  const metadata: ProcessedMetadata = {
    volumeUuid,
    seriesUuid,
    series: seriesName,
    volume: volumeInfo.volume,
    mokuroVersion: mokuroData?.version,
    pageCount,
    chars: totalChars,
    thumbnail,
    thumbnailWidth,
    thumbnailHeight,
    mismatchWarning,
    missingPages: matchResult.missing.length > 0 ? matchResult.missing.length : undefined,
    missingPagePaths: matchResult.missing.length > 0 ? matchResult.missing : undefined,
    imageOnly: isImageOnly,
    ...(!mokuroData && input.importNames?.restore ? { keepStoredTitles: true } : {}),
    sourceType,
    spineWidth: mokuroData?.spineWidth,
    ...(mokuroSha256 ? { mokuroSha256 } : {}),
    ...(ocrProvenance ? { ocrProvenance } : {})
  };

  return {
    metadata,
    ocrData: {
      volume_uuid: metadata.volumeUuid,
      pages
    },
    fileData: {
      volume_uuid: metadata.volumeUuid,
      files
    },
    nestedSources
  };
}
