/**
 * A file server for the import sources that FETCH an archive, standing in for
 * somebody's server: plain HTTP for a deep link (CORS open, HEAD, byte ranges),
 * and enough read-only WebDAV on top (OPTIONS, PROPFIND) for the reader to
 * connect to it as cloud storage, list it and download from it. Every request
 * is recorded, so a test can say what the reader asked for.
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, normalize } from 'node:path';

export interface FileServer {
  /** `http://localhost:<port>` */
  readonly origin: string;
  readonly port: number;
  /** `METHOD /path` of every request, in order. */
  readonly requests: string[];
  close(): Promise<void>;
}

const TYPES: Record<string, string> = {
  cbz: 'application/zip',
  zip: 'application/zip',
  mokuro: 'application/json',
  json: 'application/json',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg'
};

const xml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A WebDAV `multistatus` for `path` and, per `depth`, what is under it. */
function propfind(root: string, path: string, depth: string): string | null {
  const target = join(root, normalize(path));
  if (!target.startsWith(root) || !existsSync(target)) return null;
  const entries: string[] = [];
  const add = (href: string, file: string) => {
    const stat = statSync(file);
    const directory = stat.isDirectory();
    entries.push(
      `<d:response><d:href>${xml(encodeURI(directory && !href.endsWith('/') ? href + '/' : href))}</d:href>` +
        `<d:propstat><d:prop>` +
        `<d:resourcetype>${directory ? '<d:collection/>' : ''}</d:resourcetype>` +
        `<d:getlastmodified>${stat.mtime.toUTCString()}</d:getlastmodified>` +
        (directory ? '' : `<d:getcontentlength>${stat.size}</d:getcontentlength>`) +
        `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
    );
  };
  const walk = (href: string, file: string, levels: number) => {
    add(href, file);
    if (levels === 0 || !statSync(file).isDirectory()) return;
    for (const name of readdirSync(file).sort()) {
      walk(`${href.replace(/\/$/, '')}/${name}`, join(file, name), levels - 1);
    }
  };
  walk(path, target, depth === '0' ? 0 : depth === '1' ? 1 : Infinity);
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`;
}

/** Serve the files under `root`. `GET /a/b.cbz` is `<root>/a/b.cbz`. */
export async function serveFiles(root: string): Promise<FileServer> {
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname);
    requests.push(`${request.method} ${path}`);
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    response.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Accept-Ranges'
    );
    response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS, PROPFIND');
    if (request.method === 'OPTIONS') {
      // No write methods: the reader connects read-only and never tries to sync into it.
      response.writeHead(200, { DAV: '1', Allow: 'OPTIONS, GET, HEAD, PROPFIND' }).end();
      return;
    }
    if (request.method === 'PROPFIND') {
      const body = propfind(root, path, String(request.headers.depth ?? '1'));
      if (body === null) response.writeHead(404).end();
      else response.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' }).end(body);
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405).end();
      return;
    }
    const file = join(root, normalize(path));
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    const size = statSync(file).size;
    const headers: Record<string, string | number> = {
      'Content-Type': TYPES[file.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Last-Modified': statSync(file).mtime.toUTCString()
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range && range[2] ? Number(range[2]) : size - 1;
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
    response.writeHead(range ? 206 : 200, headers);
    if (request.method === 'HEAD' || size === 0) {
      response.end();
      return;
    }
    createReadStream(file, { start, end }).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://localhost:${port}`,
    port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}
