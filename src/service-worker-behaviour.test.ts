// src/service-worker.js, tested from beside it: SvelteKit counts every
// `src/service-worker.*` file as part of the worker, which the app's
// tsconfig must exclude, so this test is not named after it.
import { describe, it, expect, vi, beforeAll } from 'vitest';

// What SvelteKit hands a built worker: the deployment's version, the build's
// immutable files and everything in `static`, as paths relative to the base
// path, which `resolve` makes absolute (the base path is empty here).
// Mocked, so this test cannot see the REAL precache list: the post-build gate
// scripts/check-service-worker.mjs runs the built worker and checks every path
// it precaches is deployed (src/check-service-worker.test.ts).
vi.mock('$app/env', () => ({ version: 'test-version' }));
vi.mock('$app/manifest', () => ({
  immutable: [{ path: '_app/immutable/entry/app.js' }],
  assets: [
    { path: 'favicon.png' },
    { path: 'oauth/google-callback.html' },
    { path: 'oauth/google-callback.js' }
  ],
  prerendered: []
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => `/${path}` }));

type FetchHandler = (event: {
  request: Request;
  respondWith: (p: Promise<Response> | Response) => void;
}) => void;

let fetchHandler: FetchHandler;
let installHandler: (event: { waitUntil: (p: Promise<unknown>) => void }) => void;
let activateHandler: (event: { waitUntil: (p: Promise<unknown>) => void }) => void;
let cache: {
  addAll: ReturnType<typeof vi.fn>;
  match: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
};

beforeAll(async () => {
  const listeners = new Map<string, EventListener>();
  vi.spyOn(self, 'addEventListener').mockImplementation(((type: string, cb: EventListener) => {
    listeners.set(type, cb);
  }) as typeof self.addEventListener);

  const cacheStore = new Map<string, Response>();
  cache = {
    addAll: vi.fn(async () => {}),
    match: vi.fn(async (key: string | Request) => {
      const k = typeof key === 'string' ? key : new URL(key.url).pathname;
      return cacheStore.get(k);
    }),
    put: vi.fn(async (req: Request, res: Response) => {
      cacheStore.set(new URL(req.url).pathname, res);
    })
  };
  vi.stubGlobal('caches', {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => []),
    delete: vi.fn(async () => true)
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('ok', { status: 200 }))
  );

  // Non-literal specifier: keeps service-worker.js out of the main TS program
  // (SvelteKit excludes it there because it needs the WebWorker lib), while
  // vitest still resolves it relative to this file at runtime.
  const swModule = './service-worker.js';
  await import(/* @vite-ignore */ swModule);
  fetchHandler = listeners.get('fetch') as unknown as FetchHandler;
  expect(fetchHandler).toBeTypeOf('function');
  installHandler = listeners.get('install') as unknown as typeof installHandler;
  activateHandler = listeners.get('activate') as unknown as typeof activateHandler;
});

function dispatch(url: string, method = 'GET') {
  const respondWith = vi.fn();
  fetchHandler({ request: new Request(url, { method }), respondWith });
  return respondWith;
}

