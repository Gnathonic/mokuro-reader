import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { convertToWebP, generateThumbnail } from './thumbnails';

const picaMock = vi.hoisted(() => ({
  resize: vi.fn(async () => {}),
  toBlob: vi.fn(
    async (_canvas: HTMLCanvasElement, mimeType: string) => new Blob(['webp'], { type: mimeType })
  )
}));

vi.mock('pica', () => ({
  Pica: class {
    resize = picaMock.resize;
    toBlob = picaMock.toBlob;
  }
}));

class MockImage {
  width = 600;
  height = 800;
  onload: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  set src(_value: string) {
    queueMicrotask(() => this.onload?.());
  }

  get src(): string {
    return '';
  }
}

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

describe('thumbnail canvas context', () => {
  let getContextSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubGlobal('Image', MockImage);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:thumbnail-test')
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    });
    getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation(function (this: HTMLCanvasElement) {
        return {
          canvas: this,
          drawImage: vi.fn(),
          imageSmoothingEnabled: false,
          imageSmoothingQuality: 'low'
        } as unknown as CanvasRenderingContext2D;
      });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      callback: BlobCallback,
      type?: string
    ) {
      callback(new Blob(['webp'], { type: type ?? 'image/webp' }));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalCreateObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
    } else {
      delete (URL as unknown as Record<string, unknown>).createObjectURL;
    }
    if (originalRevokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
    } else {
      delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });

  it('uses software-backed canvases whose pixels are read back immediately', async () => {
    const source = new File(['page-image'], '001.jpg', { type: 'image/jpeg' });
    const result = await generateThumbnail(source);

    expect(result.width).toBe(250);
    expect(result.height).toBe(333);
    expect(result.file.name).toBe('thumbnail_001.webp');

    await convertToWebP(result.file);

    expect(getContextSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of getContextSpy.mock.calls) {
      expect(call[0]).toBe('2d');
      expect(call[1]).toEqual({ willReadFrequently: true });
    }
  });

  describe('off the default path (which strategy works is module state)', () => {
    /** The canvases asked for a context, and the options of each one's first ask. */
    function firstContexts() {
      const first = new Map<HTMLCanvasElement, unknown>();
      const canvases = getContextSpy.mock.contexts as HTMLCanvasElement[];
      for (const [i, canvas] of canvases.entries()) {
        if (!first.has(canvas)) first.set(canvas, getContextSpy.mock.calls[i][1]);
      }
      return [...first].map(([{ width, height }, options]) => ({ width, height, options }));
    }

    const options = { willReadFrequently: true };

    beforeEach(() => vi.resetModules());
    afterEach(() => {
      picaMock.resize.mockReset();
      picaMock.resize.mockImplementation(async () => {});
    });

    it('covers the destination of the canvas-native resize', async () => {
      picaMock.resize.mockRejectedValue(new Error('no resizer'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const fresh = await import('./thumbnails');

      await fresh.generateThumbnail(new File(['page-image'], '001.jpg'));

      expect(firstContexts()).toEqual([
        { width: 600, height: 800, options },
        { width: 250, height: 333, options }
      ]);
    });

    it('covers the prescaled copy of a large page', async () => {
      vi.stubGlobal(
        'Image',
        class extends MockImage {
          width = 3000;
          height = 4000;
        }
      );
      picaMock.resize
        .mockRejectedValueOnce(new Error('default'))
        .mockRejectedValueOnce(new Error('js-only'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const fresh = await import('./thumbnails');

      await fresh.generateThumbnail(new File(['page-image'], '001.jpg'));

      expect(firstContexts()).toEqual([
        { width: 3000, height: 4000, options },
        { width: 1732, height: 2309, options }
      ]);
    });

    it('covers the canvas the resizer is warmed up on', async () => {
      const fresh = await import('./thumbnails');

      fresh.warmThumbnailer();

      expect(picaMock.resize).toHaveBeenCalledTimes(1);
      expect(firstContexts()).toEqual([{ width: 64, height: 64, options }]);
    });
  });
});
