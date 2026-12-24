import type { PageSource, PageState } from '#lib/reader/pages/types.js';
import type { Page } from '#lib/types/index.js';
import type { ProviderType } from '#lib/util/sync/provider-interface.js';

interface Size {
  width: number;
  height: number;
}

/** A page's size when no page of the volume has told one yet. */
const USUAL_SIZE: Size = { width: 1000, height: 1400 };
const NOT_KNOWN: Size = { width: 0, height: 0 };
const BLANK: Page = { version: '', img_path: '', img_width: 0, img_height: 0, blocks: [] };

/** What a scroll strip does so that its pages stay put while pages get their sizes. */
export interface StripPlace {
  /** A scroll, a drag or a zoom is under way: moving the strip now would fight it. */
  isMoving(): boolean;
  /** Call `change`, and keep the page being read where it is. */
  keep(change: () => void): void;
}

/**
 * The open volume's {@link PageSource} as runes can follow it: whatever reads
 * `file`, `state` or `layout` runs again when that changes. An installed volume's
 * source never changes, so nothing here ever fires for one.
 */
export class PageSourceView {
  #changes = 0;
  /** Moves whenever the state of any page did. */
  #states = $state.raw(0);
  /** The sizes the pages are laid out with: a strip takes new ones between two motions. */
  #sizes = $state.raw<{ count: number; known: ReadonlyMap<number, Size>; guess: Size }>({
    count: 0,
    known: new Map(),
    guess: USUAL_SIZE
  });
  #place: StripPlace | null = null;
  #frame: number | null = null;
  readonly #stop: () => void;

  constructor(
    readonly source: PageSource,
    /** Where the pages come from, for what the reader says; null = this device. */
    readonly provider: ProviderType | null = null
  ) {
    if (source.streamed) this.#takeSizes();
    this.#stop = source.subscribe((index) => this.#changed(index));
  }

  get streamed(): boolean {
    return this.source.streamed;
  }

  file(index: number): File | undefined {
    void this.#states;
    return this.source.peek(index);
  }

  state(index: number): PageState {
    void this.#states;
    return this.source.state(index);
  }

  /**
   * `text` as the pages to lay out: as many as the source has, each with its size.
   * `measured` has 0 x 0 for a page nobody has measured, `pages` a likely size.
   * Both are `text` itself for an installed volume.
   */
  layout(text: Page[]): { pages: Page[]; measured: Page[] } {
    if (!this.streamed) return { pages: text, measured: text };
    const { count, known, guess } = this.#sizes;
    const measured = Array.from({ length: count }, (_, index) => {
      const page = text[index] ?? BLANK;
      const own = isMeasured(page) ? sizeOf(page) : undefined;
      // Text boxes are placed in their own page's pixels, whatever the image has.
      const size = page.blocks.length > 0 ? (own ?? known.get(index)) : (known.get(index) ?? own);
      return withSize(page, size ?? NOT_KNOWN);
    });
    const pages = measured.map((page) => (isMeasured(page) ? page : withSize(page, guess)));
    return { pages, measured };
  }

  /** The strip these pages are in, while there is one; null = sizes apply at once. */
  setPlace(place: StripPlace | null): void {
    this.#place = place;
  }

  /**
   * The pages come from another source now, with other sizes: `change` puts it
   * in this one's place, in a strip while it rests and keeps the page being read.
   */
  handOver(change: () => void): void {
    if (!this.#place) return change();
    requestAnimationFrame(() => {
      if (!this.#place || this.#place.isMoving()) this.handOver(change);
      else this.#place.keep(change);
    });
  }

  dispose(): void {
    this.#stop();
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#frame = null;
    this.source.dispose();
  }

  #changed(index: number): void {
    // Not `#states++`: that reads it, and an effect that got here would follow it.
    this.#states = ++this.#changes;
    const { count, known } = this.#sizes;
    if (this.source.count !== count || !isSame(this.source.size(index), known.get(index))) {
      this.#queueSizes();
    }
  }

  #queueSizes(): void {
    if (!this.#place) return this.#takeSizes();
    this.#frame ??= requestAnimationFrame(() => {
      this.#frame = null;
      if (this.#place?.isMoving()) return this.#queueSizes();
      if (this.#place) this.#place.keep(() => this.#takeSizes());
      else this.#takeSizes();
    });
  }

  #takeSizes(): void {
    const { count } = this.source;
    const known = new Map<number, Size>();
    for (let index = 0; index < count; index++) {
      const size = this.source.size(index);
      if (size) known.set(index, size);
    }
    const sizes = [...known.values()];
    const guess = sizes.length
      ? { width: median(sizes.map((s) => s.width)), height: median(sizes.map((s) => s.height)) }
      : USUAL_SIZE;
    this.#sizes = { count, known, guess };
  }
}

const isMeasured = (page: Page) => page.img_width > 0 && page.img_height > 0;
const sizeOf = (page: Page): Size => ({ width: page.img_width, height: page.img_height });
const isSame = (a: Size | undefined, b: Size | undefined) =>
  a?.width === b?.width && a?.height === b?.height;

/** The same object when it has that size already: a new one redraws the page's text. */
function withSize(page: Page, { width, height }: Size): Page {
  return page.img_width === width && page.img_height === height
    ? page
    : { ...page, img_width: width, img_height: height };
}

function median(values: number[]): number {
  return values.sort((a, b) => a - b)[values.length >> 1];
}
