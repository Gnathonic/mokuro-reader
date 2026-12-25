import { describe, expect, it } from 'vitest';
import { sameVersion } from './page-version';

const DATE = '2026-01-01T00:00:00Z';

describe('sameVersion', () => {
  it('goes by the revision, else by size and date', () => {
    expect(sameVersion({ size: 1, revision: 'a' }, { size: 2, revision: 'a' })).toBe(true);
    expect(sameVersion({ size: 1, revision: 'a' }, { size: 1, revision: 'b' })).toBe(false);
    expect(sameVersion({ size: 1, modifiedTime: DATE }, { size: 1, modifiedTime: DATE })).toBe(
      true
    );
    expect(sameVersion({ size: 1, modifiedTime: DATE }, { size: 2, modifiedTime: DATE })).toBe(
      false
    );
    expect(sameVersion({ size: 1, modifiedTime: DATE }, { size: 1 })).toBe(false);
  });

  it('sees no other version in a listing of names alone', () => {
    const names = { size: 0 };
    expect(sameVersion({ size: 9, modifiedTime: DATE }, names)).toBe(true);
    expect(sameVersion(names, { size: 9, modifiedTime: DATE, revision: 'a' })).toBe(true);
    expect(sameVersion(names, names)).toBe(true);
  });
});
