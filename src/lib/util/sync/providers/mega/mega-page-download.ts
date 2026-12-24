import { PageAccessError, ProviderError, type PageAccessFailure } from '../../provider-interface';
import { parseRetryAfterMs } from '../../core/http-retry';
import { abortErrorOf, readBody } from '../../core/page-request';
import { isSessionExpiredError } from './mega-session';

/* eslint-disable @typescript-eslint/no-explicit-any -- megajs nodes are untyped */

/** megajs's own wording of MEGA's error numbers, which is all it hands on. */
const REASONS: [RegExp, PageAccessFailure][] = [
  [/ENOENT|\(-9\)/, 'gone'],
  [/ERATELIMIT|EAGAIN|EOVERQUOTA|ETOOMANY|EPAYWALL|caused by rate limit/, 'rate-limit'],
  [/EACCESS|EBLOCKED|EKEY|key isn't defined/, 'refused']
];

/** Any failure around a page, as the reader wants it told. */
export function megaPageFailure(error: unknown): PageAccessError {
  if (error instanceof PageAccessError) return error;
  const failed = (reason: PageAccessFailure) =>
    new PageAccessError(`MEGA: ${reason}`, 'mega', reason);
  if (isSessionExpiredError(error)) return failed('sign-in');
  if (error instanceof ProviderError) {
    return failed(error.isAuthError || error.code === 'LOGGED_OUT' ? 'sign-in' : 'no-answer');
  }
  const message = error instanceof Error ? error.message : String(error);
  const known = REASONS.find(([pattern]) => pattern.test(message));
  if (known) return failed(known[1]);
  // What fetch rejects with when nothing answered, or an answer broke off.
  const noAnswer = error instanceof TypeError || (error as Error)?.name === 'AbortError';
  return failed(noAnswer ? 'no-answer' : 'server');
}

function refusal(response: Response): PageAccessError {
  const { status } = response;
  if (status === 509 || status === 429) {
    const seconds = response.headers.get('x-mega-time-left') ?? response.headers.get('Retry-After');
    return new PageAccessError(
      'MEGA: transfer limit',
      'mega',
      'rate-limit',
      parseRetryAfterMs(seconds)
    );
  }
  // The address of the bytes is made anew for every try, so a 403 or 404 on it
  // speaks of the address and not of the page.
  return new PageAccessError(`MEGA: ${status}`, 'mega', 'server');
}

/**
 * One page, decrypted. megajs asks for the address, fetches the pieces and
 * decrypts; it offers no way to abort a piece, reports a piece only when it is
 * whole, and tries a failed one eight times over minutes. So the node is given
 * a view of its API whose `fetch` takes the signal, tells about every byte and
 * fails at once: retries are the caller's.
 */
export function downloadMegaPage(
  node: any,
  { signal, onBytes }: { signal?: AbortSignal; onBytes?: () => void }
): Promise<Blob> {
  const { api } = node;
  const view = Object.create(api, {
    // On the real one: MEGA takes a repeated request number for a repeated request.
    request: { value: (...args: unknown[]) => api.request(...args) },
    fetch: {
      value: async (url: string, options?: RequestInit) => {
        const response: Response = await api.fetch(url, { ...options, signal, cache: 'no-store' });
        if (!response.ok) throw refusal(response);
        onBytes?.();
        const pieces = await readBody(response, onBytes);
        return {
          status: 200,
          headers: response.headers,
          arrayBuffer: () => new Blob(pieces as BlobPart[]).arrayBuffer()
        };
      }
    }
  });
  const page = Object.create(node, { api: { value: view } });

  return new Promise<Blob>((resolve, reject) => {
    const pieces: BlobPart[] = [];
    const stream = page.download({
      handleRetries: (_tries: number, error: Error, done: (error: Error) => void) => done(error)
    });
    const abort = () => {
      reject(abortErrorOf(signal!));
      stream.destroy();
    };
    const settled = () => signal?.removeEventListener('abort', abort);
    stream.on('data', (piece: Uint8Array) => pieces.push(piece as BlobPart));
    stream.on('end', () => {
      settled();
      resolve(new Blob(pieces));
    });
    // Stays attached: a piece still under way when the first one failed ends here too.
    stream.on('error', (error: Error) => {
      settled();
      reject(error);
    });
    signal?.addEventListener('abort', abort, { once: true });
  });
}
