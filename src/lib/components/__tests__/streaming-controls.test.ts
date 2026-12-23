/**
 * What a volume's own controls say and do when the cloud holds it as a page
 * folder, as an archive, or as both. The archive rows are the other half of the
 * contract: no word about streaming on them.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { get, writable } from 'svelte/store';
import { tick } from 'svelte';

const h = vi.hoisted(() => ({
  routeParams: null as never as import('svelte/store').Writable<Record<string, string>>,
  library: null as never as import('svelte/store').Writable<{
    files: Map<string, { path: string }[]>;
    pageFolders: Map<string, unknown[]>;
  }>,
  cachedPages: null as never as import('svelte/store').Writable<
    Map<string, { pages: number; bytes: number }>
  >,
  processes: null as never as import('svelte/store').Writable<{ processes: unknown[] }>,
  uploading: null as never as import('svelte/store').Writable<Set<string>>,
  provider: {
    type: 'google-drive',
    name: 'Google Drive',
    getStatus: () => ({ serverCompilesMetadata: false, accountScope: null })
  } as {
    type: string;
    name: string;
    getStatus: () => { serverCompilesMetadata: boolean; accountScope: null };
  },
  openVolume: vi.fn(),
  queueVolume: vi.fn(),
  toReader: vi.fn(),
  showSnackbar: vi.fn(),
  promptConfirmation: vi.fn(),
  promptConfirmationWith: vi.fn(),
  deleteManagedVolume: vi.fn(async () => {}),
  deleteFile: vi.fn(async () => {}),
  queuePageFolderBackup: vi.fn(),
  queueVolumeForBackup: vi.fn(() => 'added')
}));

vi.mock('#lib/settings/index.js', () => ({
  deleteVolume: vi.fn(),
  progress: writable({}),
  volumes: writable({}),
  settings: writable({}),
  markVolumeAsComplete: vi.fn(),
  markVolumeAsUnread: vi.fn()
}));
vi.mock('#lib/settings/reading-speed.js', () => ({
  personalizedReadingSpeed: writable({ isPersonalized: false, charsPerMinute: 0 })
}));
vi.mock('#lib/catalog/index.js', () => ({
  volumes: writable({}),
  volumesWithPlaceholders: writable({}),
  catalog: writable([])
}));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: vi.fn(async () => undefined) },
    volume_ocr: { get: vi.fn(async () => undefined) }
  }
}));
vi.mock('#lib/import/index.js', () => ({
  removeVolumeFiles: vi.fn(),
  deleteVolumeCompletely: vi.fn()
}));
vi.mock('#lib/util/index.js', () => ({
  promptConfirmation: h.promptConfirmation,
  showSnackbar: h.showSnackbar
}));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: h.showSnackbar }));
vi.mock('#lib/util/modals.js', () => ({
  promptExtraction: vi.fn(),
  promptVolumeEditor: vi.fn(),
  promptConfirmationWith: h.promptConfirmationWith
}));
vi.mock('#lib/util/zip.js', () => ({ zipManga: vi.fn() }));
vi.mock('#lib/util/hash-router.js', async (importOriginal) => {
  h.routeParams = writable({ manga: 'One Piece' });
  const actual = await importOriginal<typeof import('#lib/util/hash-router.js')>();
  return {
    ...actual,
    nav: { ...actual.nav, toReader: h.toReader, toSeries: vi.fn(), toCatalog: vi.fn() },
    routeParams: h.routeParams
  };
});
vi.mock('#lib/catalog/open-volume.js', () => ({ openVolume: h.openVolume }));
vi.mock('#lib/reader/pages/index.js', () => ({
  cachedPages: (h.cachedPages = writable(new Map()))
}));
vi.mock('#lib/util/sync/cache-manager.js', () => {
  h.library = writable({ files: new Map(), pageFolders: new Map() });
  const getPageFolders = (series?: string) => {
    const { pageFolders } = get(h.library);
    return series === undefined
      ? [...pageFolders.values()].flat()
      : (pageFolders.get(series) ?? []);
  };
  return {
    cacheManager: {
      library: h.library,
      getPageFolders,
      getCache: () => ({ listing: { getPageFolders } })
    }
  };
});
const fileOf = (series: string, title: string) =>
  (get(h.library).files.get(series) ?? []).find((f) => f.path === `${series}/${title}.cbz`) ?? null;
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: {
    get cloudFiles() {
      return { subscribe: (fn: (v: unknown) => void) => h.library.subscribe((l) => fn(l.files)) };
    },
    isFetching: writable(false),
    getActiveProvider: () => h.provider,
    getDefaultProvider: () => h.provider,
    resolveCloudFolderTitle: (series: string) => series,
    getCloudFile: (series: string, title: string) => fileOf(series, title),
    getCloudVolumesBySeries: (series: string) => get(h.library).files.get(series) ?? [],
    cloudCopyOf: ({ series_title, volume_title }: Record<string, string>) => ({
      archive: fileOf(series_title, volume_title) ?? undefined,
      pageFolder: ((get(h.library).pageFolders.get(series_title) ?? []) as { path: string }[]).find(
        (f) => f.path === `${series_title}/${volume_title}`
      )
    }),
    deleteManagedVolume: h.deleteManagedVolume,
    deleteFile: h.deleteFile
  }
}));
vi.mock('#lib/util/sync/metadata-permissions.js', () => ({
  canDeleteSeriesOnServer: () => ({ allowed: true })
}));
vi.mock('#lib/util/sync/index.js', () => ({
  providerManager: {
    status: writable({
      hasAnyAuthenticated: true,
      currentProviderType: 'google-drive',
      providers: { 'google-drive': { isAuthenticated: true } },
      needsAttention: false
    })
  }
}));
vi.mock('#lib/util/backup-queue.js', () => ({
  backupQueue: {
    subscribe: writable([]).subscribe,
    queueVolumeForBackup: h.queueVolumeForBackup
  },
  isVolumeInBackupQueue: () => false
}));
vi.mock('#lib/util/download-queue.js', () => ({
  downloadQueue: { subscribe: writable([]).subscribe, queueVolume: h.queueVolume }
}));
vi.mock('#lib/util/progress-tracker.js', () => ({
  progressTrackerStore: (h.processes = writable({ processes: [] }))
}));
vi.mock('#lib/util/page-folder-upload.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/util/page-folder-upload.js')>()),
  queuePageFolderBackup: h.queuePageFolderBackup,
  pageFolderBackups: (h.uploading = writable(new Set()))
}));
vi.mock('#lib/catalog/cover-service.js', () => ({
  requestCover: vi.fn(),
  isCoverFetchTarget: vi.fn(() => false)
}));

import BackupButton from '../BackupButton.svelte';
import PlaceholderVolumeItem from '../PlaceholderVolumeItem.svelte';
import VolumeCard from '../VolumeCard.svelte';
import VolumeItem from '../VolumeItem.svelte';
import { miscSettings } from '#lib/settings/misc.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import {
  ProviderError,
  type PageFolder,
  type SyncProvider
} from '#lib/util/sync/provider-interface.js';
import { noteUpload } from '#lib/util/sync/unfinished-uploads.js';

const PATH = 'One Piece/Vol 1';
const folder: PageFolder = { provider: 'google-drive', folderId: 'd1', path: PATH };
const VARIANTS = ['list', 'grid'] as const;

function volume(overrides: Partial<VolumeMetadata> = {}): VolumeMetadata {
  return {
    volume_uuid: 'uuid-1',
    series_uuid: 'series-uuid',
    series_title: 'One Piece',
    volume_title: 'Vol 1',
    mokuro_version: '1.0',
    page_count: 204,
    character_count: 100,
    page_char_counts: [100],
    ...overrides
  } as VolumeMetadata;
}

const archive: Partial<VolumeMetadata> = {
  cloudProvider: 'google-drive',
  cloudFileId: 'f1',
  cloudPath: `${PATH}.cbz`,
  cloudSize: 193_000_000
};
const archiveOnly = (o = {}) => volume({ metadata_only: true, ...archive, ...o });
const streamed = (o = {}) => volume({ metadata_only: true, cloudPageFolder: folder, ...o });
const both = (o = {}) => streamed({ ...archive, ...o });

/** What the listing holds. Installed volumes are matched against this, not decorated. */
function list({ cbz = false, pages = false, mokuro = false }) {
  const files = [
    ...(cbz ? [{ path: `${PATH}.cbz`, provider: 'google-drive', fileId: 'f1' }] : []),
    ...(mokuro ? [{ path: `${PATH}.mokuro`, provider: 'google-drive', fileId: 'm1' }] : [])
  ];
  h.library.set({
    files: new Map(files.length ? [['One Piece', files]] : []),
    pageFolders: new Map(pages ? [['One Piece', [folder]]] : [])
  });
}

