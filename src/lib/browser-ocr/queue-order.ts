/**
 * Priority order for in-browser OCR pages radiating outward from the user's
 * current reading position (`anchor`, 0-based):
 *
 *   anchor, anchor+1, anchor+2, anchor-1, anchor+3, anchor-2, anchor+4, ...
 *
 * Prioritizes the current page and immediate next two pages (covering 2-page
 * spreads and the next page turn), then radiates evenly to both ends of the
 * volume. Calling `pickNextPage` whenever a worker becomes free dynamically
 * reorders remaining pages whenever the user flips or jumps to a new page.
 *
 * Pure.
 */

export function pagePriority(index: number, anchor: number): number {
  const d = index - anchor;
  if (d === 0) return 0;
  if (d === 1) return 1;
  if (d === 2) return 2;
  if (d > 2) return 2 * d - 2;
  return 2 * -d + 1;
}

export function pickNextPage(remaining: ReadonlySet<number>, anchor: number): number | null {
  let best: number | null = null;
  let bestScore = Infinity;
  for (const index of remaining) {
    const score = pagePriority(index, anchor);
    if (score < bestScore || (score === bestScore && best !== null && index < best)) {
      best = index;
      bestScore = score;
    }
  }
  return best;
}
