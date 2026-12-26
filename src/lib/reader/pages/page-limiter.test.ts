import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageLimiter, type PageLevel } from './page-limiter';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const ticket = (level: PageLevel, rank = 0) => ({ level, rank });
const settle = () => vi.advanceTimersByTimeAsync(0);

/** Takes slots and notes the order they were given in. */
function runner(limiter: PageLimiter) {
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const refused: string[] = [];
  return {
    started,
    refused,
    take(name: string, t: { level: PageLevel; rank: number }) {
      limiter.take(t).then(
        (free) => {
          started.push(name);
          release.set(name, free);
        },
        () => refused.push(name)
      );
      return t;
    },
    async free(name: string) {
      release.get(name)!();
      await settle();
    }
  };
}

describe('PageLimiter', () => {
  it('keeps one slot for visible pages', async () => {
    const limiter = new PageLimiter(3);
    const run = runner(limiter);
    for (const name of ['a', 'b', 'c']) run.take(name, ticket('ahead'));
    await settle();
    expect(run.started).toEqual(['a', 'b']);
    run.take('page', ticket('visible'));
    await settle();
    expect(run.started).toEqual(['a', 'b', 'page']);
  });

  it('gives a free slot to visible, then ahead, then behind, then an install', async () => {
    const limiter = new PageLimiter(2);
    const run = runner(limiter);
    run.take('first', ticket('visible'));
    run.take('second', ticket('visible'));
    await settle();
    run.take('install', ticket('install'));
    run.take('behind', ticket('behind'));
    run.take('ahead far', ticket('ahead', 2));
    run.take('ahead near', ticket('ahead', 1));
    run.take('visible', ticket('visible'));
    await run.free('first');
    await run.free('second');
    for (const name of ['ahead near', 'ahead far', 'behind']) await run.free(name);
    expect(run.started.slice(2)).toEqual([
      'visible',
      'ahead near',
      'ahead far',
      'behind',
      'install'
    ]);
  });

  it('starts a waiting page at once when it becomes visible', async () => {
    const limiter = new PageLimiter(2);
    const run = runner(limiter);
    run.take('install', ticket('install'));
    const next = run.take('next', ticket('ahead'));
    await settle();
    expect(run.started).toEqual(['install']);
    next.level = 'visible';
    limiter.moved();
    await settle();
    expect(run.started).toEqual(['install', 'next']);
  });

  it('starts a visible page beside pages that were left while they loaded, one at a time', async () => {
    const limiter = new PageLimiter(2);
    const run = runner(limiter);
    const left = [run.take('a', ticket('visible')), run.take('b', ticket('visible', 1))];
    await settle();
    run.take('second', ticket('visible', 1));
    const jump = run.take('jump', ticket('visible'));
    await settle();
    expect(run.started).toEqual(['a', 'b']);
    for (const page of left) page.level = 'behind';
    limiter.moved();
    await settle();
    expect(run.started).toEqual(['a', 'b', 'jump']);

    // Flipping on does not pile up requests.
    jump.level = 'behind';
    limiter.moved();
    await settle();
    expect(run.started).toEqual(['a', 'b', 'jump']);
    await run.free('a');
    expect(run.started).toEqual(['a', 'b', 'jump', 'second']);
  });

  it('drops a page that waits, and never one that runs', async () => {
    const limiter = new PageLimiter(2);
    const run = runner(limiter);
    const running = run.take('running', ticket('ahead'));
    const waiting = run.take('waiting', ticket('ahead'));
    await settle();
    expect(limiter.drop(running)).toBe(false);
    expect(limiter.drop(waiting)).toBe(true);
    await run.free('running');
    expect(run.started).toEqual(['running']);
    expect(run.refused).toEqual(['waiting']);
  });

  it('pauses everything but visible pages', async () => {
    const limiter = new PageLimiter(4);
    const run = runner(limiter);
    limiter.pause(5000);
    run.take('ahead', ticket('ahead'));
    run.take('install', ticket('install'));
    run.take('visible', ticket('visible'));
    await settle();
    expect(run.started).toEqual(['visible']);
    await vi.advanceTimersByTimeAsync(4999);
    expect(run.started).toEqual(['visible']);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.started).toEqual(['visible', 'ahead', 'install']);
  });

  it('counts a page that runs for long no more: it may never end', async () => {
    const limiter = new PageLimiter(1, 1000);
    const run = runner(limiter);
    run.take('silent', ticket('visible'));
    run.take('beside', ticket('visible', 1));
    run.take('ahead', ticket('ahead'));
    await vi.advanceTimersByTimeAsync(999);
    expect(run.started).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.started).toEqual(['silent', 'beside']);
    await run.free('beside');
    expect(run.started).toEqual(['silent', 'beside', 'ahead']);
    // Its slot was given back already.
    run.take('next', ticket('ahead', 1));
    await run.free('silent');
    expect(run.started).toHaveLength(3);
  });

  it('counts a slot given back twice once', async () => {
    const limiter = new PageLimiter(1);
    const run = runner(limiter);
    run.take('a', ticket('visible'));
    await settle();
    await run.free('a');
    await run.free('a');
    run.take('b', ticket('visible'));
    run.take('c', ticket('visible'));
    await settle();
    expect(run.started).toEqual(['a', 'b']);
  });
});
