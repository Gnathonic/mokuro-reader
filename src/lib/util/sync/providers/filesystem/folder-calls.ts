/**
 * Chrome on Android works the calls to a picked folder off one after another, each of them
 * slowly. A tablet may call itself a Linux desktop. But its main pointer is a finger, where
 * a laptop with a touch screen has its touchpad.
 */
export function worksCallsOffOneByOne(): boolean {
  if (typeof navigator === 'undefined' || !(navigator.maxTouchPoints > 0)) return false;
  if (/android/i.test(navigator.userAgent)) return true;
  return /linux/i.test(navigator.userAgent) && matchMedia('(pointer: coarse)').matches;
}

/** The browser reads a file's bytes after the call that found it: they are waited for as well. */
const AFTER_URGENT_MS = 150;
/**
 * The reader has the names of a volume's pages now, and comes to its first page after the text
 * and the positions: up to 2.5 s in an emulator slowed down. {@link FolderCalls.page} ends this wait.
 */
export const BEFORE_FIRST_PAGE_MS = 10_000;
/** So long the listing waits at most, and so long it goes on then. */
const PATIENCE_MS = 5000;
/** With the root it waits longer: that one call takes 45 ms per folder in it, slowed down 15 s in all. */
export const ROOT_PATIENCE_MS = 30_000;

/**
 * Who may call the folder now, on Android. No call can be taken back: a page asked for while
 * the library is listed would come after everything the listing has asked for already.
 *
 * Urgent work never waits here, whatever it calls, so it cannot get stuck. Only the calls in
 * the background wait: for the one before, and until no urgent work is under way. Where that
 * takes too long (a backup of a whole library) they get every other five seconds. But never
 * in the middle of a page: reading one takes several steps, and each would wait for another
 * call of the listing. While pages are read without a break it gets one call after each.
 */
export class FolderCalls {
  private urgentNow = 0;
  private quietFrom = 0;
  /** Of the urgent work, the pages and the look for their names. */
  private readingNow = 0;
  private firstPageUntil = 0;
  private readonly waiting: { start: () => void; patienceMs: number }[] = [];
  private busy = false;
  /** Since when the first of them could not start because of urgent work. */
  private heldSince: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  async urgent<T>(work: () => Promise<T>): Promise<T> {
    this.urgentNow++;
    try {
      return await work();
    } finally {
      this.urgentNow--;
      this.quietFrom = performance.now() + AFTER_URGENT_MS;
      this.next();
    }
  }

  /** The names of a volume's pages, for the reader: its first page comes next. */
  async names<T>(work: () => Promise<T>): Promise<T> {
    return this.read(work, BEFORE_FIRST_PAGE_MS);
  }

  /** A page, whole. */
  async page<T>(work: () => Promise<T>): Promise<T> {
    return this.read(work, 0);
  }

  private async read<T>(work: () => Promise<T>, nextWithinMs: number): Promise<T> {
    let next = 0;
    this.readingNow++;
    try {
      const result = await this.urgent(work);
      next = nextWithinMs;
      return result;
    } finally {
      this.readingNow--;
      this.firstPageUntil = performance.now() + next;
      this.next({ betweenPages: true });
    }
  }

  /** One call. Never from within {@link urgent}. */
  async background<T>(call: () => Promise<T>, patienceMs = PATIENCE_MS): Promise<T> {
    await new Promise<void>((start) => {
      this.waiting.push({ start, patienceMs });
      this.next();
    });
    try {
      return await call();
    } finally {
      this.busy = false;
      this.next();
    }
  }

  private next({ betweenPages = false } = {}): void {
    clearTimeout(this.timer);
    if (this.busy || this.waiting.length === 0) return;
    const wait = this.msToWait(betweenPages);
    if (wait <= 0) {
      this.busy = true;
      this.waiting.shift()!.start();
    } else if (wait < Infinity) {
      this.timer = setTimeout(() => this.next(), wait);
    }
  }

  /** Infinity: until the page ends. */
  private msToWait(betweenPages: boolean): number {
    const now = performance.now();
    const pageIn =
      this.readingNow > 0 && !betweenPages ? Infinity : Math.max(0, this.firstPageUntil - now);
    const quietIn = this.urgentNow > 0 ? Infinity : Math.max(pageIn, this.quietFrom - now);
    if (quietIn <= 0) {
      this.heldSince = null;
      return 0;
    }
    this.heldSince ??= now;
    const turnIn = this.heldSince + this.waiting[0].patienceMs - now;
    const wait = Math.max(pageIn, Math.min(quietIn, turnIn));
    // Its turn is over: this call is the last of it.
    if (wait <= 0 && turnIn <= -PATIENCE_MS) this.heldSince = null;
    return wait;
  }
}
