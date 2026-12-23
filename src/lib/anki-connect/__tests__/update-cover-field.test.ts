import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/settings/index.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    settings: writable({
      ankiConnectSettings: {
        enabled: true,
        url: 'http://127.0.0.1:8765',
        updateModelConfigs: {
          Basic: { modelName: 'Basic', deckName: 'Default', fieldMappings: [] }
        }
      }
    }),
    DEFAULT_MODEL_CONFIGS: {}
  };
});
vi.mock('#lib/util/index.js', () => ({ showSnackbar: vi.fn() }));
vi.mock('#lib/util/platform.js', () => ({ isMobilePlatform: () => false }));

import { updateLastCard, type VolumeMetadata } from '../index';

const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => ({
  json: async () => ({ result: null, error: null })
}));

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const COVER = 'data:image/jpeg;base64,Q09WRVI=';
const titles: VolumeMetadata = { seriesTitle: 'Series', volumeTitle: 'Volume' };

/** The note `updateLastCard` sends for one field's template. */
async function sentNote(template: string, metadata: VolumeMetadata, existing = '') {
  await updateLastCard('data:image/jpeg;base64,UEFHRQ==', 's', '', metadata, 1, 'Basic', {
    fieldMappings: [{ fieldName: 'F', template }],
    previousValues: { F: existing }
  });
  const update = fetchMock.mock.calls
    .map(([, init]) => JSON.parse(init.body))
    .find((body) => body.action === 'updateNoteFields');
  return update.params.note as {
    fields: Record<string, string>;
    picture?: { data: string; fields: string[] }[];
  };
}

describe('updateLastCard: a {cover} field', () => {
  it('is cleared and given the cover when there is one', async () => {
    const note = await sentNote('{cover}', { ...titles, coverImage: COVER });
    expect(note.fields).toEqual({ F: '' });
    expect(note.picture).toMatchObject([{ data: 'Q09WRVI=', fields: ['F'] }]);
  });

  // Nothing would replace what an empty string erases.
  it.each([
    ['{cover}', titles],
    [' {cover} ', titles],
    ['<div class="cover">{cover}</div>', titles],
    ['{series}{cover}', {}],
    ['{cover}', { ...titles, coverImage: 'data:' }]
  ])('%s is left alone when the cover is not available', async (template, metadata) => {
    const note = await sentNote(template, metadata);
    expect(note.fields).toEqual({});
    expect(note.picture).toBeUndefined();
  });

  it('that mixes in other content is still updated without the cover', async () => {
    expect((await sentNote('{series} {cover}', titles)).fields).toEqual({ F: 'Series' });
    fetchMock.mockClear();
    expect((await sentNote('{existing}{cover}', titles, '<img src="a.jpg">')).fields).toEqual({
      F: '<img src="a.jpg">'
    });
  });

  it('that also takes the page image is still replaced by it', async () => {
    const note = await sentNote('{image}{cover}', titles);
    expect(note.fields).toEqual({ F: '' });
    expect(note.picture).toMatchObject([{ data: 'UEFHRQ==', fields: ['F'] }]);
  });
});
