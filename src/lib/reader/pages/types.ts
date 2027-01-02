/** Why one page is not shown although the source itself works. */
export type PageFailedReason = 'server' | 'refused' | 'not-an-image';
/** Why the whole source waits. */
export type PageWaitReason = 'unreachable' | 'sign-in';

export type PageState =
  | { kind: 'ready'; file: File }
  | { kind: 'loading' }
  /** The whole source waits, and resumes by itself. */
  | { kind: 'waiting'; reason: PageWaitReason }
  /** This page only. */
  | { kind: 'failed'; reason: PageFailedReason }
  /** The folder has no image for this page. */
  | { kind: 'missing' };

/** What `PageSource.load` rejects with. An abort (`dispose`) is `aborted`: never shown. */
export class PageError extends Error {
  constructor(
    public readonly reason: PageWaitReason | PageFailedReason | 'missing' | 'aborted',
    public readonly index: number
  ) {
    super(`Page ${index + 1}: ${reason}`);
    this.name = 'PageError';
  }
}

/**
 * Where the reader's pages come from: an installed volume, or a page folder in
 * the cloud. The reader talks to this and never asks which. Indexes are 0-based
 * positions in the volume's `pages`.
 */
export interface PageSource {
  readonly streamed: boolean;
  readonly count: number;
  /**
   * Synchronous; undefined = not here. While anything holds the `File` of a
   * page, every call returns that SAME one: object URLs are keyed by identity.
   */
  peek(index: number): File | undefined;
  state(index: number): PageState;
  /**
   * The page's size in pixels, as soon as anything told it: the `.mokuro`, the
   * folder listing, `page_locations`, or the page's own bytes. Undefined = not
   * known yet, which only a page of an image-only folder can be; it says nothing
   * about whether the page is here. Once known it stays, unless the page itself
   * was replaced.
   */
  size(index: number): { width: number; height: number } | undefined;
  /** Rejects with a {@link PageError}; never caches a rejection. */
  load(index: number): Promise<File>;
  setView(view: { visible: number[]; direction: 1 | -1 }): void;
  /** No index: every waiting or failed page. */
  retry(index?: number): void;
  /**
   * Called with the index of a page whose {@link state} or {@link size} changed.
   * Returns the unsubscribe.
   */
  subscribe(listener: (index: number) => void): () => void;
  /** Aborts everything of this source. */
  dispose(): void;
}
