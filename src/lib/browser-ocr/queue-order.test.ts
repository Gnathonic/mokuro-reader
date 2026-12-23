import { describe, expect, it } from 'vitest';
import { pagePriority, pickNextPage } from './queue-order';

describe('queue-order', () => {
  it('radiates outward from anchor with immediate forward lookahead', () => {
    const remaining = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const order: number[] = [];
    for (;;) {
      const next = pickNextPage(remaining, 4);
      if (next === null) break;
      order.push(next);
      remaining.delete(next);
    }
    expect(order).toEqual([4, 5, 6, 3, 7, 2, 8, 1, 9, 0]);
  });

  it('dynamically reorders when the anchor jumps mid-volume', () => {
    const remaining = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const picked: number[] = [];
    let anchor = 1;
    // Pick first two around page 1
    for (let k = 0; k < 2; k++) {
      const n = pickNextPage(remaining, anchor)!;
      picked.push(n);
      remaining.delete(n);
    }
    // User jumps to page 8
    anchor = 8;
    for (let k = 0; k < 3; k++) {
      const n = pickNextPage(remaining, anchor)!;
      picked.push(n);
      remaining.delete(n);
    }
    expect(picked).toEqual([1, 2, 8, 9, 7]);
  });

  it('handles start and end boundaries cleanly', () => {
    expect(pagePriority(0, 0)).toBe(0);
    expect(pickNextPage(new Set([0, 1, 2]), 0)).toBe(0);
    expect(pickNextPage(new Set([0, 1, 2]), 2)).toBe(2);
    expect(pickNextPage(new Set(), 0)).toBeNull();
  });
});
