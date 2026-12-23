import type { Page } from '#lib/types/index.js';
import { matchFilesToPages } from '#lib/reader/image-cache.js';
import { PageError, type PageSource, type PageState } from './types';

/** An installed volume: every page is here from the start, or missing for good. */
export class LocalPageSource implements PageSource {
  readonly streamed = false;
  private readonly files: (File | undefined)[];

  constructor(
    files: Record<string, File>,
    private readonly pages: Page[]
  ) {
    this.files = matchFilesToPages(files, pages);
  }

  get count(): number {
    return this.pages.length;
  }

  peek(index: number): File | undefined {
    return this.files[index];
  }

  state(index: number): PageState {
    const file = this.files[index];
    return file ? { kind: 'ready', file } : { kind: 'missing' };
  }

  size(index: number): { width: number; height: number } | undefined {
    return sizeOfPage(this.pages[index]);
  }

  async load(index: number): Promise<File> {
    const file = this.files[index];
    if (!file) throw new PageError('missing', index);
    return file;
  }

  setView(): void {}
  retry(): void {}
  subscribe(): () => void {
    return () => {};
  }
  dispose(): void {}
}

/** The size a `.mokuro` (or an import) gives; 0 x 0 stands for "not known". */
export function sizeOfPage(
  page: Pick<Page, 'img_width' | 'img_height'> | undefined
): { width: number; height: number } | undefined {
  return page && page.img_width > 0 && page.img_height > 0
    ? { width: page.img_width, height: page.img_height }
    : undefined;
}
