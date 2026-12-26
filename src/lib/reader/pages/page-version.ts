/** What tells two versions of one page apart: a `PageFile`, or a kept page's record. */
export interface PageVersion {
  /** 0 = the server does not say. */
  size: number;
  modifiedTime?: string;
  revision?: string;
}

/**
 * Are these the same bytes, as far as anybody told? The revision decides when both
 * sides have one: a server may move the date of a page nobody changed. Else size AND
 * date, so that a page replaced by one of the same size is found.
 */
export function sameVersion(a: PageVersion, b: PageVersion): boolean {
  if (isNameAlone(a) || isNameAlone(b)) return true;
  if (a.revision && b.revision) return a.revision === b.revision;
  const sameSize = a.size === b.size || !a.size || !b.size;
  return sameSize && instantOf(a.modifiedTime) === instantOf(b.modifiedTime);
}

/** Local Folder's listing for a reader: it tells of no version. */
const isNameAlone = (page: PageVersion) => !page.size && !page.modifiedTime && !page.revision;

/** One provider may write one instant in two ways (WebDAV: RFC 1123 or ISO). */
function instantOf(date: string | undefined): number | string | undefined {
  const parsed = Date.parse(date ?? '');
  return Number.isNaN(parsed) ? date : parsed;
}
