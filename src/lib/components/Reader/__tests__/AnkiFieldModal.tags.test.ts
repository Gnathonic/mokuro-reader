import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';

vi.mock('$app/env', () => ({ browser: true }));
// A phone; what matters is which Anki it is connected to.
vi.mock('#lib/util/platform.js', () => ({
  isMobilePlatform: () => true,
  getPlatformLabel: () => 'Mobile'
}));

import { closeAnkiModal, openUpdateModal } from '#lib/anki-connect/index.js';
import { updateAnkiSetting } from '#lib/settings/index.js';
import AnkiFieldModal from '../AnkiFieldModal.svelte';

function connect(isAndroid: boolean | undefined) {
  updateAnkiSetting('connectionData', {
    connected: true,
    version: 6,
    decks: ['Default'],
    models: ['Basic'],
    modelFields: { Basic: ['Front', 'Back'] },
    isAndroid
  });
}

async function openedTagsField() {
  const view = render(AnkiFieldModal);
  openUpdateModal('', { Front: 'a', Back: 'b' }, 42, 'Basic', ['old'], '文', '文');
  await fireEvent.click(await view.findByText('Fields'));
  const row = (await view.findByText('Tags')).closest('button') as HTMLButtonElement;
  await fireEvent.click(row);
  await tick();
  return { view, row };
}

beforeEach(() => {
  Element.prototype.animate ??= vi.fn(() => ({ cancel() {}, finished: Promise.resolve() })) as any;
});
afterEach(() => {
  closeAnkiModal();
  cleanup();
  updateAnkiSetting('connectionData', null);
});

describe('AnkiFieldModal: the tags of a card being updated, on a phone', () => {
  // undefined: a connection stored before Android was detected.
  it.each([false, undefined])('can be edited with a desktop Anki (isAndroid %s)', async (known) => {
    connect(known);
    const { view, row } = await openedTagsField();

    expect(row.disabled).toBe(false);
    expect(view.getByPlaceholderText('Template...')).toBeTruthy();
    expect(view.queryByText(/AnkiConnect Android/)).toBeNull();
  });

  it('can be edited with AnkiConnect Android too, and says what it cannot do', async () => {
    connect(true);
    const { view, row } = await openedTagsField();

    expect(row.disabled).toBe(false);
    expect(view.getByText(/AnkiConnect Android cannot add tags/)).toBeTruthy();
  });
});
