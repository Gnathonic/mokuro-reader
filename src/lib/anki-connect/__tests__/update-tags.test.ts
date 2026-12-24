import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const h = vi.hoisted(() => ({ showSnackbar: vi.fn() }));

vi.mock('#lib/settings/index.js', () => ({
  settings: writable({
    ankiConnectSettings: {
      url: 'http://localhost:8765',
      enabled: true,
      selectedModel: 'Basic',
      connectionData: null,
      createModelConfigs: {},
      updateModelConfigs: {
        Basic: { modelName: 'Basic', deckName: 'Default', fieldMappings: [] }
      },
      cardMode: 'update'
    }
  }),
  DEFAULT_MODEL_CONFIGS: {}
}));
vi.mock('#lib/util/index.js', () => ({ showSnackbar: h.showSnackbar }));
// Every test here runs on a phone: what decides is the Anki that answers.
vi.mock('#lib/util/platform.js', () => ({ isMobilePlatform: () => true }));

import { updateLastCard } from '../index';

const IMAGE = 'data:image/jpeg;base64,QUJD';
const UPDATED = 'Card updated!';
const TAGS_NOT_ADDED = 'Card updated, but the tags could not be added';

type Reply = { result?: unknown; error?: string | null };
let requests: Array<{ action: string; params: any }>;
let addTagsReply: () => Reply | Promise<Reply>;
let updateReply: Reply;

beforeEach(() => {
  requests = [];
  addTagsReply = () => ({ result: null, error: null });
  updateReply = { result: null, error: null };
  h.showSnackbar.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { action, params } = JSON.parse(String(init.body));
      requests.push({ action, params });
      const reply = action === 'addTags' ? await addTagsReply() : updateReply;
      return { json: async () => reply };
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const update = (tags: string, previousTags?: string[]) =>
  updateLastCard(IMAGE, '文', tags, { seriesTitle: 'A B' }, 42, 'Basic', {
    fieldMappings: [{ fieldName: 'Back', template: '{sentence}' }],
    previousTags
  });
const actions = () => requests.map((r) => r.action);
const lastMessage = () => h.showSnackbar.mock.calls.at(-1)?.[0];

describe('updateLastCard: tags, on a phone', () => {
  it('adds the tags when the connected Anki can', async () => {
    await update('{existing} {series}', ['old']);

    expect(actions()).toEqual(['updateNoteFields', 'addTags']);
    expect(requests[1].params).toEqual({ notes: [42], tags: 'old A_B' });
    expect(lastMessage()).toBe(UPDATED);
  });

  it.each<[string, () => Reply]>([
    ['refuses the action', () => ({ result: null, error: 'unsupported action' })],
    ['answers with an error alone', () => ({ error: 'JsonSyntaxException ...' })],
    // AnkiConnect Android sends every action it does not know to its version text.
    ['answers with its version text', () => ({ result: 'AnkiConnect v.6', error: null })],
    [
      'cannot be reached any more',
      () => {
        throw new TypeError('Failed to fetch');
      }
    ]
  ])('keeps the update and says the tags are missing when Anki %s', async (_name, reply) => {
    addTagsReply = reply;

    await update('mokuro');

    expect(actions().slice(0, 2)).toEqual(['updateNoteFields', 'addTags']);
    expect(lastMessage()).toBe(TAGS_NOT_ADDED);
    expect(h.showSnackbar).not.toHaveBeenCalledWith(UPDATED);
  });

  it('reports the update when Anki never answers about the tags', async () => {
    vi.useFakeTimers();
    try {
      addTagsReply = () => new Promise(() => {});
      const done = update('mokuro');
      await vi.advanceTimersByTimeAsync(9_000);
      expect(lastMessage()).not.toMatch(/^Card updated/);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(lastMessage()).toBe('Card updated, but Anki did not confirm the tags');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, string, string[] | undefined]>([
    ['the default {existing}', '{existing}', ['old', 'older']],
    // What AnkiConnect Android's notesInfo gives for a note without tags.
    ['{existing} on a note without tags', '{existing}', ['']],
    ['a tag the note already has', '{existing} {series}', ['A_B']],
    ['no tags', '', undefined]
  ])('asks for nothing when there is no new tag: %s', async (_name, tags, previousTags) => {
    addTagsReply = () => ({ result: null, error: 'unsupported action' });

    await update(tags, previousTags);

    expect(actions()).toEqual(['updateNoteFields']);
    expect(lastMessage()).toBe(UPDATED);
  });

  it('does not try the tags when the update itself failed', async () => {
    updateReply = { result: null, error: 'note was not found: 42' };

    await update('mokuro');

    expect(actions()).toEqual(['updateNoteFields']);
    expect(lastMessage()).toBe('Error: note was not found: 42');
  });
});