const kept = (c: HTMLElement) => c.querySelector('[data-testid="kept-pages"]');
const byText = (c: HTMLElement, selector: string, text: string) =>
  [...c.querySelectorAll(selector)].find((el) => el.textContent?.trim() === text) as
    HTMLElement | undefined;
/** The grid card's menu, opened: Flowbite's popper opens it on mousedown, a few ticks later. */
async function openMenu(container: HTMLElement) {
  await fireEvent.mouseDown(container.querySelector('#volume-menu-uuid-1')!);
  await waitFor(() => expect(container.textContent).toMatch(/Mark as (un)?read/), {
    timeout: 15_000
  });
}
// Opening that popper takes seconds in jsdom on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
// jsdom has no Popover API, which that popper calls.
const popoverMethods = ['showPopover', 'hidePopover', 'togglePopover'] as const;
const stubbed = popoverMethods.filter((name) => typeof HTMLElement.prototype[name] !== 'function');
beforeAll(() => {
  for (const name of stubbed) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: () => {} });
  }
});
afterAll(() => {
  for (const name of stubbed) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});
async function press(row: HTMLElement, init: KeyboardEventInit) {
  await fireEvent.mouseEnter(row);
  await fireEvent.keyDown(window, init);
}

beforeEach(() => {
  localStorage.clear();
  miscSettings.update((s) => ({ ...s, streamOpenMode: 'open' }));
  list({});
  h.cachedPages.set(new Map());
  h.processes.set({ processes: [] });
  h.uploading.set(new Set());
  h.provider = {
    type: 'google-drive',
    name: 'Google Drive',
    getStatus: () => ({ serverCompilesMetadata: false, accountScope: null })
  };
  for (const mock of Object.values(h)) if (vi.isMockFunction(mock)) mock.mockClear();
});
afterEach(() => cleanup());

