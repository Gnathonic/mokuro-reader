/**
 * Chrome on Android works the calls to a picked folder off one after another, each of them
 * slowly. A tablet may call itself a Linux desktop, but it has a touch screen.
 */
export function worksCallsOffOneByOne(): boolean {
  if (typeof navigator === 'undefined') return false;
  return navigator.maxTouchPoints > 0 && /android|linux/i.test(navigator.userAgent);
}

/** The browser reads a file's bytes after the call that found it: they are waited for as well. */
const AFTER_URGENT_MS = 150;
/** So long the listing waits at most, and so long it goes on then. */
const PATIENCE_MS = 2000;

/**
 * Who may call the folder now, on Android. No call can be taken back: a page asked for while
 * the library is listed would come after everything the listing has asked for already.
 *
 * Urgent work never waits here, whatever it calls, so it cannot get stuck. Only the calls in
 * the background wait: for the one before, and until no urgent work is under way. Where that
 * takes too long (a backup of a whole library) they get every other two seconds.
 */
export class FolderCalls {
  private urgentNow = 0;
  private quietFrom = 0;
  private readonly waiting: (() => void)[] = [];
  private busy = false;
  /** Since when the first of them could not start because of urgent work. */
  private heldSince: number | null = null;
  private turnUntil = 0;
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

  /** One call. Never from within {@link urgent}. */
  async background<T>(call: () => Promise<T>): Promise<T> {
    await new Promise<void>((start) => {
      this.waiting.push(start);
      this.next();
    });
    try {
      return await call();
    } finally {
      this.busy = false;
      this.next();
    }
  }

  private next(): void {
    clearTimeout(this.timer);
    if (this.busy || this.waiting.length === 0) return;
    const wait = this.msToWait();
    if (wait > 0) {
      this.timer = setTimeout(() => this.next(), wait);
      return;
    }
    this.busy = true;
    this.waiting.shift()!();
  }

  private msToWait(): number {
    const now = performance.now();
    if (now < this.turnUntil) return 0;
    const quietIn = this.urgentNow > 0 ? Infinity : this.quietFrom - now;
    this.heldSince ??= now;
    const turnIn = this.heldSince + PATIENCE_MS - now;
    if (quietIn > 0 && turnIn > 0) return Math.min(quietIn, turnIn);
    this.heldSince = null;
    if (quietIn > 0) this.turnUntil = now + PATIENCE_MS;
    return 0;
  }
}
