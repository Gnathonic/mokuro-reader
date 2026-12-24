import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Route } from '@playwright/test';

/**
 * A tiny in-memory WebDAV server for e2e specs, served through `page.route`
 * (`context.route` shares one between devices). Binary bodies go through
 * `postDataBuffer()` — a string round-trip corrupts compressed history files.
 * Answers 404 for bunko's `/login/api/me`, so the client treats it as plain
 * WebDAV.
 */

const ROOT = '/mokuro-reader';

interface StubEntry {
  dir: boolean;
  body: Buffer;
  mtime: string;
  /**
   * A strong entity tag, quoted, minted on every write the way a real server
   * derives one from its stored mtime and size (`"<mtime>-<size>"`): sent as
   * `ETag` on GET / HEAD / PUT and as `getetag` in PROPFIND.
   */
  etag: string;
}

export interface StubRequest {
  method: string;
  path: string;
  reqBytes: number;
  resBytes: number;
  /** Of a PROPFIND: `0`, `1` or `infinity`. */
  depth?: string;
  /** What was answered; undefined while the request runs, 0 = no answer (`refuse`). */
  status?: number;
}

/** Writes so far, so two writes within one millisecond still get distinct tags. */
let writeSeq = 0;
function mintEtag(size: number): string {
  writeSeq++;
  return `"${Date.now()}.${writeSeq}-${size}"`;
}

function basicAuth({ username, password }: { username: string; password: string }): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

/** A tiny in-memory WebDAV server behind `page.route` that logs every request. */
export class WebDavStub {
  files = new Map<string, StubEntry>();
  /**
   * Every request (OPTIONS preflights excepted — see `preflights`). `reqBytes` is
   * the request body and `resBytes` the response body, as sent on the wire
   * (before any Content-Encoding the browser would have applied: none here).
   */
  log: StubRequest[] = [];
  /** CORS preflights answered (not in `log`; they carry no body). */
  preflights = 0;
  /** Hold a GET of this path (normalized) for this many ms — a slow server. */
  delays = new Map<string, number>();
  /** The same of a PROPFIND: a file may be asked for by both, and one delay counts once. */
  listingDelays = new Map<string, number>();
  /**
   * Hold every upload for this many ms. What arrived is kept, also when the
   * server refuses connections by then: only the answer is lost.
   */
  uploadDelay = 0;
  /** Answer every request for this path (normalized) with this status. */
  statuses = new Map<string, number>();
  /** Refuse connections: no request gets an answer, like a server that is off. */
  refuse = false;
  /** False: `Depth: infinity` is answered with 403, as many servers do. */
  infinity = true;
  /** Set: any other user or password gets a 401. */
  account: { username: string; password: string } | null = null;