const downloadMark = (c: HTMLElement) => c.querySelector('[data-testid="download-badge"]');

describe.each(VARIANTS)('VolumeItem, %s: a volume that streams', (variant) => {
  const show = (v: VolumeMetadata) => render(VolumeItem, { props: { volume: v, variant } });
  const pick = (c: HTMLElement) =>
    fireEvent.click(
      variant === 'grid' ? c.querySelector('a')! : c.querySelector('.cursor-pointer')!
    );

  it('opens on a pick, and downloads nothing', async () => {
    const v = streamed();
    const { container } = show(v);
    await pick(container);
    expect(h.openVolume).toHaveBeenCalledWith(v);
    expect(h.queueVolume).not.toHaveBeenCalled();
  });

  it('says where it streams from instead of "Not on this device"', () => {
    const { container } = show(streamed());
    expect(container.textContent).toContain('Streams from Drive');
    expect(byText(container, 'span', 'Not on this device')).toBeUndefined();
  });

  it('with an archive too, it still opens, and shows the archive’s size', async () => {
    const { container } = show(both());
    expect(container.textContent).toContain('Streams from Drive');
    expect(container.querySelector('[data-testid="archive-size"]')?.textContent).toBe('184 MB');
    await pick(container);
    expect(h.openVolume).toHaveBeenCalledTimes(1);
  });

  it('with "Download first" the badge does not promise what a pick does not do', () => {
    miscSettings.update((s) => ({ ...s, streamOpenMode: 'download' }));
    const { container } = show(streamed());
    expect(container.textContent).not.toContain('Streams from');
    expect(container.textContent).toContain('Not on this device');
    expect(downloadMark(container)).not.toBeNull();
  });

  it('has no download mark on its cover, for a pick opens it', () => {
    expect(downloadMark(show(streamed()).container)).toBeNull();
  });

  it('counts the pages kept here in a line that is always there', async () => {
    const { container } = show(streamed());
    const line = kept(container)!;
    expect(line.textContent).toBe('');
    expect(line.className).toContain('h-4');
    h.cachedPages.set(new Map([[PATH, { pages: 37, bytes: 1 }]]));
    await tick();
    expect(kept(container)).toBe(line);
    expect(line.textContent).toBe('37 of 204 pages on this device');
  });

  it('offline, a stored marker is enough to open it and to count its pages', async () => {
    h.cachedPages.set(new Map([[PATH, { pages: 204, bytes: 1 }]]));
    const v = volume({
      metadata_only: true,
      stream: { account_scope: 'google-drive:x', provider: 'google-drive', path: PATH }
    });
    const { container } = show(v);
    expect(container.textContent).toContain('Streams from Drive');
    expect(kept(container)!.textContent).toBe('204 of 204 pages on this device');
    await pick(container);
    expect(h.openVolume).toHaveBeenCalledWith(v);
  });

  it('an archive-only volume shows no word of streaming and downloads on a pick', async () => {
    const v = archiveOnly();
    const { container } = show(v);
    if (variant === 'grid') await openMenu(container);
    expect(container.textContent).not.toMatch(/stream|page folder|offline/i);
    expect(container.innerHTML).not.toMatch(/offline reading/);
    expect(kept(container)).toBeNull();
    await pick(container);
    expect(h.queueVolume).toHaveBeenCalledWith(v);
    expect(h.openVolume).not.toHaveBeenCalled();
  });

  it('forgetting it says that its page folder stays', async () => {
    const { container } = show(streamed());
    await press(container.querySelector('div')!, { key: 'Delete' });
    expect(h.promptConfirmation.mock.calls[0][0]).toBe(
      'Forget Vol 1? Its stats, progress and cover will be deleted. Its page folder stays in Drive.'
    );
  });

  it('a page folder alone has no delete, and shift+Delete says where to delete it', async () => {
    const { container } = show(streamed({ metadata_only: undefined, isPlaceholder: true }));
    if (variant === 'grid') await openMenu(container);
    expect(container.querySelector('[title="Delete from cloud"]')).toBeNull();
    expect(container.textContent).not.toContain('Delete from cloud');

    await press(container.querySelector('div')!, { key: 'Delete', shiftKey: true });
    expect(h.showSnackbar).toHaveBeenLastCalledWith(
      'This volume is a page folder. Delete it in Drive itself.'
    );
    await fireEvent.keyDown(window, { key: 'Delete' });
    expect(h.showSnackbar).toHaveBeenLastCalledWith('Nothing on this device to remove');
    expect(h.promptConfirmation).not.toHaveBeenCalled();
    expect(h.deleteFile).not.toHaveBeenCalled();
  });

  it('deleting the archive beside a folder says that the folder stays', async () => {
    list({ cbz: true, pages: true });
    const { container } = show(both());
    await press(container.querySelector('div')!, { key: 'Delete', shiftKey: true });
    expect(h.promptConfirmation.mock.calls[0][0]).toBe(
      'Delete Vol 1 from Drive? Its page folder stays in Drive.'
    );
  });

  it('shows the cloud manager’s own words when it refuses', async () => {
    list({ cbz: true, pages: true });
    h.deleteManagedVolume.mockRejectedValueOnce(
      new ProviderError('Could not check the folder.', 'google-drive', 'LISTING_FAILED')
    );
    const { container } = show(both());
    await press(container.querySelector('div')!, { key: 'Delete', shiftKey: true });
    await h.promptConfirmation.mock.calls[0][1]();
    expect(h.showSnackbar).toHaveBeenLastCalledWith('Could not check the folder.');
  });

  it('on a Bunko, the archive beside a folder is not deleted, and no question is asked', async () => {
    list({ cbz: true, pages: true });
    h.provider = {
      type: 'webdav',
      name: 'WebDAV',
      getStatus: () => ({ serverCompilesMetadata: true, accountScope: null })
    };
    const { container } = show(both());
    await press(container.querySelector('div')!, { key: 'Delete', shiftKey: true });
    expect(h.promptConfirmation).not.toHaveBeenCalled();
    expect(h.showSnackbar.mock.calls[0][0]).toMatch(/^This server would delete the text/);
  });

  it('nor is one whose page folder this device has not finished', async () => {
    list({ cbz: true, pages: true });
    noteUpload(h.provider as unknown as SyncProvider, folder.path, true);
    const { container } = show(both());
    await press(container.querySelector('div')!, { key: 'Delete', shiftKey: true });
    localStorage.clear();
    expect(h.promptConfirmation).not.toHaveBeenCalled();
    expect(h.showSnackbar.mock.calls[0][0]).toMatch(/does not hold every page/);
  });
});

