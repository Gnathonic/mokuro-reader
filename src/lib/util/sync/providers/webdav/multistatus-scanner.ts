/**
 * Cuts a WebDAV `<multistatus>` answer into its `<response>` elements while it
 * arrives, so that a listing with 200,000 pages in it is never held whole. It
 * finds the boundaries and nothing else; what a response says is read by the
 * webdav library's own parser (`listing-parser.ts`).
 */

/** An answer that shows no `<response>` in its first characters is not cut at all. */
export const HEAD_LIMIT = 64 * 1024;

const START_TAG_NAME = /^<([^\s<>/!?]+)/;
/** One tag; a `>` inside an attribute value does not end it. */
const TAG = /<[^"'>]*(?:"[^"]*"[^"'>]*|'[^']*'[^"'>]*)*>/y;

/** What comes after the markup that starts at `at`; -1 = it has not all arrived. */
function markupEnd(text: string, at: number): number {
  const until = (mark: string, from: number) => {
    const found = text.indexOf(mark, from);
    return found < 0 ? -1 : found + mark.length;
  };
  if (text.startsWith('<!--', at)) return until('-->', at + 4);
  if (text.startsWith('<![CDATA[', at)) return until(']]>', at + 9);
  if (text.startsWith('<?', at)) return until('?>', at + 2);
  // `<!` and a few letters: not enough to tell a comment from CDATA.
  if (text.startsWith('<!', at) && text.length - at < 9) return -1;
  TAG.lastIndex = at;
  return TAG.test(text) ? TAG.lastIndex : -1;
}

const localName = (name: string) => name.slice(name.indexOf(':') + 1);

export class MultistatusScanner {
  private text = '';
  private at = 0;
  private headText: string | null = null;
  private rootName = '';
  /** The response being read: where it starts, and where to look on for its end. */
  private open: { start: number; endTag: string; from: number } | null = null;
  private wholeOnly = false;
  private rootClosed = false;

  /**
   * This answer cannot be cut: take {@link rest} and everything after it as one
   * text. Only ever before the first response was handed out.
   */
  get unreadable(): boolean {
    return this.wholeOnly;
  }

  /** What was pushed and not handed out. */
  get rest(): string {
    return this.text;
  }

  /** The responses that `chunk` completes, as the server wrote them. */
  push(chunk: string): string[] {
    this.text += chunk;
    const responses: string[] = [];
    if (this.wholeOnly) return responses;
    for (;;) {
      this.open ??= this.nextResponse();
      if (!this.open) break;
      const end = this.endOf(this.open);
      if (end < 0) break;
      responses.push(this.text.slice(this.open.start, end));
      this.open = null;
      this.at = end;
    }
    if (this.headText === null) {
      this.wholeOnly ||= this.text.length > HEAD_LIMIT;
      return responses;
    }
    const done = this.open ? this.open.start : this.at;
    if (done > 0) {
      this.text = this.text.slice(done);
      this.at = 0;
      if (this.open) {
        this.open.from -= done;
        this.open.start = 0;
      }
    }
    return responses;
  }

  /** The answer is complete. Throws when it was cut off: what came is not the library. */
  finish(): void {
    if (this.wholeOnly || this.headText === null) {
      this.wholeOnly = true;
      return;
    }
    if (this.open || !this.rootClosed) throw new Error('The server cut the listing off');
  }

  /** These responses as one document again, inside the answer's own root element. */
  documentOf(responses: string[]): string {
    return `${this.headText ?? ''}${responses.join('')}</${this.rootName}>`;
  }

  private nextResponse(): { start: number; endTag: string; from: number } | null {
    for (;;) {
      const start = this.text.indexOf('<', this.at);
      if (start < 0) {
        // Kept while in the head: it is part of `rest`.
        this.at = this.text.length;
        return null;
      }
      this.at = start;
      // Its entities are declared for the whole document.
      if (this.headText === null && /^<!doctype/i.test(this.text.slice(start, start + 9))) {
        this.wholeOnly = true;
        return null;
      }
      const end = markupEnd(this.text, start);
      if (end < 0) return null;
      const name = START_TAG_NAME.exec(this.text.slice(start, end))?.[1];
      if (name && this.headText === null && !this.rootName) this.rootName = name;
      else if (name && localName(name) === 'response') {
        this.headText ??= this.text.slice(0, start);
        return { start, endTag: `</${name}`, from: end };
      }
      this.rootClosed ||= this.text.startsWith(`</${this.rootName}`, start);
      this.at = end;
    }
  }

  /** After the end tag of the open response; -1 = not here yet. */
  private endOf(open: { endTag: string; from: number }): number {
    for (;;) {
      const close = this.text.indexOf(open.endTag, open.from);
      if (close < 0) return -1;
      const special = this.text.slice(open.from, close).indexOf('<!');
      if (special >= 0) {
        // CDATA or a comment may hold the very text of the end tag.
        const end = markupEnd(this.text, open.from + special);
        if (end < 0) return -1;
        open.from = end;
        continue;
      }
      const after = close + open.endTag.length;
      if (after >= this.text.length) return -1;
      if (/[\s>]/.test(this.text[after])) {
        const end = this.text.indexOf('>', after);
        return end < 0 ? -1 : end + 1;
      }
      // `</D:responsedescription>`
      open.from = after;
    }
  }
}

const HREF = /^<[^>]*>\s*<(?:[^\s<>/:]+:)?href(?:\s[^<>]*)?>([\s\S]*?)<\/(?:[^\s<>/:]+:)?href\s*>/;
const ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"]
]);

/**
 * The `href` a response starts with, its XML undone but its URL encoding kept;
 * null when it cannot be told for sure (the response is then parsed in full).
 */
export function hrefOf(response: string): string | null {
  const raw = HREF.exec(response)?.[1];
  if (raw === undefined) return null;
  let known = true;
  const text = raw
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((part, index) => {
      if (index % 2 === 1) return part.slice(9, -3);
      if (part.includes('<')) known = false;
      return part.replace(/&([^;]*);?/g, (_, name: string) => {
        const code = /^#(?:x([0-9a-f]+)|(\d+))$/i.exec(name);
        const point = code ? parseInt(code[1] ?? code[2], code[1] ? 16 : 10) : 0;
        if (point > 0 && point <= 0x10ffff) return String.fromCodePoint(point);
        known &&= ENTITIES.has(name);
        return ENTITIES.get(name) ?? '';
      });
    })
    .join('')
    .trim();
  return known && text ? text : null;
}

const COLLECTION = /<(?:[^\s<>/:]+:)?collection[\s/>]/;

/** Is this the response of a folder? Most servers end its `href` with a slash, not all. */
export function isCollection(href: string, response: string): boolean {
  return href.endsWith('/') || COLLECTION.test(response);
}
