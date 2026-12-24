/** A volume that is being read from a page folder in this tab. */
export interface OpenSource {
  readonly scope: string;
  readonly path: string;
  /**
   * The names of its pages that may leave the page cache when space is short,
   * the first to go first. Never one that is on screen or about to be.
   */
  evictable(): string[];
  /** Something in the folder changed: list it again. */
  relist(): void;
  dispose(): void;
}

export const openSources = new Set<OpenSource>();

export function isOpenHere(scope: string, path: string): boolean {
  return [...openSources].some((source) => source.scope === scope && source.path === path);
}