describe('VolumeItem: downloading a volume that streams', () => {
  it('list: the button says what the download is for', async () => {
    const v = streamed();
    const { container } = render(VolumeItem, { props: { volume: v, variant: 'list' } });
    const button = byText(container, 'button', 'Download')!;
    expect(button.title).toBe('Download for offline reading');
    await fireEvent.click(button);
    expect(h.queueVolume).toHaveBeenCalledWith(v);
    expect(h.openVolume).not.toHaveBeenCalled();
  });

  it('grid: the menu says "Download for offline"', async () => {
    const v = streamed();
    const { container } = render(VolumeItem, { props: { volume: v, variant: 'grid' } });
    await openMenu(container);
    await fireEvent.click(byText(container, 'span', 'Download for offline')!);
    expect(h.queueVolume).toHaveBeenCalledWith(v);
  });

  it('follows the progress of a folder install, which is named by the volume', async () => {
    const { container } = render(VolumeItem, { props: { volume: streamed(), variant: 'list' } });
    h.processes.set({ processes: [{ id: 'download-uuid-1', progress: 18 }] });
    await tick();
    expect(container.textContent).toContain('18%');
  });

  it('signed out, says why it cannot start', async () => {
    const v = volume({
      metadata_only: true,
      stream: { account_scope: 'google-drive:x', provider: 'google-drive', path: PATH }
    });
    const { container } = render(VolumeItem, { props: { volume: v, variant: 'list' } });
    await fireEvent.click(byText(container, 'button', 'Download')!);
    expect(h.queueVolume).not.toHaveBeenCalled();
    expect(h.showSnackbar).toHaveBeenCalledWith('Connect to Drive to download Vol 1');
  });

  it('grid: a click that asks for a new tab is left to the link', async () => {
    const { container } = render(VolumeItem, { props: { volume: streamed(), variant: 'grid' } });
    const link = container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('#/reader/One Piece/uuid-1');
    await fireEvent.click(link, { ctrlKey: true });
    expect(h.openVolume).not.toHaveBeenCalled();
  });
});

