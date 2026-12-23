/** A WebDAV server in memory, behind `fetch`: the tests' library, and a log of what was asked. */

export const SERVER = 'https://dav.example.test';
const LASTMOD = 'Mon, 02 Nov 2026 10:00:00 GMT';

export interface DavNode {
  /** Undefined for a folder. */
  size?: number;
  body?: string;
  lastmod: string | null;
  etag: string | null;
}

/** One entry the way a kind of server writes it. */
export type Dialect = (href: string, node: DavNode, name: string) => string;
export interface XmlStyle {
  open: string;
  close: string;
  response: Dialect;
}

const xml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const props = (prefix: string, node: DavNode, extra = '') => {
  const p = prefix ? `${prefix}:` : '';
  const folder = node.size === undefined;
  return (
    `<${p}resourcetype>${folder ? `<${p}collection/>` : ''}</${p}resourcetype>` +
    (folder ? '' : `<${p}getcontentlength>${node.size}</${p}getcontentlength>`) +
    (node.lastmod ? `<${p}getlastmodified>${node.lastmod}</${p}getlastmodified>` : '') +
    (node.etag ? `<${p}getetag>"${node.etag}"</${p}getetag>` : '') +
    extra
  );
};

export const XML_STYLES: Record<string, XmlStyle> = {
  'mod_dav (own namespaces on every response)': {
    open: '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:" xmlns:ns0="DAV:">\n',
    close: '</D:multistatus>\n',
    response: (href, node) =>
      `<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">\n<D:href>${xml(href)}</D:href>\n` +
      `<D:propstat>\n<D:prop>\n${props('lp1', node, '<lp2:executable>F</lp2:executable>')}\n</D:prop>\n` +
      `<D:status>HTTP/1.1 200 OK</D:status>\n</D:propstat>\n</D:response>\n`
  },
  'sabre (two propstats)': {
    open: '<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">',
    close: '</d:multistatus>',
    response: (href, node) =>
      `<d:response><d:href>${xml(href)}</d:href><d:propstat><d:prop>${props('d', node)}</d:prop>` +
      `<d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><oc:checksums/></d:prop>` +
      `<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`
  },
  'no prefix': {
    open: '<multistatus xmlns="DAV:">',
    close: '</multistatus>',
    response: (href, node) =>
      `<response><href>${xml(href)}</href><propstat><prop>${props('', node)}</prop>` +
      `<status>HTTP/1.1 200 OK</status></propstat></response>`
  },
  'character references': {
    open: '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">',
    close: '</D:multistatus>',
    response: (href, node) =>
      `<D:response><D:href>${href.replaceAll('%', '&#37;').replaceAll('/', '&#x2F;')}</D:href>` +
      `<D:propstat><D:prop>${props('D', node)}</D:prop>` +
      `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
  },
  'CDATA, comments and full URLs': {
    open: '<?xml version="1.0"?><!-- <a:response> --><a:multistatus xmlns:a="DAV:" xmlns:b="urn:x>y">',
    close:
      '<a:responsedescription>all of it</a:responsedescription><a:sync-token>1</a:sync-token></a:multistatus>',
    response: (href, node, name) =>
      `\n<!-- </a:response> --><a:response>\n <a:href><![CDATA[${SERVER}${href}]]></a:href><a:propstat><a:prop>` +
      props('a', node, `<a:displayname><![CDATA[${name} </a:response>]]></a:displayname>`) +
      `</a:prop><a:status>HTTP/1.1 200 OK</a:status></a:propstat>` +
      `<a:responsedescription>fine</a:responsedescription></a:response >`
  }
};

export interface LoggedRequest {
  method: string;
  url: string;
  /** Decoded, below the server root. */
  path: string;
  depth?: string;
  headers: Record<string, string>;
  cache?: RequestCache;
}

export class DavServer {
  nodes = new Map<string, DavNode>();
  log: LoggedRequest[] = [];
  /** False: a server that answers `Depth: infinity` with 403. */
  infinity = true;
  style: XmlStyle = XML_STYLES['sabre (two propstats)'];
  /** Path of the server URL, such as `/dav`. */
  base = '';
  /** No slash after a folder's name in its `href`. */
  bareFolders = false;
  /** Body pieces are this long. */
  chunk = 16 * 1024;
  /** Bytes of the listing answers that were taken off the wire. */
  bytesRead = 0;
  /** Answers instead of the server, when it returns one. */
  intercept:
    ((request: LoggedRequest) => Response | undefined | Promise<Response | undefined>) | null =
    null;
  private stamps = 0;

  constructor(files: string[] = [], emptyFolders: string[] = []) {
    this.folder('/mokuro-reader');
    for (const folder of emptyFolders) this.folder(`/mokuro-reader/${folder}`);
    for (const path of files) this.file(path);
  }

  private folder(path: string) {
    if (this.nodes.has(path)) return;
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (parent) this.folder(parent);
    this.nodes.set(path, { lastmod: LASTMOD, etag: `d${++this.stamps}` });
  }

  /** `path` below the library. Its folder's stamp moves, as on a real server. */
  file(path: string, body = path) {
    const full = `/mokuro-reader/${path}`;
    const folder = full.slice(0, full.lastIndexOf('/'));
    this.folder(folder);
    this.nodes.get(folder)!.etag = `d${++this.stamps}`;
    this.nodes.set(full, { size: body.length, body, lastmod: LASTMOD, etag: `f${++this.stamps}` });
  }

  remove(path: string) {
    const full = `/mokuro-reader/${path}`;
    for (const key of this.nodes.keys()) {
      if (key === full || key.startsWith(`${full}/`)) this.nodes.delete(key);
    }
    this.nodes.get(full.slice(0, full.lastIndexOf('/')))!.etag = `d${++this.stamps}`;
  }

  /** The PROPFINDs since the last call: `infinity /mokuro-reader`. */
  listings(): string[] {
    const listed = this.log
      .filter((r) => r.method === 'PROPFIND' && r.depth !== '0')
      .map((r) => `${r.depth} ${r.path}`);
    this.log = [];
    return listed;
  }

  multistatus(path: string, deep: boolean): string {
    const prefix = path === '/' ? '/' : `${path}/`;
    const entries = [...this.nodes].filter(
      ([key]) =>
        key === path ||
        (key.startsWith(prefix) && (deep || !key.slice(prefix.length).includes('/')))
    );
    const responses = entries.map(([key, node]) => {
      const href = key.split('/').map(encodeURIComponent).join('/');
      const slash = node.size === undefined && !this.bareFolders ? '/' : '';
      return this.style.response(encodeURI(this.base) + href + slash, node, key.split('/').pop()!);
    });
    return this.style.open + responses.join('') + this.style.close;
  }

  private stream(text: string): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    let at = 0;
    return new ReadableStream(
      {
        pull: (controller) => {
          if (at >= bytes.length) return controller.close();
          const piece = bytes.slice(at, at + this.chunk);
          at += piece.length;
          this.bytesRead += piece.length;
          controller.enqueue(piece);
        }
      },
      { highWaterMark: 0 }
    );
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const below = decodeURIComponent(url.pathname).slice(this.base.length);
    const path = below.replace(/(.)\/$/, '$1') || '/';
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v
      ])
    );
    const request: LoggedRequest = {
      method: init.method ?? 'GET',
      url: url.href,
      path,
      ...(headers.depth ? { depth: headers.depth } : {}),
      headers,
      cache: init.cache
    };
    this.log.push(request);
    init.signal?.throwIfAborted();
    const other = await this.intercept?.(request);
    if (other) return other;

    const node = path === '/' ? { lastmod: null, etag: null } : this.nodes.get(path);
    if (!node) return new Response('', { status: 404 });
    switch (request.method) {
      case 'PROPFIND': {
        if (request.depth === 'infinity' && !this.infinity)
          return new Response('', { status: 403 });
        const deep = request.depth === 'infinity';
        const text =
          request.depth === '0'
            ? this.style.open + this.style.response(url.pathname, node, '') + this.style.close
            : this.multistatus(path, deep);
        return new Response(this.stream(text), { status: 207 });
      }
      case 'GET':
        return new Response(this.stream((node as DavNode).body ?? ''), { status: 200 });
      case 'DELETE':
        this.remove(path.replace('/mokuro-reader/', ''));
        return new Response(null, { status: 204 });
      default:
        return new Response('', { status: 405 });
    }
  };
}
