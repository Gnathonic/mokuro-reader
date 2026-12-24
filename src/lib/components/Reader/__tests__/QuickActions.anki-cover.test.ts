import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { get, type Writable } from 'svelte/store';
import type { Page } from '#lib/types/index.js';

const h = vi.hoisted(() => ({ getVolume: vi.fn() }));

vi.mock('#lib/catalog/db.js', () => ({ db: { volumes: { get: h.getVolume } } }));
vi.mock('#lib/settings/index.js', async (importOriginal) => {
  const { writable } = await import('svelte/store');
  return {
    ...(await importOriginal<object>()),
    settings: writable({
      quickActions: true,
      ankiConnectSettings: { enabled: true, tags: 'mining' }
    }),
    volumes: writable({ v1: { series_title: 'Series', volume_title: 'Volume' } })
  };
});

import QuickActions from '../QuickActions.svelte';
import { textBoxPickerStore } from '../text-box-picker';
import { volumes } from '#lib/settings/index.js';

// The test setup swaps in Node's Blob/File, which jsdom's FileReader refuses.
class NodeFileReader {
  result: string | null = null;
  onloadend: (() => void) | null = null;
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((buf) => {
      this.result = `data:${blob.type};base64,${btoa(String.fromCharCode(...new Uint8Array(buf)))}`;
      this.onloadend?.();
    });
  }
}

beforeEach(() => {
  vi.stubGlobal('FileReader', NodeFileReader);
  URL.createObjectURL = vi.fn(() => 'blob:page');
});
afterEach(() => {
  cleanup();
  textBoxPickerStore.set({ open: false });
  vi.unstubAllGlobals();
});

async function addImageToAnki() {
  const { getByLabelText } = render(QuickActions, {
    props: {
      left: vi.fn(),
      right: vi.fn(),
      src1: new File(['page'], '001.jpg', { type: 'image/jpeg' }),
      src2: undefined,
      volumeUuid: 'v1',
      page1: { img_path: '001.jpg', blocks: [] } as unknown as Page,
      page1Number: 1
    }
  });
  await fireEvent.click(getByLabelText('Quick actions menu'));
  await fireEvent.click(getByLabelText('Add image to Anki'));
  await waitFor(() => expect(get(textBoxPickerStore).open).toBe(true));
  return get(textBoxPickerStore).metadata;
}

describe('QuickActions: Add image to Anki', () => {
  it('hands the volume cover on with the titles', async () => {
    h.getVolume.mockResolvedValue({
      thumbnail: new File(['cover'], 't.jpg', { type: 'image/jpeg' })
    });
    expect(await addImageToAnki()).toEqual({
      seriesTitle: 'Series',
      volumeTitle: 'Volume',
      coverImage: `data:image/jpeg;base64,${btoa('cover')}`
    });
    expect(h.getVolume).toHaveBeenCalledWith('v1');
  });

  // A volume never read before has no reading record; its cover must not be
  // named like every other untitled one (Anki overwrites a file by name).
  it('takes titles the reading record lacks from the volume', async () => {
    const store = volumes as unknown as Writable<object>;
    const before = get(store);
    store.set({});
    h.getVolume.mockResolvedValue({ series_title: 'Row series', volume_title: 'Row volume' });
    expect(await addImageToAnki()).toEqual({
      seriesTitle: 'Row series',
      volumeTitle: 'Row volume'
    });
    store.set(before);
  });

  it('still opens the picker when the cover cannot be read', async () => {
    h.getVolume.mockRejectedValue(new Error('closed'));
    expect(await addImageToAnki()).toEqual({ seriesTitle: 'Series', volumeTitle: 'Volume' });
  });
});