describe('VolumeItem: an installed volume and page folders', () => {
  async function menu(v = volume()) {
    const { container } = render(VolumeItem, { props: { volume: v, variant: 'grid' } });
    await openMenu(container);
    return container;
  }

  it('offers both backups, and asks once before the first page folder', async () => {
    const v = volume();
    let container = await menu(v);
    expect(byText(container, 'span', 'Backup to cloud')).toBeTruthy();
    await fireEvent.click(byText(container, 'span', 'Back up as page folder')!);
    expect(h.queuePageFolderBackup).not.toHaveBeenCalled();
    const asked = h.promptConfirmationWith.mock.calls[0][0];
    expect(asked.notes.join(' ')).toContain('about 200 files per volume');
    expect(asked.warnings.join(' ')).toContain('update all your devices first');
    asked.onConfirm();
    expect(h.queuePageFolderBackup).toHaveBeenCalledWith([v]);

    cleanup();
    container = await menu(v);
    await fireEvent.click(byText(container, 'span', 'Back up as page folder')!);
    expect(h.promptConfirmationWith).toHaveBeenCalledTimes(1);
    expect(h.queuePageFolderBackup).toHaveBeenCalledTimes(2);
  });

  it('offers it beside an archive too: that is how a library becomes streamable', async () => {
    list({ cbz: true });
    const container = await menu();
    expect(byText(container, 'span', 'Delete from cloud')).toBeTruthy();
    expect(byText(container, 'span', 'Back up as page folder')).toBeTruthy();
  });

  it('with only a folder, says so and still offers an archive', async () => {
    list({ pages: true, mokuro: true });
    const container = await menu();
    expect(byText(container, 'li', 'In Drive as pages')).toBeTruthy();
    expect(byText(container, 'span', 'Backup to cloud')).toBeTruthy();
    expect(byText(container, 'span', 'Back up as page folder')).toBeUndefined();
    expect(byText(container, 'span', 'Delete from cloud')).toBeUndefined();
  });

  it('a folder without the text of this volume is an upload to finish', async () => {
    list({ pages: true });
    const container = await menu();
    expect(byText(container, 'li', 'In Drive as pages')).toBeUndefined();
    expect(byText(container, 'span', 'Back up as page folder')).toBeTruthy();
  });

  it('while its pages go up, says so and offers no second run', async () => {
    h.uploading.set(new Set(['uuid-1']));
    const container = await menu();
    expect(byText(container, 'span', 'Uploading pages…')).toBeTruthy();
    expect(byText(container, 'span', 'Back up as page folder')).toBeUndefined();
  });

  it('removing it with its archive says that the folder stays', async () => {
    list({ cbz: true, pages: true, mokuro: true });
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'list' } });
    await press(container.querySelector('div')!, { key: 'Delete' });
    const [message, , , , cloudBox] = h.promptConfirmation.mock.calls[0];
    expect(message).toBe(
      'Remove Vol 1 from this device? Stats, progress and cover are kept. Its page folder stays in Drive.'
    );
    expect(cloudBox.label).toBe('Also delete from Drive?');
  });
});

