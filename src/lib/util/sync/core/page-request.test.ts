import { describe, expect, it, vi } from 'vitest';
import { abortable, otherFoldersOf, readBody, throwIfAborted } from './page-request';

describe('abortable', () => {
  it('hands on what the work answers or rejects with', async () => {
    const { signal } = new AbortController();
    await expect(abortable(signal, Promise.resolve(1))).resolves.toBe(1);
    await expect(abortable(undefined, Promise.resolve(2))).resolves.toBe(2);
    await expect(abortable(signal, Promise.reject(new Error('no')))).rejects.toThrow('no');
  });

  it('rejects with the reason of the signal, before the work ends', async () => {
    const control = new AbortController();
    const waiting = abortable(control.signal, new Promise(() => {}));
    control.abort(new Error('turned the page'));
    await expect(waiting).rejects.toThrow('turned the page');
    await expect(abortable(control.signal, new Promise(() => {}))).rejects.toThrow('turned');
    expect(() => throwIfAborted(control.signal)).toThrow('turned the page');
    expect(() => throwIfAborted(undefined)).not.toThrow();
  });
});

describe('readBody', () => {
  it('tells about every piece', async () => {
    const pieces = [new Uint8Array([1, 2]), new Uint8Array([3])];
    const read = vi.fn(async () =>
      pieces.length > 0 ? { done: false, value: pieces.shift() } : { done: true }
    );
    const onBytes = vi.fn();
    const response = { body: { getReader: () => ({ read }) } } as unknown as Response;
    expect((await readBody(response, onBytes)).flatMap((piece) => [...piece])).toEqual([1, 2, 3]);
    expect(onBytes).toHaveBeenCalledTimes(2);
  });

  it('reads an answer without a stream whole', async () => {
    const response = {
      body: null,
      arrayBuffer: async () => new Uint8Array([7]).buffer
    } as unknown as Response;
    expect(await readBody(response)).toEqual([new Uint8Array([7])]);
  });
});

describe('otherFoldersOf', () => {
  it('names subfolders with files that no listing tells about', () => {
    const files = ['S/Vol 1/001.jpg', 'S/Box/a.cbz', 'S/Notes/a/b.txt', 'S/@eaDir/x', 'S/v.cbz'];
    const verdicts = new Map([['S/Vol 1', 'pages' as const]]);
    expect(otherFoldersOf('S', [...files, 'Other/x/y.txt'], (p) => verdicts.get(p))).toEqual([
      'Notes'
    ]);
  });

  it('works below a title with a slash', () => {
    expect(otherFoldersOf('A/B', ['A/B/x.cbz', 'A/B/c/d.txt'], () => undefined)).toEqual(['c']);
  });
});
