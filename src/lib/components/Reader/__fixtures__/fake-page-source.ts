import { PageError, type PageSource, type PageState } from '#lib/reader/pages/types.js';

interface Size {
  width: number;
  height: number;
}

/** A streamed volume whose pages arrive, fail and get their sizes when a test says so. */
export class FakePageSource implements PageSource {
  readonly streamed = true;
  readonly views: { visible: number[]; direction: 1 | -1 }[] = [];
  readonly retried: (number | undefined)[] = [];
  loads = 0;
  disposed = 0;
  readonly #states = new Map<number, PageState>();
  readonly #sizes = new Map<number, Size>();
  readonly #listeners = new Set<(index: number) => void>();

  constructor(
    public count: number,
    sizes: (Size | undefined)[] = []
  ) {
    sizes.forEach((size, index) => size && this.#sizes.set(index, size));
  }

  peek(index: number): File | undefined {
    const state = this.state(index);
    return state.kind === 'ready' ? state.file : undefined;
  }

  state(index: number): PageState {
    return this.#states.get(index) ?? { kind: 'loading' };
  }

  size(index: number): Size | undefined {
    return this.#sizes.get(index);
  }

  load(index: number): Promise<File> {
    this.loads++;
    return Promise.reject(new PageError('missing', index));
  }

  setView(view: { visible: number[]; direction: 1 | -1 }): void {
    this.views.push(view);
  }

  retry(index?: number): void {
    this.retried.push(index);
  }

  subscribe(listener: (index: number) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    this.disposed++;
  }

  /** Like the real source: the size is known when the page is told of. */
  arrive(index: number, size?: Size): File {
    const file = new File([new Uint8Array(4)], `${index + 1}.jpg`, { type: 'image/jpeg' });
    if (size) this.#sizes.set(index, size);
    this.set(index, { kind: 'ready', file });
    return file;
  }

  set(index: number, state: PageState): void {
    this.#states.set(index, state);
    this.changed(index);
  }

  measure(index: number, size: Size): void {
    this.#sizes.set(index, size);
    this.changed(index);
  }

  changed(index: number): void {
    for (const listener of [...this.#listeners]) listener(index);
  }

  get listeners(): number {
    return this.#listeners.size;
  }
}
