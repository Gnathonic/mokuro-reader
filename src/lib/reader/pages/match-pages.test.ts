import { describe, expect, it } from 'vitest';
import type { Page } from '#lib/types/index.js';
import { matchPages } from './match-pages';

const pages = (...paths: string[]) => paths.map((img_path) => ({ img_path }) as Page);
const files = (...names: string[]) => names.map((name) => ({ name }));
const names = (result: { items: ({ name: string } | undefined)[] }) =>
  result.items.map((item) => item?.name);

describe('matchPages', () => {
  it('matches by path, and leaves a gap where an image is missing', () => {
    const result = matchPages(files('001.jpg', '003.jpg'), pages('001.jpg', '002.jpg', '003.jpg'));
    expect(names(result)).toEqual(['001.jpg', undefined, '003.jpg']);
    expect(result.missing).toEqual([1]);
  });

  it('matches by basename, by path without extension, and by basename without extension', () => {
    expect(names(matchPages(files('001.jpg', '002.jpg'), pages('x/001.jpg', 'x/002.jpg')))).toEqual(
      ['001.jpg', '002.jpg']
    );
    expect(names(matchPages(files('a/1.webp', 'b/1.webp'), pages('a/1.png', 'b/1.png')))).toEqual([
      'a/1.webp',
      'b/1.webp'
    ]);
    expect(names(matchPages(files('1.webp', '3.webp'), pages('x/1.png', 'x/2.png', 'x/3.png')))) //
      .toEqual(['1.webp', undefined, '3.webp']);
  });

  it('keeps the strategy with the most matches', () => {
    // One name happens to match whole; the rest only without their extension.
    const result = matchPages(
      files('1.jpg', '2.webp', '3.webp'),
      pages('1.jpg', '2.jpg', '3.jpg', '4.jpg')
    );
    expect(names(result)).toEqual(['1.jpg', '2.webp', '3.webp', undefined]);
  });

  it('never gives one image to two pages, whatever the count says', () => {
    // By basename the one `1.jpg` would fill both chapters, two matches for one.
    const result = matchPages(files('ch1/1.jpg'), pages('ch1/1.jpg', 'ch2/1.jpg'));
    expect(names(result)).toEqual(['ch1/1.jpg', undefined]);
    expect(result.missing).toEqual([1]);
  });

  it('takes a name two images share for no match', () => {
    const result = matchPages(
      files('a/1.jpg', 'b/1.jpg', 'a/2.jpg'),
      pages('x/1.jpg', 'x/2.jpg', 'x/3.jpg', 'x/4.jpg')
    );
    expect(names(result)).toEqual([undefined, 'a/2.jpg', undefined, undefined]);
  });

  it('uses the file order only when no name matches and the counts agree', () => {
    expect(names(matchPages(files('p10.jpg', 'p9.jpg'), pages('a.jpg', 'b.jpg')))).toEqual([
      'p9.jpg',
      'p10.jpg'
    ]);
    const short = matchPages(files('p9.jpg'), pages('a.jpg', 'b.jpg'));
    expect(names(short)).toEqual([undefined, undefined]);
    expect(short.missing).toEqual([0, 1]);
  });

  it('sees through URL encoding, backslashes and decomposed names', () => {
    const composed = '\u304c 1.jpg';
    const result = matchPages(
      files(`scans/${composed.normalize('NFD')}`, 'scans/b.jpg'),
      pages(`scans\\${encodeURIComponent(composed)}`, 'scans/b.jpg', 'scans/c.jpg')
    );
    expect(result.missing).toEqual([2]);
  });
});
