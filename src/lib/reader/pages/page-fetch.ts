import { toRasterImageFile } from '#lib/util/raster-image.js';
import {
  PageAccessError,
  ProviderError,
  type PageAccess,
  type PageAccessFailure,
  type PageFile,
  type PageFolder,
  type ProviderType
} from '#lib/util/sync/provider-interface.js';
import { pageCache } from './page-cache';
import { comesBefore, limiterOf, type PageTicket } from './page-limiter';

/** No byte for this long: the request is dead, whatever the browser thinks. */
export const STALL_MS = 20_000;
/** The waits before the second, third and fourth try. */
export const RETRY_WAITS_MS = [500, 2000, 6000];
const MAX_RETRY_AFTER_MS = 30_000;

/** The file is there and complete, but no image the reader supports. */
export class NotAnImageError extends Error {
  constructor(public readonly page: PageFile) {
    super('This page is not a raster image');
    this.name = 'NotAnImageError';
  }
}

/** What went wrong, in the words of `PageAccess`; a provider may throw its own errors too. */
export function failureOf(error: unknown): PageAccessFailure {
  if (error instanceof PageAccessError) return error.reason;
  if (!(error instanceof ProviderError)) return 'server';
  if (error.isAuthError) return 'sign-in';
  if (error.isNetworkError) return 'no-answer';
  return error.code === 'PAGES_NOT_SUPPORTED' ? 'refused' : 'server';
}

/**
 * `work`, given up once it stayed silent for `ms`: it then rejects like a server
 * that gave no answer, also when the work ignores the signal it was handed.
 */
export async function withStallTimer<T>(
  provider: ProviderType,
  signal: AbortSignal | undefined,
  ms: number,
  work: (signal: AbortSignal, onBytes: () => void) => Promise<T>
): Promise<T> {
  signal?.throwIfAborted();
  const control = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const onBytes = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => control.abort(new PageAccessError('The server went silent', provider, 'no-answer')),
      ms
    );
  };
  const pass = () => control.abort(signal!.reason);
  signal?.addEventListener('abort', pass);
  const aborted = new Promise<never>((_, reject) =>
    control.signal.addEventListener('abort', () => reject(control.signal.reason))
  );
  onBytes();
  try {
    return await Promise.race([work(control.signal, onBytes), aborted]);
  } catch (error) {
    // Whatever the provider makes of an abort, this is why it happened.
    throw control.signal.aborted ? control.signal.reason : error;
  } finally {
    clearTimeout(timer!);
    signal?.removeEventListener('abort', pass);
  }
}

export interface PageSpec {
  /** Whose page it is; null = not known, and then it is not kept. */
  scope: string | null;
  folder: PageFolder;
  page: PageFile;
  access: PageAccess;
}

/** One caller's share in the request of a page. */
export interface PageFetch {
  /** Rejects with a `PageAccessError`, a {@link NotAnImageError} or an `AbortError`. */
  readonly file: Promise<File>;
  /**
   * Whether the page is in the page cache now. Settles after `file`; rejects only
   * for an install, with the `QuotaExceededError`.
   */
  readonly kept: Promise<boolean>;
  /** The caller's own ticket changed. */
  moved(): void;
  /**
   * Not wanted any more. A request that runs goes on, and so does this share: its
   * bytes are nearly here (false). One that waits for a slot or a retry ends.
   */
  dropUnlessRunning(): boolean;
  /** The last caller's abort ends the request. */
  abort(): void;
}

const inFlight = new Map<string, SharedFetch>();

/**
 * Load one page, through its provider's limiter and with the retries of a
 * dropped connection, and keep it. Whoever asks for a page that is on its way
 * shares that request. `ticket` belongs to the caller: change it, then call
 * `moved()`. Without `retry` this caller settles for one try.
 */
export function fetchPage(spec: PageSpec, ticket: PageTicket, { retry = true } = {}): PageFetch {
  const { scope, folder, page } = spec;
  const version = page.revision ?? `${page.size}|${page.modifiedTime ?? ''}`;
  const id = [scope ?? folder.provider, folder.path, page.name, page.id, version].join('\n');
  let shared = inFlight.get(id);
  if (!shared) {
    shared = new SharedFetch(spec, () => {
      if (inFlight.get(id) === shared) inFlight.delete(id);
    });
    inFlight.set(id, shared);
  }
  return shared.join(ticket, retry);
}