describe('service worker fetch interception', () => {
  it('handles same-origin app asset requests', () => {
    const respondWith = dispatch(`${self.location.origin}/_app/immutable/entry/app.js`);
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  it('handles same-origin navigation requests', () => {
    const respondWith = dispatch(`${self.location.origin}/`);
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  // Google Fonts requests are small and fast, and the font files were the one
  // cross-origin resource the offline cache genuinely served — keep them.
  it.each([
    'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700&display=swap',
    'https://fonts.gstatic.com/s/notosansjp/v53/abc.woff2'
  ])('still handles allowlisted Google Fonts request %s', (url) => {
    const respondWith = dispatch(url);
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  it('ignores non-GET requests', () => {
    const respondWith = dispatch(`${self.location.origin}/api/x`, 'POST');
    expect(respondWith).not.toHaveBeenCalled();
  });

  // Cross-origin downloads (external catalogs, Google Drive alt=media, WebDAV,
  // OneDrive, MEGA) must NOT be proxied through the service worker. Firefox
  // terminates an idle service worker ~30s after respondWith() settles, which
  // aborts any response body still streaming through it ("Error in input
  // stream" / "A ServiceWorker intercepted the request and encountered an
  // unexpected error"). Not calling respondWith() lets the browser fetch
  // natively with the SW out of the data path.
  it.each([
    'https://catalog.example.net/manga/Foo/Vol%201.cbz',
    'https://www.googleapis.com/drive/v3/files/abc?alt=media',
    'https://www.googleapis.com/drive/v3/files/abc?fields=size',
    'https://cloud.example.com/remote.php/dav/files/u/manga/v1.cbz',
    'https://graph.microsoft.com/v1.0/me/drive/items/x/content',
    'https://g.api.mega.co.nz/cs'
  ])('does not intercept cross-origin request %s', (url) => {
    const respondWith = dispatch(url);
    expect(respondWith).not.toHaveBeenCalled();
  });
});

describe('the Drive auth API and the OAuth callback', () => {
  // `/api/` answers are no-store, and the callback's URL carries an
  // authorization code: neither may be answered from, or written to, a cache.
  it.each([
    '/api/gdrive/refresh',
    '/api/anything',
    '/oauth/google-callback.html?code=4%2Fsecret&state=abc',
    '/oauth/google-callback.js',
    '/_app/immutable/workers/assets/ort-wasm-simd-threaded.asyncify-AbC123.wasm'
  ])('does not intercept same-origin %s', (path) => {
    const respondWith = dispatch(`${self.location.origin}${path}`);
    expect(respondWith).not.toHaveBeenCalled();
  });

  it('does not precache them', async () => {
    let installed: Promise<unknown> = Promise.resolve();
    installHandler({ waitUntil: (p) => (installed = p) });
    await installed;
    const precached = cache.addAll.mock.calls.at(-1)?.[0] as string[];
    expect(precached).toContain('/favicon.png');
    expect(precached.filter((p) => p.startsWith('/oauth/') || p.startsWith('/api/'))).toEqual([]);
  });

  it('still intercepts other same-origin paths that merely contain the words', () => {
    expect(dispatch(`${self.location.origin}/#/api/x`)).toHaveBeenCalledTimes(1);
    expect(dispatch(`${self.location.origin}/apis.json`)).toHaveBeenCalledTimes(1);
  });
});

describe('a library on the origin of the app', () => {
  // The reader built into a library server: page images, covers and OCR come
  // from the same origin as the app.
  const page = '/library/Series/Volume/001.jpg';
  function handles(path: string, init: RequestInit = {}, mode?: string) {
    const respondWith = vi.fn();
    const request = new Request(`${self.location.origin}${path}`, init);
    if (mode) Object.defineProperty(request, 'mode', { value: mode });
    fetchHandler({ request, respondWith });
    return respondWith.mock.calls.length === 1;
  }

  it.each<RequestInit>([
    { cache: 'no-store' },
    { cache: 'no-cache' },
    { headers: { Authorization: 'Basic eDp5' } },
    { headers: { authorization: 'Bearer x' }, cache: 'no-store' }
  ])('leaves a request with %j to the browser', (init) => {
    expect(handles(page, init)).toBe(false);
  });

  it('still handles a request that may be stored', () => {
    expect(handles(page)).toBe(true);
    expect(handles(page, { cache: 'reload' })).toBe(true);
  });

  it('still opens the app offline after a reload, which asks with no-cache', () => {
    expect(handles('/', { cache: 'no-cache' }, 'navigate')).toBe(true);
    expect(handles('/_app/immutable/entry/app.js', { cache: 'no-cache' })).toBe(true);
    expect(handles('/favicon.png', { cache: 'no-cache' })).toBe(true);
  });
});

describe('the network-first cache', () => {
  async function respondTo(path: string, response: Response) {
    vi.mocked(fetch).mockResolvedValueOnce(response);
    const respondWith = dispatch(`${self.location.origin}${path}`);
    await respondWith.mock.calls[0][0];
    await Promise.resolve();
  }

  it('keeps an ordinary 200', async () => {
    cache.put.mockClear();
    await respondTo('/page-a', new Response('ok', { status: 200 }));
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it.each(['no-store', 'private, no-store', 'No-Store, max-age=0'])(
    'never stores a response marked Cache-Control: %s',
    async (cacheControl) => {
      cache.put.mockClear();
      await respondTo(
        '/page-b',
        new Response('secret', { status: 200, headers: { 'cache-control': cacheControl } })
      );
      expect(cache.put).not.toHaveBeenCalled();
    }
  );
});

describe('activation', () => {
  // A deploy drops the previous deployments' caches and nothing else: a cache
  // under any other key on this origin (a downloaded OCR model, say) survives.
  it('deletes only the cache-<version> keys of older deployments', async () => {
    const keys = ['cache-old-1', 'cache-test-version', 'ocr-models', 'cache-old-2', 'other'];
    vi.mocked(caches.keys).mockResolvedValueOnce(keys);
    vi.mocked(caches.delete).mockClear();
    vi.stubGlobal('clients', { claim: vi.fn() });
    let activated: Promise<unknown> = Promise.resolve();
    activateHandler({ waitUntil: (p) => (activated = p) });
    await activated;
    expect(vi.mocked(caches.delete).mock.calls.map(([key]) => key)).toEqual([
      'cache-old-1',
      'cache-old-2'
    ]);
  });
});