  constructor() {
    this.dir('/');
    this.dir(ROOT);
  }
  dir(path: string) {
    this.files.set(this.norm(path), {
      dir: true,
      body: Buffer.alloc(0),
      mtime: new Date().toUTCString(),
      etag: mintEtag(0)
    });
  }
  file(path: string, body: Buffer, mtime: string) {
    const p = this.norm(path);
    this.dir(p.slice(0, p.lastIndexOf('/')) || '/');
    this.files.set(p, { dir: false, body, mtime, etag: mintEtag(Buffer.byteLength(body)) });
  }
  norm(path: string): string {
    const decoded = decodeURIComponent(path).replace(/\/+$/, '');
    return decoded === '' ? '/' : decoded;
  }
  private children(path: string, deep: boolean): string[] {
    const prefix = path === '/' ? '/' : `${path}/`;
    return [...this.files.keys()].filter(
      (p) => p !== path && p.startsWith(prefix) && (deep || !p.slice(prefix.length).includes('/'))
    );
  }
  private multistatus(paths: string[]): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const responses = paths.map((p) => {
      const e = this.files.get(p)!;
      const href = e.dir && p !== '/' ? `${p}/` : p;
      return (
        `<d:response><d:href>${esc(encodeURI(href))}</d:href><d:propstat><d:prop>` +
        `<d:resourcetype>${e.dir ? '<d:collection/>' : ''}</d:resourcetype>` +
        `<d:getcontentlength>${e.dir ? 0 : Buffer.byteLength(e.body)}</d:getcontentlength>` +
        `<d:getlastmodified>${e.mtime}</d:getlastmodified>` +
        `<d:getetag>${esc(e.etag)}</d:getetag>` +
        `<d:getcontenttype>${e.dir ? 'httpd/unix-directory' : 'application/octet-stream'}</d:getcontenttype>` +
        `<d:displayname>${esc(p.split('/').pop() ?? '')}</d:displayname>` +
        `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
      );
    });
    return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`;
  }
  /**
   * The same server on a real port of this machine, for WebKit: there a route
   * does not see the preflight, which goes to the network. Close it afterwards.
   */
  async listen(): Promise<{ url: string; server: Server }> {
    const server = createServer(async (incoming, response) => {
      const parts: Buffer[] = [];
      for await (const part of incoming) parts.push(part);
      const request = {
        method: () => incoming.method!,
        url: () => `http://localhost${incoming.url}`,
        headers: () => incoming.headers,
        postDataBuffer: () => (parts.length > 0 ? Buffer.concat(parts) : null)
      };
      const route = {
        request: () => request,
        fulfill: async (answer: Parameters<Route['fulfill']>[0]) => {
          response.writeHead(answer!.status!, answer!.headers);
          response.end(answer!.body);
        },
        abort: async () => void incoming.socket.destroy()
      };
      await this.handle(route as unknown as Route);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
  }
  gets(path: string): number {
    return this.log.filter((l) => l.method === 'GET' && l.path === path).length;
  }
  handle = async (route: Route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const path = this.norm(url.pathname);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods':
        'GET, HEAD, PUT, DELETE, OPTIONS, PROPFIND, MKCOL, MOVE, COPY',
      // WebKit goes by the letter: `*` does not name `Authorization`.
      'Access-Control-Allow-Headers': request.headers()['access-control-request-headers'] ?? '*',
      'Access-Control-Expose-Headers': '*'
    };
    let entryLog: (typeof this.log)[number] | undefined;
    const reply = (
      status: number,
      body: string | Buffer = '',
      headers: Record<string, string> = {}
    ) => {
      if (entryLog) entryLog.resBytes = Buffer.byteLength(body);
      if (entryLog) entryLog.status = status;
      return route.fulfill({ status, body, headers: { ...cors, ...headers } });
    };
    const noAnswer = () => {
      if (entryLog) entryLog.status = 0;
      return route.abort('connectionrefused');
    };

    const asksForBunko = url.pathname.endsWith('/login/api/me');
    if (this.refuse && (method === 'OPTIONS' || asksForBunko)) return noAnswer();
    if (asksForBunko) return reply(404, 'not bunko');
    if (method === 'OPTIONS') {
      this.preflights++;
      return reply(200, '', {
        DAV: '1,2',
        Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND'
      });
    }
    entryLog = {
      method,
      path,
      reqBytes: request.postDataBuffer()?.length ?? 0,
      resBytes: 0
    };
    if (method === 'PROPFIND') {
      entryLog.depth = (request.headers()['depth'] ?? 'infinity').toLowerCase();
    }
    this.log.push(entryLog);
    if (this.refuse) return noAnswer();
    if (this.account && request.headers()['authorization'] !== basicAuth(this.account)) {
      return reply(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="stub"' });
    }
    const failure = this.statuses.get(path);
    if (failure) return reply(failure);
    const entry = this.files.get(path);
    switch (method) {
      case 'PROPFIND': {
        const held = this.listingDelays.get(path);
        if (held) await new Promise((resolve) => setTimeout(resolve, held));
        if (!entry) return reply(404);
        const depth = (request.headers()['depth'] ?? '1').toLowerCase();
        if (depth === 'infinity' && !this.infinity) return reply(403);
        const paths =
          depth === '0'
            ? [path]
            : [path, ...this.children(path, depth === 'infinity')].filter((p) => this.files.has(p));
        return reply(207, this.multistatus(paths), { 'Content-Type': 'application/xml' });
      }
      case 'HEAD':
      case 'GET': {
        const delay = method === 'GET' ? this.delays.get(path) : undefined;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        // Went away while it was still sending.
        if (delay && this.refuse) return noAnswer();
        // Read after the delay: a slow server answers with what it holds THEN.
        const current = this.files.get(path);
        if (!current || current.dir) return reply(404);
        return reply(200, method === 'GET' ? current.body : Buffer.alloc(0), {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(Buffer.byteLength(current.body)),
          ETag: current.etag
        });
      }
      case 'MKCOL': {
        this.dir(path);
        return reply(201);
      }
      case 'PUT': {
        if (this.uploadDelay) await new Promise((resolve) => setTimeout(resolve, this.uploadDelay));
        this.file(path, request.postDataBuffer() ?? Buffer.alloc(0), new Date().toUTCString());
        if (this.uploadDelay && this.refuse) return noAnswer();
        return reply(201, '', { ETag: this.files.get(path)!.etag });
      }
      case 'DELETE': {
        if (!entry) return reply(404);
        for (const p of [path, ...this.children(path, true)]) this.files.delete(p);
        return reply(204);
      }
      case 'MOVE': {
        if (!entry) return reply(404);
        const to = this.norm(new URL(request.headers()['destination']).pathname);
        if (this.files.has(to) && request.headers()['overwrite'] === 'F') return reply(412);
        for (const p of [path, ...this.children(path, true)]) {
          this.files.set(to + p.slice(path.length), this.files.get(p)!);
          this.files.delete(p);
        }
        return reply(201);
      }
      default:
        return reply(405);
    }
  };
}
