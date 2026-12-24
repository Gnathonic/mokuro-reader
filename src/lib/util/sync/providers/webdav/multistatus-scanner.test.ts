import { describe, expect, it } from 'vitest';
import { DavServer, XML_STYLES } from './__fixtures__/dav-server';
import { HEAD_LIMIT, hrefOf, isCollection, MultistatusScanner } from './multistatus-scanner';

const FILES = ['S/Vol 1/001.jpg', 'S/A & B <1>.cbz', 'S/50%.webp', '日本語/が.cbz', 'catalog.json'];

function scan(text: string, chunk: number) {
  const scanner = new MultistatusScanner();
  const responses: string[] = [];
  for (let at = 0; at < text.length; at += chunk) {
    responses.push(...scanner.push(text.slice(at, at + chunk)));
  }
  scanner.finish();
  return { scanner, responses };
}

describe.each(Object.entries(XML_STYLES))('an answer by %s', (_name, style) => {
  const server = new DavServer(FILES);
  server.style = style;
  const text = server.multistatus('/mokuro-reader', true);

  it('is cut into its responses, wherever the pieces break', () => {
    const { responses, scanner } = scan(text, text.length);
    expect(responses).toHaveLength(server.nodes.size);
    for (const response of responses) {
      expect(response).toMatch(/^<(\w+:)?response[\s>]/);
      expect(response).toMatch(/<\/(\w+:)?response\s*>$/);
    }
    for (let chunk = 1; chunk <= 41; chunk += 4) {
      expect(scan(text, chunk).responses).toEqual(responses);
    }
    const document = scanner.documentOf(responses.slice(0, 1));
    expect(document.startsWith(style.open.trimEnd())).toBe(true);
    expect(document).toMatch(/<\/(\w+:)?multistatus>$/);
  });

  it('tells each path and which ones are folders', () => {
    const { responses } = scan(text, 1000);
    const listed = responses.map((response) => {
      const href = hrefOf(response)!;
      const path = decodeURIComponent(href.replace(/^https?:\/\/[^/]+/, '')).replace(/\/$/, '');
      return [path, isCollection(href, response)];
    });
    expect(listed).toEqual(
      [...server.nodes].map(([path, node]) => [path, node.size === undefined])
    );
  });
});

describe('MultistatusScanner', () => {
  const { open, close, response } = XML_STYLES['sabre (two propstats)'];
  const entry = response('/mokuro-reader/a.cbz', { size: 1, lastmod: null, etag: null }, 'a.cbz');

  it('refuses an answer that was cut off, between two entries too', () => {
    expect(() => scan(open + entry + entry.slice(0, 40), 100)).toThrow('cut the listing off');
    expect(() => scan(open + entry + entry, 100)).toThrow('cut the listing off');
    expect(scan(open + entry + entry + close, 100).responses).toHaveLength(2);
  });

  it('keeps an answer whole that declares entities, or shows no entry early on', () => {
    const doctype = `<!DOCTYPE x [<!ENTITY a "b">]>${open}${entry}${close}`;
    for (const text of [
      doctype,
      `<html>${' '.repeat(HEAD_LIMIT + 1000)}${open}${entry}`,
      '<html/>',
      ''
    ]) {
      const { scanner, responses } = scan(text, 1000);
      expect(responses).toEqual([]);
      expect(scanner.unreadable).toBe(true);
      expect(scanner.rest).toBe(text);
    }
  });

  it('does not guess at a path it cannot read for sure', () => {
    const of = (href: string) => hrefOf(`<d:response>${href}<d:propstat/></d:response>`);
    expect(of('<d:href> /a%20b&#x2f;&#99;&amp;.jpg </d:href>')).toBe('/a%20b/c&.jpg');
    expect(of('<d:href>/a&custom;b</d:href>')).toBeNull();
    expect(of('<d:href>/a&toString;b</d:href>')).toBeNull();
    expect(of('<d:href>/a<x/>b</d:href>')).toBeNull();
    expect(of('<d:href/>')).toBeNull();
    // The first href of a lock's owner is not the entry's.
    expect(of('<d:propstat/><d:href>/a</d:href>')).toBeNull();
  });
});
