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
});
