import { displaynameTagParser, parseXML, prepareFileFromProps } from 'webdav';
import { WEBDAV_ENTITY_LIMITS } from '../../core/providers/webdav-auth';

/** One entry of a PROPFIND answer, as `client.getDirectoryContents` gives it. */
export interface DavItem {
  type: string;
  /** Decoded path below the server URL. */
  filename: string;
  basename: string;
  lastmod: string | null;
  size: number;
  etag?: string | null;
}

/** `.`, `..` and empty segments resolved against the root. */
function segmentsOf(path: string): string[] {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment && segment !== '.') segments.push(segment);
  }
  return segments;
}

/**
 * Reads PROPFIND answers that did not come through `getDirectoryContents`, with
 * the webdav library's own parser and its rules for names. A path is the
 * identity of a file here, so both ways must spell it the same: the tests
 * compare them.
 */
export class ListingParser {
  private readonly base: string[];
  private readonly atRoot: boolean;

  constructor(serverUrl: string) {
    this.base = segmentsOf(decodeURIComponent(new URL(serverUrl).pathname));
    this.atRoot = this.base.length === 0;
  }

  /** Where `href` is below the server URL, decoded, without a trailing slash. */
  filename(href: string): string {
    const path = href.replace(/^https?:\/\/[^/]+/, '');
    if (this.atRoot) {
      return decodeURIComponent((path.startsWith('/') ? path : `/${path}`).replace(/(.)\/$/, '$1'));
    }
    const target = segmentsOf(decodeURIComponent(path));
    let same = 0;
    while (same < this.base.length && this.base[same] === target[same]) same++;
    return `/${[...this.base.slice(same).fill('..'), ...target.slice(same)].join('/')}`;
  }

  /** Every entry but the listed folder itself. */
  async items(xml: string, folder: string): Promise<DavItem[]> {
    if (!xml) throw new Error('Failed parsing directory contents: Empty response');
    const { multistatus } = await parseXML(xml, {
      attributeNamePrefix: '@',
      attributeParsers: [],
      tagParsers: [displaynameTagParser],
      entityDecoder: WEBDAV_ENTITY_LIMITS
    });
    return multistatus.response
      .map((response) =>
        prepareFileFromProps(response.propstat!.prop, this.filename(response.href))
      )
      .filter((item) => item.basename && (item.type === 'file' || item.filename !== folder));
  }
}
