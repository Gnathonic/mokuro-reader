import { describe, expect, it, vi } from 'vitest';
import { BLANK_COVERS, NOT_BLANK, blankCoverBytes } from './__fixtures__/blank-covers';
import { isBlankCover, mayBeBlankCover } from './blank-cover';

const cover = (bytes: Uint8Array<ArrayBuffer>) => new File([bytes], 'cover.webp');

describe('isBlankCover', () => {
  it('the fixture is the reported file, to the byte count', () => {
    expect(blankCoverBytes().length).toBe(268);
  });

  it.each(Object.entries(BLANK_COVERS))('is a blank one: %s', async (_name, bytes) => {
    expect(await isBlankCover(cover(bytes()))).toBe(true);
  });

  it.each(Object.entries(NOT_BLANK))('is not: %s', async (_name, bytes) => {
    expect(await isBlankCover(cover(bytes()))).toBe(false);
  });

  it('is not: no cover, an empty file, a cut-off one, another format', async () => {
    expect(await isBlankCover(undefined)).toBe(false);
    expect(await isBlankCover(new File([], 'cover.webp'))).toBe(false);
    // The bytes that decide end at 43.
    for (let length = 1; length < 43; length++) {
      expect(await isBlankCover(cover(blankCoverBytes().slice(0, length))), `${length}`).toBe(
        false
      );
    }
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    expect(await isBlankCover(cover(png))).toBe(false);
  });

  it('never reads a file too large to be one', async () => {
    const large = new File([blankCoverBytes(), new Uint8Array(1000)], 'cover.webp');
    const read = vi.spyOn(large, 'arrayBuffer');
    expect(await isBlankCover(large)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('is not: a file that cannot be read', async () => {
    const lost = cover(blankCoverBytes());
    vi.spyOn(lost, 'arrayBuffer').mockRejectedValue(new Error('NotReadableError'));
    expect(await isBlankCover(lost)).toBe(false);
  });
});

it('mayBeBlankCover asks the size alone, and an unknown one is no suspect', () => {
  expect(mayBeBlankCover(268)).toBe(true);
  expect(mayBeBlankCover(752)).toBe(true);
  expect(mayBeBlankCover(1000)).toBe(false);
  expect(mayBeBlankCover(4)).toBe(false);
  expect(mayBeBlankCover(0)).toBe(false);
  expect(mayBeBlankCover(undefined)).toBe(false);
});
