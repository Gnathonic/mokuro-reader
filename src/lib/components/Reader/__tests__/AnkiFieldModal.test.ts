import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';

vi.mock('$app/env', () => ({ browser: true }));

import AnkiFieldModal from '../AnkiFieldModal.svelte';
import {
  closeAnkiModal,
  openConfigureModal,
  openCreateModal,
  openUpdateModal
} from '#lib/anki-connect/index.js';
import {
  migrateProfiles,
  settings,
  updateAnkiSetting,
  type ModelConfig
} from '#lib/settings/index.js';

const MODEL = 'Mining';
type ConfigKey = 'createModelConfigs' | 'updateModelConfigs';

/** Stores a note type's config as an earlier session would have left it. */
function saveConfig(key: ConfigKey, tags?: string) {
  const config: ModelConfig = {
    modelName: MODEL,
    deckName: 'Default',
    fieldMappings: [{ fieldName: 'Front', template: '{selection}' }],
    ...(tags === undefined ? {} : { tags })
  };
  updateAnkiSetting(key, { [MODEL]: config });
}

const savedConfig = (key: ConfigKey) => get(settings).ankiConnectSettings[key][MODEL];

beforeEach(() => {
  updateAnkiSetting('connectionData', {
    connected: true,
    decks: ['Default'],
    models: [MODEL],
    modelFields: { [MODEL]: ['Front'] }
  });
  updateAnkiSetting('selectedModel', MODEL);
  updateAnkiSetting('cardMode', 'create');
  updateAnkiSetting('createModelConfigs', {});
  updateAnkiSetting('updateModelConfigs', {});
  updateAnkiSetting('tags', '');
});

afterEach(() => {
  closeAnkiModal();
  cleanup();
});

/** The open window with its fields shown, and what its Tags row holds. */
async function openWindow(mode: 'create' | 'update' | 'configure') {
  const view = render(AnkiFieldModal);
  // As the reader opens it: with the old global tags. No image, so no cropper.
  const globalTags = get(settings).ankiConnectSettings.tags;
  const metadata = { seriesTitle: 'Series', volumeTitle: 'Volume' };
  if (mode === 'configure') {
    openConfigureModal(MODEL);
  } else if (mode === 'create') {
    openCreateModal('', '猫', '猫だ', globalTags, metadata);
  } else {
    openUpdateModal('', { Front: '猫' }, 1, MODEL, ['old'], '猫', '猫だ', globalTags, metadata);
  }

  const tagsRow = () => view.queryByText('Tags')?.closest('button') ?? null;
  if (mode !== 'configure') await fireEvent.click(await view.findByText('Fields'));
  else if (!tagsRow()) await fireEvent.click(await view.findByText('Fields'));
  await waitFor(() => expect(tagsRow()).not.toBeNull());
  await fireEvent.click(tagsRow()!);
  const input = await waitFor(() => {
    const el = tagsRow()!.parentElement!.querySelector('textarea');
    expect(el).not.toBeNull();
    return el!;
  });
  return { ...view, input, row: within(tagsRow()!) };
}

async function reopen(mode: 'create' | 'update' | 'configure') {
  closeAnkiModal();
  cleanup();
  return openWindow(mode);
}

describe('AnkiFieldModal tags', () => {
  it.each(['create', 'update'] as const)(
    "%s: the note type's own tags win over the old global ones",
    async (mode) => {
      updateAnkiSetting('tags', '{series}');
      saveConfig(`${mode}ModelConfigs`, 'mined {volume}');

      const { input, row, queryByText } = await openWindow(mode);

      expect(input.value).toBe('mined {volume}');
      expect(row.queryByText('mined Volume')).not.toBeNull();
      expect(queryByText('Template changes unsaved')).toBeNull();
    }
  );

  it.each(['create', 'update'] as const)(
    '%s: the old global tags are used when the note type has none',
    async (mode) => {
      updateAnkiSetting('tags', '{series}');
      saveConfig(`${mode}ModelConfigs`);

      const { input } = await openWindow(mode);

      expect(input.value).toBe('{series}');
    }
  );

  it('without any tags, a new card gets none and an updated card keeps its own', async () => {
    expect((await openWindow('create')).input.value).toBe('');
    expect((await reopen('update')).input.value).toBe('{existing}');
  });

  it.each([
    ['create', ''],
    ['update', '{existing}']
  ] as const)(
    '%s: the old global tags can be cleared for the note type, and stay cleared',
    async (mode, shownAfter) => {
      updateAnkiSetting('tags', '{series}');
      const { input, getByText } = await openWindow(mode);

      await fireEvent.input(input, { target: { value: '' } });
      await fireEvent.click(getByText('Save Templates'));
      // The settings as the next start reads them back
      const stored = JSON.parse(JSON.stringify({ p: get(settings) }));
      const { ankiConnectSettings } = migrateProfiles(stored).p;
      updateAnkiSetting(`${mode}ModelConfigs`, ankiConnectSettings[`${mode}ModelConfigs`]);

      expect((await reopen(mode)).input.value).toBe(shownAfter);
    }
  );

  it('turning on Quick Capture keeps the tags the window shows', async () => {
    updateAnkiSetting('tags', '{series}');
    const { getByLabelText } = await openWindow('create');

    await fireEvent.click(getByLabelText('Quick Capture'));

    expect(savedConfig('createModelConfigs')).toMatchObject({
      quickCapture: true,
      tags: '{series}'
    });
  });

  it('Save Configuration leaves the old global tags in use unless the tags were edited', async () => {
    updateAnkiSetting('tags', '{series}');
    const first = await openWindow('configure');
    await fireEvent.click(first.getByText('Save Configuration'));
    expect((await reopen('create')).input.value).toBe('{series}');

    // Cleared for the note type: saving the configuration again keeps it so
    saveConfig('createModelConfigs', '');
    const second = await reopen('configure');
    await fireEvent.click(second.getByText('Save Configuration'));
    expect((await reopen('create')).input.value).toBe('');
  });

  it('Save Configuration keeps them for updated cards too, where the row shows {existing}', async () => {
    updateAnkiSetting('tags', '{series}');
    updateAnkiSetting('cardMode', 'update');
    const { getByText } = await openWindow('configure');
    await fireEvent.click(getByText('Save Configuration'));

    expect(savedConfig('updateModelConfigs').tags).toBeUndefined();
    expect((await reopen('update')).input.value).toBe('{series}');
  });

  it('tags cleared in the configuration stay cleared', async () => {
    updateAnkiSetting('tags', '{series}');
    saveConfig('createModelConfigs', 'mined');
    const { input, getByText } = await openWindow('configure');

    await fireEvent.input(input, { target: { value: '' } });
    await fireEvent.click(getByText('Save Configuration'));

    expect((await reopen('create')).input.value).toBe('');
  });
});