/** A sign-out: nothing of this account goes on. */
export function abortFetches(scope: string): void {
  for (const shared of [...inFlight.values()]) if (shared.scope === scope) shared.end();
}

class SharedFetch {
  readonly scope: string | null;
  private readonly callers = new Set<PageTicket>();
  /** Stands in the line for all callers, at the place of the most urgent one. */
  private readonly ticket: PageTicket = { level: 'install', rank: Infinity };
  private readonly control = new AbortController();
  private readonly limiter;
  private running = false;
  private retry = false;
  private install = false;
  private result: { file: Promise<File>; kept: Promise<boolean> } | undefined;

  constructor(
    private readonly spec: PageSpec,
    private readonly done: () => void
  ) {
    this.scope = spec.scope;
    this.limiter = limiterOf(spec.folder.provider, spec.access);
  }

  join(ticket: PageTicket, retry: boolean): PageFetch {
    this.callers.add(ticket);
    this.retry ||= retry;
    this.install ||= ticket.level === 'install';
    this.moved();
    const { file, kept } = (this.result ??= this.start());
    const leave = () => {
      if (this.callers.delete(ticket) && this.callers.size === 0) this.end();
      else this.moved();
    };
    return {
      file,
      kept,
      moved: () => this.moved(),
      dropUnlessRunning: () => {
        if (this.running) return false;
        leave();
        return true;
      },
      abort: leave
    };
  }

  end(): void {
    this.done();
    this.control.abort(new DOMException('No longer wanted', 'AbortError'));
    this.limiter.drop(this.ticket);
  }

  private moved(): void {
    const [first] = [...this.callers].sort((a, b) => (comesBefore(a, b) ? -1 : 1));
    if (!first) return;
    this.ticket.level = first.level;
    this.ticket.rank = first.rank;
    this.limiter.moved();
  }

  private start() {
    const file = this.load().finally(this.done);
    const kept = file.then((loaded) => this.keep(loaded));
    // Whoever cares asks for them; a caller that left does not.
    file.catch(() => {});
    kept.catch(() => {});
    return { file, kept };
  }

  private async keep(file: File): Promise<boolean> {
    const { scope, folder, page } = this.spec;
    // Not the page the listing described (it was replaced since, or cut short):
    // kept under that description it would pass for the listed one for good.
    if (!scope || (page.size > 0 && file.size !== page.size)) return false;
    return pageCache.put(scope, folder.path, page, file, { install: this.install });
  }

  private async load(): Promise<File> {
    for (let tries = 0; ; tries++) {
      let wait: number | null;
      const release = await this.limiter.take(this.ticket);
      this.running = true;
      try {
        return await this.attempt(tries > 0);
      } catch (error) {
        if (this.control.signal.aborted) throw this.control.signal.reason;
        wait = this.waitAfter(error, tries);
        if (wait === null) throw error;
      } finally {
        this.running = false;
        release();
      }
      await sleep(wait, this.control.signal);
    }
  }

  private async attempt(again: boolean): Promise<File> {
    const { access, folder, page } = this.spec;
    const blob = await withStallTimer(
      folder.provider,
      this.control.signal,
      STALL_MS,
      (signal, onBytes) => access.readPage(folder, page, { signal, onBytes, again })
    );
    const file = await toRasterImageFile(blob, page.name);
    if (file) return file;
    if (blob.size < page.size) {
      throw new PageAccessError('The answer broke off', folder.provider, 'no-answer');
    }
    throw new NotAnImageError(page);
  }

  /** How long to wait before the next try; null = there is none. */
  private waitAfter(error: unknown, tries: number): number | null {
    if (error instanceof NotAnImageError) {
      // Nobody told its size, so it may be half written. Then it is whole a moment later.
      const maybeCut = this.spec.page.size === 0;
      return this.retry && maybeCut && tries === 0 ? RETRY_WAITS_MS[0] : null;
    }
    const reason = failureOf(error);
    if (!['no-answer', 'server', 'rate-limit'].includes(reason)) return null;
    // A Retry-After of 0 is no advice.
    const named = error instanceof PageAccessError ? error.retryAfterMs || undefined : undefined;
    const last = RETRY_WAITS_MS.length - 1;
    const wait = Math.min(named ?? RETRY_WAITS_MS[Math.min(tries, last)], MAX_RETRY_AFTER_MS);
    if (reason === 'rate-limit') this.limiter.pause(wait);
    return this.retry && tries <= last ? wait : null;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}
