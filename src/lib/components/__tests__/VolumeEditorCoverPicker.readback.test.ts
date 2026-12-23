import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

/**
 * Some browsers read an accelerated page canvas back as zeros, and a canvas is
 * accelerated unless its FIRST `getContext('2d')` asks for `willReadFrequently`
 * (#422). Every canvas a cover is cut from is read back, so each must ask.
 */

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const PAGE = { width: 400, height: 300 };

vi.mock('#lib/util/volume-editor.js', () => ({
  getVolumeFiles: vi.fn(async () =>
    ['1.png', '2.png'].map((path) => ({
      path,
      file: new File([PNG], path, { type: 'image/png' })
    }))
  )
}));
vi.mock('#lib/util/index.js', () => ({ showSnackbar: vi.fn() }));
// jsdom loads no image and lays nothing out: just enough of the elements for
// `ImageCropper` to place a crop.
vi.mock('cropperjs', () => {
  customElements.define(
    'cropper-canvas',
    class extends HTMLElement {
      get clientWidth() {
        return 800;
      }
      get clientHeight() {
        return 600;
      }
    }
  );
  customElements.define(
    'cropper-image',
    class extends HTMLElement {
      $ready = async () => ({ naturalWidth: PAGE.width, naturalHeight: PAGE.height });
      $setTransform() {}
    }
  );
  customElements.define(
    'cropper-selection',
    class extends HTMLElement {
      $change() {}
    }
  );
  return {};
});

import VolumeEditorCoverPicker from '../VolumeEditorCoverPicker.svelte';

/** Each canvas asked for a context, with the options of its first ask. */
let contexts: Map<HTMLCanvasElement, unknown>;

beforeEach(() => {
  contexts = new Map();
  URL.createObjectURL = vi.fn(() => 'blob:page');
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ ...PAGE, close: () => {} }))
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    _type: string,
    options?: unknown
  ) {
    if (!contexts.has(this)) contexts.set(this, options);
    return { drawImage() {}, translate() {}, rotate() {} } as unknown as CanvasRenderingContext2D;
  } as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9g=');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openCropper() {
  const onSelect = vi.fn();
  render(VolumeEditorCoverPicker, {
    props: { volumeUuid: 'vol-1', openCropperOnLoad: true, onSelect, onCancel: vi.fn() }
  });
  await screen.findByText('Crop Cover');
  // The crop is placed once the image element has answered.
  await new Promise((resolve) => setTimeout(resolve));
  return onSelect;
}

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name, hidden: true }));

const used = () =>
  [...contexts].map(([{ width, height }, options]) => ({ width, height, options }));

const options = { willReadFrequently: true };

describe('VolumeEditorCoverPicker canvases', () => {
  it('cuts the crop on a canvas that can be read back', async () => {
    const onSelect = await openCropper();
    await press('Use Cropped Image');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(used()).toEqual([{ width: 225, height: 300, options }]);
  });

  it('turns the page on one too', async () => {
    const onSelect = await openCropper();
    await press('Rotate 90°');
    await press('Use Cropped Image');
    expect(onSelect).toHaveBeenCalledTimes(1);
    // The crop, and the turned page it is cut from: a 4:3 page's default 3:4
    // crop is, turned, the whole of it.
    const turned = { width: PAGE.height, height: PAGE.width, options };
    expect(used()).toEqual([turned, turned]);
  });

  it('stitches an appended page on one too', async () => {
    await openCropper();
    await press('Append');
    await waitFor(() => expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalled());
    expect(used()).toEqual([{ width: 2 * PAGE.width, height: PAGE.height, options }]);
  });
});
