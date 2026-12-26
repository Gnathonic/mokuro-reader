import { beforeEach, describe, expect, it } from 'vitest';
import type { SyncProvider } from './provider-interface';
import { isUploadUnfinished, noteUpload } from './unfinished-uploads';

/** `id`: a folder is given one when it is picked, and another one after a sign-out. */
const folder = (id: string | null) =>
  ({ type: 'filesystem', libraryId: () => id }) as unknown as SyncProvider;
const server = (accountScope?: string) =>
  ({ type: 'webdav', getStatus: () => ({ accountScope }) }) as unknown as SyncProvider;
const PATH = 'S/Vol 1';
const unfinished = (provider: SyncProvider, path = PATH) => isUploadUnfinished(provider, path);

beforeEach(() => localStorage.clear());

describe('an unfinished upload to a Local Folder', () => {
  it('is still one when the same folder is picked after a sign-out', () => {
    noteUpload(folder('a'), PATH, true);
    expect(unfinished(folder('b'))).toBe(true);
    expect(unfinished(folder(null))).toBe(true);
    expect(unfinished(folder('b'), 'S/Vol 2')).toBe(false);
    expect(unfinished(server('webdav:one'))).toBe(false);
  });

  it('noted by the name of the folder counts too', () => {
    const notes = [{ account: 'filesystem:Manga', path: 's/vol 1' }];
    localStorage.setItem('page_folder_uploads_unfinished', JSON.stringify(notes));
    expect(unfinished(folder('a'))).toBe(true);
  });

  it('is over once its pages are all there, under whichever id', () => {
    noteUpload(folder('a'), PATH, true);
    noteUpload(folder('b'), PATH, true);
    noteUpload(folder('b'), PATH, false);
    expect(unfinished(folder('b'))).toBe(false);
    noteUpload(folder('b'), PATH, true);
    expect(unfinished(folder('b'))).toBe(true);
  });

  it('stays one when another folder got all of the pages', () => {
    noteUpload(folder('a'), PATH, true);
    noteUpload(folder('b'), PATH, false);
    expect(unfinished(folder('a'))).toBe(true);
    // Which of the two this is nobody can say.
    expect(unfinished(folder('c'))).toBe(true);
  });

  it('leaves nothing behind when it went on in the same folder', () => {
    noteUpload(folder('a'), PATH, true);
    noteUpload(folder('a'), 's/VOL 1', false);
    expect(localStorage.getItem('page_folder_uploads_unfinished')).toBe('[]');
  });
});

it('elsewhere an account is always the same one: another one has its own uploads', () => {
  noteUpload(server('webdav:one'), PATH, true);
  expect(unfinished(server('webdav:two'))).toBe(false);
  expect(unfinished(server())).toBe(true);
  noteUpload(server('webdav:two'), PATH, false);
  expect(unfinished(server('webdav:one'))).toBe(true);
});