describe.each(VARIANTS)('PlaceholderVolumeItem, %s', (variant) => {
  const show = (v: VolumeMetadata) =>
    render(PlaceholderVolumeItem, { props: { volume: v, variant } });
  const placeholder = { metadata_only: undefined, isPlaceholder: true };

  it('a page folder: opens on a pick, downloads on its button, no delete', async () => {
    const v = streamed(placeholder);
    const { container } = show(v);
    expect(container.textContent).toContain('page folder');
    expect(container.textContent).not.toContain('Unknown size');
    expect(container.textContent).toContain('Streams from Drive');
    expect(container.textContent).not.toContain('Delete');
    expect(downloadMark(container)).toBeNull();

    await fireEvent.click(container.querySelector('[title="Download for offline reading"]')!);
    expect(h.queueVolume).toHaveBeenCalledWith(v);
    expect(h.openVolume).not.toHaveBeenCalled();

    const link = container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('#/reader/One%20Piece/uuid-1');
    await fireEvent.click(link);
    expect(h.openVolume).toHaveBeenCalledTimes(1);
    expect(h.openVolume).toHaveBeenCalledWith(v);
  });

  it('an archive: as ever', async () => {
    const v = archiveOnly(placeholder);
    const { container } = show(v);
    expect(container.innerHTML).not.toMatch(/stream|page folder|offline/i);
    expect(container.querySelector('a')).toBeNull();
    expect(downloadMark(container)).not.toBeNull();
    expect(container.textContent).toContain('184 MB');
    await fireEvent.click(container.querySelector('button')!);
    expect(h.queueVolume).toHaveBeenCalledWith(v);
  });
});

