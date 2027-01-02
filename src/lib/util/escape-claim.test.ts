import { describe, expect, it } from 'vitest';
import { claimEscape, escapeClaimed } from './escape-claim';

describe('escape claims', () => {
  it('asks each claim at the time of the key, and forgets one that is released', () => {
    let editing = false;
    const release = claimEscape(() => editing);
    const releaseOther = claimEscape(() => false);
    expect(escapeClaimed()).toBe(false);
    editing = true;
    expect(escapeClaimed()).toBe(true);
    release();
    expect(escapeClaimed()).toBe(false);
    releaseOther();
  });
});
