import type { PageAccess, ProviderType } from '#lib/util/sync/provider-interface.js';

/** What a page is wanted for, most urgent first. */
export const PAGE_LEVELS = ['visible', 'ahead', 'behind', 'install'] as const;
export type PageLevel = (typeof PAGE_LEVELS)[number];

/** A place in the line. Its owner may change both; {@link PageLimiter.moved} says so. */
export interface PageTicket {
  level: PageLevel;
  /** Smaller first, within one level. */
  rank: number;
}

export function comesBefore(a: PageTicket, b: PageTicket): boolean {
  const levels = PAGE_LEVELS.indexOf(a.level) - PAGE_LEVELS.indexOf(b.level);
  return levels === 0 ? a.rank < b.rank : levels < 0;
}

/**
 * How many pages of one provider load at once, and which one is next. One slot
 * is always kept for a visible page: whatever loads ahead or installs, a page
 * turn never waits for it. Pages that were visible when they started can hold
 * every slot after a jump: then one visible page starts beside them.
 */
export class PageLimiter {
  private readonly waiting = new Map<
    PageTicket,
    { start: (release: () => void) => void; refuse: (reason: unknown) => void }
  >();
  private readonly running = new Set<PageTicket>();
  private pausedUntil = 0;

  /** After `patienceMs` a page does not count any more: it may never end, and others wait. */
  constructor(
    private readonly limit: number,
    private readonly patienceMs?: number
  ) {}

  /** Resolves with the function that gives the slot back. */
  take(ticket: PageTicket): Promise<() => void> {
    return new Promise((start, refuse) => {
      this.waiting.set(ticket, { start, refuse });
      this.next();
    });
  }

  /** Leave the line. False: it is not in it (it runs already). */
  drop(ticket: PageTicket): boolean {
    const held = this.waiting.get(ticket);
    if (!held) return false;
    this.waiting.delete(ticket);
    held.refuse(new DOMException('No longer wanted', 'AbortError'));
    return true;
  }

  /** A ticket's level or rank changed. */
  moved(): void {
    this.next();
  }

  /** The server asked for a rest: for this long only visible pages start. */
  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
    setTimeout(() => this.next(), ms);
  }

  private next(): void {
    while (this.running.size <= this.limit) {
      const ticket = this.first();
      if (!ticket) return;
      if (this.running.size === this.limit) {
        const someVisible = [...this.running].some(({ level }) => level === 'visible');
        if (ticket.level !== 'visible' || someVisible) return;
      }
      const { start } = this.waiting.get(ticket)!;
      this.waiting.delete(ticket);
      this.running.add(ticket);
      const giveBack = () => {
        clearTimeout(timer);
        if (this.running.delete(ticket)) this.next();
      };
      const timer = this.patienceMs && setTimeout(giveBack, this.patienceMs);
      start(giveBack);
    }
  }

  private first(): PageTicket | undefined {
    let first: PageTicket | undefined;
    for (const ticket of this.waiting.keys()) {
      if (!first || comesBefore(ticket, first)) first = ticket;
    }
    if (!first || first.level === 'visible') return first;
    const others = [...this.running].filter(({ level }) => level !== 'visible').length;
    const free = others < Math.max(1, this.limit - 1) && Date.now() >= this.pausedUntil;
    return free ? first : undefined;
  }
}

/** Where one page at a time is read, one that hangs (a network share that is gone) would stop them all. */
const LOCAL_PATIENCE_MS = 1000;

const limiters = new Map<ProviderType, PageLimiter>();

/** The one limiter of a provider: the open volume and installs share it. */
export function limiterOf(type: ProviderType, access: PageAccess): PageLimiter {
  let limiter = limiters.get(type);
  if (!limiter) {
    const patience = type === 'filesystem' ? LOCAL_PATIENCE_MS : undefined;
    limiters.set(type, (limiter = new PageLimiter(access.concurrency, patience)));
  }
  return limiter;
}

/** Test-only: a limiter outlives its test. */
export function _resetLimitersForTests(): void {
  limiters.clear();
}