describe('PlaceholderVolumeItem with an archive and a page folder', () => {
  const v = both({ metadata_only: undefined, isPlaceholder: true });

  it('shows the size, and deletes the archive only after saying that the folder stays', async () => {
    const { container } = render(PlaceholderVolumeItem, { props: { volume: v, variant: 'list' } });
    expect(container.textContent).toContain('In Cloud • 184 MB');
    await fireEvent.click(byText(container, 'button', 'Delete')!);
    expect(h.openVolume).not.toHaveBeenCalled();
    expect(h.promptConfirmation.mock.calls[0][0]).toBe(
      'Delete Vol 1 from Drive? Its page folder stays in Drive.'
    );
    h.deleteFile.mockRejectedValueOnce(new ProviderError('Refused.', 'webdav', 'PAGE_FOLDER'));
    await h.promptConfirmation.mock.calls[0][1]();
    expect(h.showSnackbar).toHaveBeenLastCalledWith('Refused.');
  });
});

describe('VolumeCard', () => {
  const show = (v: VolumeMetadata) =>
    render(VolumeCard, {
      props: {
        volumeId: 'uuid-1',
        seriesId: 'One Piece',
        volumeTitle: 'Vol 1',
        progressPercentString: '10%',
        remainingPages: 90,
        isHovered: false,
        onHover: () => {},
        showProgressBar: false,
        showDeadline: false,
        volume: v
      }
    });

  it('a volume that streams opens, and its link goes to the reader', async () => {
    const v = streamed();
    const { container } = show(v);
    const link = container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('#/reader/One Piece/uuid-1');
    expect(container.textContent).toContain('Streams from Drive');
    await fireEvent.click(link);
    expect(h.openVolume).toHaveBeenCalledWith(v);
  });

  it('an archive downloads, and its link goes to the series', async () => {
    const { container } = show(archiveOnly());
    const link = container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('#/series/One Piece');
    expect(container.innerHTML).not.toMatch(/stream/i);
    await fireEvent.click(link);
    expect(h.queueVolume).toHaveBeenCalledTimes(1);
    expect(h.openVolume).not.toHaveBeenCalled();
  });
});

describe('BackupButton', () => {
  const show = () => render(BackupButton, { props: { volume: volume() } }).container;

  it('with only a folder, says so and still offers the archive', async () => {
    list({ pages: true, mokuro: true });
    const container = show();
    expect(container.textContent).toContain('In Drive as pages');
    await fireEvent.click(byText(container, 'button', 'Backup to Google Drive')!);
    expect(h.queueVolumeForBackup).toHaveBeenCalled();
  });

  it('hears of a folder that a listing brings without any file', async () => {
    const container = show();
    expect(container.textContent).not.toContain('as pages');
    list({ pages: true, mokuro: true });
    await tick();
    expect(container.textContent).toContain('In Drive as pages');
  });

  it('deleting the archive beside a folder says that the folder stays', async () => {
    list({ cbz: true, pages: true, mokuro: true });
    const container = show();
    expect(container.textContent).not.toContain('as pages');
    await fireEvent.click(byText(container, 'button', 'Delete from Google Drive')!);
    expect(h.promptConfirmation.mock.calls[0][0]).toBe(
      'Delete Vol 1 from Google Drive? Its page folder stays in Drive.'
    );
    h.deleteManagedVolume.mockRejectedValueOnce(
      new ProviderError('Refused.', 'google-drive', 'PAGE_FOLDER')
    );
    await h.promptConfirmation.mock.calls[0][1]();
    expect(h.showSnackbar).toHaveBeenLastCalledWith('Refused.');
  });
});
