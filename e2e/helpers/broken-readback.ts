import type { Page } from '@playwright/test';

/**
 * A browser with the fault of #422, modelled from its report: reading back an
 * accelerated 2D canvas gives zeros. A page canvas is accelerated unless its
 * FIRST `getContext('2d')` asked for `willReadFrequently`; an `OffscreenCanvas`
 * reads back correctly, as reported. No browser Playwright ships has the fault,
 * so this is what lets a spec take the real import through it.
 */
export async function breakCanvasReadback(page: Page) {
  await page.addInitScript(() => {
    const accelerated = new WeakSet<HTMLCanvasElement>();
    const seen = new WeakSet<HTMLCanvasElement>();
    const proto = HTMLCanvasElement.prototype;
    const { getContext, toBlob, toDataURL } = proto;

    proto.getContext = function (this: HTMLCanvasElement, type: string, options?: unknown) {
      const context = getContext.call(
        this,
        type as '2d',
        options as CanvasRenderingContext2DSettings
      );
      if (type === '2d' && context && !seen.has(this)) {
        seen.add(this);
        if (!(options as CanvasRenderingContext2DSettings | undefined)?.willReadFrequently)
          accelerated.add(this);
      }
      return context;
    } as typeof proto.getContext;

    /** What a read of `source` gives: itself, or zeros of its size. */
    const read = <T>(source: T): T => {
      if (!(source instanceof HTMLCanvasElement) || !accelerated.has(source)) return source;
      const zeros = document.createElement('canvas');
      zeros.width = source.width;
      zeros.height = source.height;
      return zeros as T;
    };

    proto.toBlob = function (this: HTMLCanvasElement, ...args: Parameters<typeof toBlob>) {
      return toBlob.apply(read(this), args);
    };
    proto.toDataURL = function (this: HTMLCanvasElement, ...args: Parameters<typeof toDataURL>) {
      return toDataURL.apply(read(this), args);
    };

    const context2d = CanvasRenderingContext2D.prototype;
    const { getImageData, drawImage } = context2d;
    // Drawing an accelerated canvas onto one in software reads it back too:
    // that is how the resizer takes its tiles.
    context2d.drawImage = function (
      this: CanvasRenderingContext2D,
      source: CanvasImageSource,
      ...rest: number[]
    ) {
      const from = accelerated.has(this.canvas) ? source : read(source);
      return (drawImage as (...args: unknown[]) => void).call(this, from, ...rest);
    } as typeof drawImage;
    const offscreen2d = OffscreenCanvasRenderingContext2D.prototype;
    const offscreenDraw = offscreen2d.drawImage;
    offscreen2d.drawImage = function (
      this: OffscreenCanvasRenderingContext2D,
      source: CanvasImageSource,
      ...rest: number[]
    ) {
      return (offscreenDraw as (...args: unknown[]) => void).call(this, read(source), ...rest);
    } as typeof offscreenDraw;
    context2d.getImageData = function (
      this: CanvasRenderingContext2D,
      ...args: Parameters<typeof getImageData>
    ) {
      const data = getImageData.apply(this, args);
      if (accelerated.has(this.canvas)) data.data.fill(0);
      return data;
    };

    const { createImageBitmap } = window;
    window.createImageBitmap = ((source: ImageBitmapSource, ...rest: []) =>
      createImageBitmap(read(source), ...rest)) as typeof window.createImageBitmap;
  });
}
