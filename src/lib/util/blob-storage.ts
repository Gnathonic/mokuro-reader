/**
 * Does this ENGINE's IndexedDB keep the Blobs it is given: a copy of its own of exactly
 * their bytes, made by the time the transaction completes, whose file stays while anything
 * still reads from it? Blink and Gecko do; WebKit does not (`storesBlobsFaithfully` in
 * `import/archive-reader.ts`, `ownedCovers` in `catalog/owned-cover.ts`).
 */
export function engineStoresBlobsFaithfully(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  // Every browser on iOS is WebKit, whatever it calls itself — but none of them
  // say "Chrome/" or "Firefox/" (they are CriOS, FxiOS, EdgiOS).
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return false;
  // "Chrome/", "HeadlessChrome/", "Chromium/": no word boundary before it.
  return /Chrom(e|ium)\/\d/.test(ua) || /\bFirefox\/\d/.test(ua);
}
