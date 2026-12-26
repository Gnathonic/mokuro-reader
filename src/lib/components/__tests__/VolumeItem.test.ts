import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';

// VolumeItem sits on top of the whole app (Dexie, the sync stack, the download queue,
// the reading-speed model). None of that decides whether the "not on this device" badge
// is drawn, so it is all stubbed here — the component under test is the template.
const { routeParams, catalogVolumes } = vi.hoisted(() => {
  function createStore<T>(initial: T) {
    const subs = new Set<(v: T) => void>();
    let current = initial;
    return {
      subscribe(fn: (v: T) => void) {
        subs.add(fn);
        fn(current);
        return () => subs.delete(fn);
      },
      set(v: T) {
        current = v;
        subs.forEach((fn) => fn(current));
      }
    };
  }
  return {
    routeParams: createStore<Record<string, string | undefined>>({ manga: 'One Piece' }),
    catalogVolumes: createStore<Record<string, unknown>>({})
  };
});

/** What was read, by uuid. */
const read = vi.hoisted(() => ({
  pages: {} as Record<string, number>,
  records: {} as Record<string, unknown>
}));

function emptyStore<T>(value: T) {
  return {
    subscribe(fn: (v: T) => void) {
      fn(value);
      return () => {};
    }
  };
}

vi.mock('#lib/settings/index.js', () => ({
  deleteVolume: vi.fn(),
  progress: emptyStore(read.pages),
  volumes: emptyStore(read.records),
  settings: emptyStore({}),
  markVolumeAsComplete: vi.fn(),
  markVolumeAsUnread: vi.fn()
}));
vi.mock('#lib/settings/reading-speed.js', () => ({
  personalizedReadingSpeed: emptyStore({ isPersonalized: false, charsPerMinute: 0 })
}));
vi.mock('#lib/catalog/index.js', () => ({ volumes: catalogVolumes }));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: vi.fn(async () => undefined) },
    volume_ocr: { get: vi.fn(async () => undefined) }
  }
}));
vi.mock('dexie', () => ({
  liveQuery: () => ({ subscribe: () => ({ unsubscribe: () => {} }) })
}));
vi.mock('#lib/import/index.js', () => ({
  removeVolumeFiles: vi.fn(),
  deleteVolumeCompletely: vi.fn()
}));
vi.mock('#lib/util/index.js', () => ({ promptConfirmation: vi.fn(), showSnackbar: vi.fn() }));
vi.mock('#lib/util/modals.js', () => ({ promptExtraction: vi.fn(), promptVolumeEditor: vi.fn() }));
vi.mock('#lib/util/zip.js', () => ({ zipManga: vi.fn() }));
vi.mock('#lib/util/hash-router.js', () => ({
  nav: { toReader: vi.fn(), toSeries: vi.fn(), toCatalog: vi.fn(), toVolumeText: vi.fn() },
  routeParams
}));
// Nothing listed and nobody signed in unless a test says otherwise; read at
// subscribe time, so a test sets these before it renders.
const cloudState = vi.hoisted(() => ({
  files: new Map<string, unknown[]>(),
  authenticated: false,
  // What the manager's `getCloudFile` answers. Unset, the exact path in
  // `files`; a test sets it to stand in for the folded resolution.
  lookup: null as null | ((series: string, title: string) => unknown)
}));
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: {
    // Nothing connected: a VolumeItem list row asks `activeAccountScope()` before it
    // claims a cover, and with no provider the claim is skipped entirely.
    getActiveProvider: () => null,
    cloudFiles: {
      subscribe(fn: (v: Map<string, unknown[]>) => void) {
        fn(cloudState.files);
        return () => {};
      }
    },
    getCloudFile: (series: string, title: string) =>
      cloudState.lookup
        ? cloudState.lookup(series, title)
        : (((cloudState.files.get(series) ?? []) as { path: string }[]).find(
            (f) => f.path === `${series}/${title}.cbz`
          ) ?? null),
    isFetching: emptyStore(false),
    getDefaultProvider: () => null,
    deleteManagedVolume: vi.fn(),
    deleteFile: vi.fn()
  }
}));
vi.mock('#lib/util/sync/index.js', () => ({
  providerManager: {
    status: {
      subscribe(fn: (v: unknown) => void) {
        fn({
          hasAnyAuthenticated: cloudState.authenticated,
          currentProviderType: null,
          providers: {}
        });
        return () => {};
      }
    }
  }
}));
vi.mock('#lib/util/backup-queue.js', () => ({ backupQueue: { queueVolumeForBackup: vi.fn() } }));
vi.mock('#lib/util/download-queue.js', () => ({
  downloadQueue: {
    subscribe: (fn: (v: unknown[]) => void) => (fn([]), () => {}),
    queueVolume: vi.fn()
  }
}));
vi.mock('#lib/util/progress-tracker.js', () => ({
  progressTrackerStore: {
    subscribe: (fn: (v: { processes: unknown[] }) => void) => (fn({ processes: [] }), () => {})
  }
}));
vi.mock('../BackupButton.svelte', () => ({ default: () => ({}) }));
// VolumeItem renders `PlaceholderThumbnail`, which only REQUESTS a cover now
// (`$lib/catalog/cover-service`) — delivery/fetch mechanics are that
// module's own contract, covered end to end in `cover-service.test.ts`. The
// real module pulls in db/materialize/unified-cloud-manager, a graph this
// file's "stub everything below the template" philosophy deliberately does
// not load, so it is mocked the same way as the other cover-drawing
// surfaces (CatalogItem.test.ts, SeriesSpineShowcase.test.ts).
const { requestCoverMock, isCoverFetchTargetMock } = vi.hoisted(() => ({
  requestCoverMock: vi.fn(),
  isCoverFetchTargetMock: vi.fn(
    (vol: { thumbnail?: unknown; isPlaceholder?: boolean; cloudThumbnailFileId?: string }) => {
      if (vol.thumbnail) return false;
      if (vol.isPlaceholder) return true;
      return !!vol.cloudThumbnailFileId;
    }
  )
}));
vi.mock('#lib/catalog/cover-service.js', () => ({
  requestCover: (...a: Parameters<typeof requestCoverMock>) => requestCoverMock(...a),
  isCoverFetchTarget: (...a: Parameters<typeof isCoverFetchTargetMock>) =>
    isCoverFetchTargetMock(...a)
}));

import VolumeItem from '../VolumeItem.svelte';
import { promptConfirmation, showSnackbar } from '#lib/util/index.js';
import { removeVolumeFiles } from '#lib/import/index.js';
import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
import type { VolumeMetadata } from '#lib/types/index.js';

function volume(overrides: Partial<VolumeMetadata> = {}): VolumeMetadata {
  return {
    volume_uuid: 'uuid-1',
    series_uuid: 'series-uuid',
    series_title: 'One Piece',
    volume_title: 'Vol 1',
    mokuro_version: '1.0',
    page_count: 10,
    character_count: 100,
    page_char_counts: [100],
    isPlaceholder: false,
    ...overrides
  } as VolumeMetadata;
}

function badges(container: HTMLElement) {
  return container.querySelectorAll('[data-testid="download-badge"]');
}

describe('VolumeItem "needs download" badge', () => {
  afterEach(() => cleanup());

  for (const variant of ['list', 'grid'] as const) {
    describe(`${variant} variant`, () => {
      it('draws no badge for an installed volume', () => {
        const { container } = render(VolumeItem, { props: { volume: volume(), variant } });
        expect(badges(container)).toHaveLength(0);
      });

      it('draws the badge for a metadata-only volume', () => {
        const { container } = render(VolumeItem, {
          props: { volume: volume({ metadata_only: true }), variant }
        });
        expect(badges(container)).toHaveLength(1);
      });

      it('draws the badge for a placeholder volume', () => {
        const { container } = render(VolumeItem, {
          props: { volume: volume({ isPlaceholder: true }), variant }
        });
        expect(badges(container)).toHaveLength(1);
      });

      it('leaves the badge out of the accessibility tree — the row already says so', () => {
        const { container } = render(VolumeItem, {
          props: { volume: volume({ metadata_only: true }), variant }
        });
        const badge = badges(container)[0] as HTMLElement;
        expect(badge.getAttribute('aria-hidden')).toBe('true');
        expect(badge.getAttribute('title')).toBeNull();
        expect(container.textContent).toContain('Not on this device');
      });

      it('never intercepts pointer events', () => {
        const { container } = render(VolumeItem, {
          props: { volume: volume({ metadata_only: true }), variant }
        });
        const badge = badges(container)[0] as HTMLElement;
        expect(badge.className).toContain('pointer-events-none');
        expect(badge.className).toContain('absolute');
      });
    });
  }
});

describe('VolumeItem hover + Delete', () => {
  afterEach(() => {
    cleanup();
    document.querySelectorAll('dialog').forEach((el) => el.remove());
    vi.mocked(promptConfirmation).mockClear();
    vi.mocked(showSnackbar).mockClear();
  });

  async function hover(variant: 'list' | 'grid' = 'list', props: Partial<VolumeMetadata> = {}) {
    const { container } = render(VolumeItem, { props: { volume: volume(props), variant } });
    const row = container.querySelector('div') as HTMLElement;
    await fireEvent.mouseEnter(row);
    return container;
  }

  it('raises this volume’s own removal dialog', async () => {
    await hover();
    await fireEvent.keyDown(window, { key: 'Delete' });

    expect(promptConfirmation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe(
      'Remove Vol 1 from this device? Stats, progress and cover are kept.'
    );
  });

  it('asks the forget question for a volume whose pages are already gone', async () => {
    await hover('grid', { metadata_only: true });
    await fireEvent.keyDown(window, { key: 'Delete' });

    expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe(
      'Forget Vol 1? Its stats, progress and cover will be deleted.'
    );
  });

  it('ignores key repeats', async () => {
    await hover();
    await fireEvent.keyDown(window, { key: 'Delete' });
    await fireEvent.keyDown(window, { key: 'Delete', repeat: true });

    expect(promptConfirmation).toHaveBeenCalledTimes(1);
  });

  it('does not fire while a modal is already open', async () => {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.appendChild(dialog);

    await hover();
    await fireEvent.keyDown(window, { key: 'Delete' });

    expect(promptConfirmation).not.toHaveBeenCalled();
  });

  it('does not fire while a text field has focus', async () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    await hover();
    await fireEvent.keyDown(window, { key: 'Delete' });

    expect(promptConfirmation).not.toHaveBeenCalled();
    input.remove();
  });

  it('does not fire when the row is not hovered', async () => {
    render(VolumeItem, { props: { volume: volume(), variant: 'list' } });
    await fireEvent.keyDown(window, { key: 'Delete' });
    expect(promptConfirmation).not.toHaveBeenCalled();
  });

  it('deletes the cloud copy BEFORE the local rows, and names the volume by uuid', async () => {
    // The cloud delete only takes the OCR layer files this device's layer rows
    // vouch for, and removing the volume locally drops those rows — the other
    // order orphans every layer file on the cloud.
    const v = volume();
    cloudState.authenticated = true;
    cloudState.files = new Map([
      [v.series_title, [{ path: `${v.series_title}/${v.volume_title}.cbz`, provider: 'webdav' }]]
    ]);
    const order: string[] = [];
    vi.mocked(unifiedCloudManager.deleteManagedVolume).mockImplementation(async () => {
      order.push('cloud');
      return 4;
    });
    vi.mocked(removeVolumeFiles).mockImplementation(async () => {
      order.push('local');
    });
    try {
      await hover();
      await fireEvent.keyDown(window, { key: 'Delete' });
      const confirm = vi.mocked(promptConfirmation).mock.calls[0][1] as (
        forget?: boolean,
        deleteCloud?: boolean
      ) => Promise<void>;
      // The callback goes on to count the series' remaining volumes, which this
      // file's stub db cannot answer; both deletes have run by then.
      await confirm(false, true).catch(() => undefined);

      expect(order).toEqual(['cloud', 'local']);
      expect(unifiedCloudManager.deleteManagedVolume).toHaveBeenCalledWith(
        v.series_title,
        v.volume_title,
        v.volume_uuid
      );
    } finally {
      cloudState.authenticated = false;
      cloudState.files = new Map();
      vi.mocked(unifiedCloudManager.deleteManagedVolume).mockReset();
      vi.mocked(removeVolumeFiles).mockReset();
    }
  });

  it('says so when the backup there is another volume’s, and still removes this one', async () => {
    const v = volume();
    cloudState.authenticated = true;
    cloudState.files = new Map([
      [v.series_title, [{ path: `${v.series_title}/${v.volume_title}.cbz`, provider: 'webdav' }]]
    ]);
    vi.mocked(unifiedCloudManager.deleteManagedVolume).mockResolvedValue(0);
    try {
      await hover();
      await fireEvent.keyDown(window, { key: 'Delete' });
      const confirm = vi.mocked(promptConfirmation).mock.calls[0][1] as (
        forget?: boolean,
        deleteCloud?: boolean
      ) => Promise<void>;
      // As above: the stub db cannot answer what comes after both deletes.
      await confirm(false, true).catch(() => undefined);

      expect(showSnackbar).toHaveBeenCalledWith('Vol 1 has no backup of its own on cloud');
      expect(showSnackbar).not.toHaveBeenCalledWith('Deleted from cloud');
      expect(removeVolumeFiles).toHaveBeenCalled();
    } finally {
      cloudState.authenticated = false;
      cloudState.files = new Map();
      vi.mocked(unifiedCloudManager.deleteManagedVolume).mockReset();
      vi.mocked(removeVolumeFiles).mockReset();
    }
  });

  it('keeps shift+Delete on the cloud copy, never the device copy', async () => {
    await hover();
    await fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });

    expect(promptConfirmation).not.toHaveBeenCalled();
    expect(showSnackbar).toHaveBeenCalledWith('Volume is not backed up to cloud');
  });

  it('keeps the cloud copy of a volume with missing pages', async () => {
    cloudState.authenticated = true;
    cloudState.lookup = () => ({ path: 'One Piece/Vol 1.cbz', provider: 'webdav' });
    try {
      await hover('list', { missing_pages: 3 });
      await fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });
      expect(promptConfirmation).not.toHaveBeenCalled();
      expect(showSnackbar).toHaveBeenCalledWith(
        'Vol 1 has missing pages here, so its cloud copy is kept'
      );
    } finally {
      cloudState.authenticated = false;
      cloudState.lookup = null;
    }
  });

  it('does not offer to take the cloud copy along when it removes a volume with missing pages', async () => {
    cloudState.authenticated = true;
    cloudState.lookup = () => ({ path: 'One Piece/Vol 1.cbz', provider: 'webdav' });
    try {
      const options = async (props: Partial<VolumeMetadata>) => {
        vi.mocked(promptConfirmation).mockClear();
        await hover('list', props);
        await fireEvent.keyDown(window, { key: 'Delete' });
        cleanup();
        return vi.mocked(promptConfirmation).mock.calls[0];
      };
      expect((await options({}))[4]).toMatchObject({ storageKey: 'deleteCloudPreference' });
      const [, confirm, , , cloudOption] = await options({ missing_pages: 3 });
      expect(cloudOption).toBeUndefined();
      // A remembered "yes" from another volume must not reach it either.
      await (confirm as (forget: boolean, cloud: boolean) => Promise<void>)(false, true).catch(
        () => undefined
      );
      expect(unifiedCloudManager.deleteManagedVolume).not.toHaveBeenCalled();
    } finally {
      cloudState.authenticated = false;
      cloudState.lookup = null;
      vi.mocked(removeVolumeFiles).mockReset();
    }
  });

  it('finds the cloud copy through the manager’s selector, not the exact path', async () => {
    // The cloud spells the folder `One Piece`; this device still says `one piece`,
    // so `cloudFiles` (keyed by the exact folder) has nothing under the local
    // title. The backup queue uploads into the cloud's folder; the row's "is it
    // backed up" must resolve the same way, or it offers a backup that
    // re-uploads the archive over itself and refuses to delete the copy.
    const archive = { path: 'One Piece/Vol 1.cbz', provider: 'webdav' };
    cloudState.authenticated = true;
    cloudState.lookup = (series, title) =>
      series === 'one piece' && title === 'Vol 1' ? archive : null;
    try {
      await hover('list', { series_title: 'one piece' });
      await fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });

      expect(showSnackbar).not.toHaveBeenCalledWith('Volume is not backed up to cloud');
      expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe('Delete Vol 1 from cloud?');
    } finally {
      cloudState.authenticated = false;
      cloudState.lookup = null;
    }
  });
});

describe('VolumeItem menu "Delete from cloud"', () => {
  // Flowbite's popper calls the Popover API as its menu's intro starts; jsdom
  // has none, and the missing method surfaced as an uncaught error that fails
  // the run although every assertion passed.
  const popoverMethods = ['showPopover', 'hidePopover', 'togglePopover'] as const;
  const stubbed: (typeof popoverMethods)[number][] = [];
  beforeAll(() => {
    for (const name of popoverMethods) {
      if (typeof HTMLElement.prototype[name] === 'function') continue;
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        writable: true,
        value: () => {}
      });
      stubbed.push(name);
    }
  });
  afterAll(() => {
    for (const name of stubbed.splice(0)) {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  });

  afterEach(() => {
    cleanup();
    vi.mocked(promptConfirmation).mockClear();
    vi.mocked(showSnackbar).mockClear();
    vi.mocked(unifiedCloudManager.deleteManagedVolume).mockReset();
    vi.mocked(unifiedCloudManager.deleteFile).mockReset();
    cloudState.authenticated = false;
    cloudState.files = new Map();
  });

  async function openMenu(props: Partial<VolumeMetadata> = {}, entry = 'Delete from cloud') {
    const v = volume(props);
    cloudState.authenticated = true;
    cloudState.files = new Map([
      [
        v.series_title,
        [{ path: `${v.series_title}/${v.volume_title}.cbz`, provider: 'webdav', fileId: 'f1' }]
      ]
    ]);
    const { container, findByText } = render(VolumeItem, { props: { volume: v, variant: 'grid' } });
    // Flowbite's popper opens a click-triggered menu on mousedown.
    await fireEvent.mouseDown(
      container.querySelector(`#volume-menu-${v.volume_uuid}`) as HTMLElement
    );
    // The menu opens through Flowbite's popper a few ticks later. Under a full
    // parallel suite that took longer than findBy's default 1 s (2 of 4 runs).
    return { v, item: await findByText(entry, {}, { timeout: 5000 }) };
  }

  it('asks first, and deletes nothing on the click', async () => {
    const { item } = await openMenu();
    await fireEvent.click(item);

    expect(promptConfirmation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe('Delete Vol 1 from cloud?');
    expect(unifiedCloudManager.deleteManagedVolume).not.toHaveBeenCalled();
    expect(unifiedCloudManager.deleteFile).not.toHaveBeenCalled();
  });

  it('is left out for a volume with missing pages', async () => {
    const { item } = await openMenu({ missing_pages: 3 }, 'Extract');
    expect(item.ownerDocument.body.textContent).not.toContain('Delete from cloud');
  });

  it('deletes the volume with its sidecars only once the user says yes', async () => {
    const { v, item } = await openMenu();
    await fireEvent.click(item);
    await (vi.mocked(promptConfirmation).mock.calls[0][1] as () => Promise<void>)();

    expect(unifiedCloudManager.deleteManagedVolume).toHaveBeenCalledWith(
      v.series_title,
      v.volume_title,
      v.volume_uuid
    );
    expect(unifiedCloudManager.deleteFile).not.toHaveBeenCalled();
    expect(showSnackbar).toHaveBeenCalledWith('Deleted from cloud');
  });

  it('says so when the backup there is another volume’s, and nothing was deleted', async () => {
    vi.mocked(unifiedCloudManager.deleteManagedVolume).mockResolvedValue(0);
    const { item } = await openMenu();
    await fireEvent.click(item);
    await (vi.mocked(promptConfirmation).mock.calls[0][1] as () => Promise<void>)();

    expect(showSnackbar).toHaveBeenCalledWith('Vol 1 has no backup of its own on cloud');
    expect(showSnackbar).not.toHaveBeenCalledWith('Deleted from cloud');
  });

  it('wraps menu items in a <ul> so bare <li> elements do not render list bullets outside the popover', async () => {
    const { item } = await openMenu();
    const listItem = item.closest('li');
    expect(listItem).not.toBeNull();
    expect(listItem?.parentElement?.tagName).toBe('UL');
  });
});

describe('VolumeItem archive size', () => {
  afterEach(() => cleanup());

  function sizeText(container: HTMLElement) {
    return Array.from(container.querySelectorAll('[data-testid="archive-size"]')).map((el) =>
      el.textContent?.trim()
    );
  }

  for (const variant of ['list', 'grid'] as const) {
    describe(`${variant} variant`, () => {
      it('shows how big the download is for a volume that is not on the device', () => {
        const { container } = render(VolumeItem, {
          props: {
            volume: volume({ metadata_only: true, archive_size: 193_000_000 }),
            variant
          }
        });
        expect(sizeText(container)).toEqual(['184 MB']);
      });

      it('prefers the size the connected provider is listing', () => {
        const { container } = render(VolumeItem, {
          props: {
            volume: volume({
              isPlaceholder: true,
              cloudSize: 1_610_612_736,
              archive_size: 193_000_000
            }),
            variant
          }
        });
        expect(sizeText(container)).toEqual(['1.5 GB']);
      });

      it('says nothing when nobody has measured the archive', () => {
        const { container } = render(VolumeItem, {
          props: { volume: volume({ metadata_only: true }), variant }
        });
        expect(sizeText(container)).toEqual([]);
      });

      it('never shows a size for an installed volume — there is nothing to download', () => {
        const { container } = render(VolumeItem, {
          props: { volume: volume({ archive_size: 193_000_000 }), variant }
        });
        expect(sizeText(container)).toEqual([]);
      });
    });
  }
});

describe('VolumeItem drawing a cloud-only placeholder', () => {
  afterEach(() => {
    cleanup();
    vi.mocked(promptConfirmation).mockClear();
    vi.mocked(showSnackbar).mockClear();
    requestCoverMock.mockClear();
  });

  function placeholder(overrides: Partial<VolumeMetadata> = {}) {
    return volume({
      isPlaceholder: true,
      cloudProvider: 'webdav',
      cloudFileId: 'file-1',
      ...overrides
    });
  }

  it('never raises the volume removal dialog — there is no row to remove', async () => {
    const { container } = render(VolumeItem, {
      props: { volume: placeholder(), variant: 'list' }
    });
    await fireEvent.mouseEnter(container.querySelector('div') as HTMLElement);
    await fireEvent.keyDown(window, { key: 'Delete' });

    expect(promptConfirmation).not.toHaveBeenCalled();
    // Silence would read as a broken shortcut; say which key does mean the cloud copy.
    expect(showSnackbar).toHaveBeenCalledWith(
      'Nothing on this device to remove — shift+Delete deletes the cloud copy'
    );
  });

  it('deletes the cloud copy even when the listing files it under another folder', async () => {
    // A `Series:` description renames the series for display, so the row's
    // series_title is not the cloud folder and the by-folder listing lookup
    // misses. The volume still carries the file id it was built from.
    vi.mocked(unifiedCloudManager.deleteFile).mockClear();
    const { container } = render(VolumeItem, {
      props: {
        volume: placeholder({
          series_title: 'Renamed By Description',
          cloudPath: 'Cloud Folder/Vol 1.cbz',
          cloudModifiedTime: '2026-08-17T00:00:00.000Z'
        }),
        variant: 'list'
      }
    });

    await fireEvent.click(container.querySelector('[title="Delete from cloud"]') as HTMLElement);

    expect(showSnackbar).not.toHaveBeenCalledWith('Volume is not backed up to cloud');
    expect(promptConfirmation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe('Delete Vol 1 from cloud?');

    await (vi.mocked(promptConfirmation).mock.calls[0][1] as () => Promise<void>)();
    expect(unifiedCloudManager.deleteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'webdav',
        fileId: 'file-1',
        path: 'Cloud Folder/Vol 1.cbz'
      })
    );
  });

  it('sends its delete button at the cloud copy, the only copy there is', async () => {
    const { container } = render(VolumeItem, {
      props: { volume: placeholder(), variant: 'list' }
    });
    const button = container.querySelector('[title="Delete from cloud"]') as HTMLElement;
    expect(button).toBeTruthy();

    await fireEvent.click(button);
    // The cloud dialog, never the "remove from this device"/"forget" one: there
    // is no row here to remove and no history to forget.
    expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe('Delete Vol 1 from cloud?');
  });

  it('still requests the cloud cover for its grid card', () => {
    render(VolumeItem, {
      props: {
        volume: placeholder({ cloudThumbnailFileId: 'thumb-1', cloudThumbnailPath: 'S/V.webp' }),
        variant: 'grid'
      }
    });

    expect(requestCoverMock).toHaveBeenCalledTimes(1);
    expect(requestCoverMock.mock.calls[0][0]).toMatchObject({
      volume_uuid: 'uuid-1',
      cloudThumbnailFileId: 'thumb-1'
    });
  });

  it('leaves the device-copy wording alone for a real row whose pages are gone', async () => {
    const { container } = render(VolumeItem, {
      props: { volume: volume({ metadata_only: true }), variant: 'list' }
    });
    await fireEvent.mouseEnter(container.querySelector('div') as HTMLElement);
    await fireEvent.keyDown(window, { key: 'Delete' });

    expect(vi.mocked(promptConfirmation).mock.calls[0][0]).toBe(
      'Forget Vol 1? Its stats, progress and cover will be deleted.'
    );
  });
});

describe('VolumeItem completion', () => {
  afterEach(() => cleanup());

  it('does not call a one-page volume nobody has opened read', () => {
    // The progress store has no entry: the row displays "page 1", but page 1 of 1 with no
    // record is a volume that has never been opened, not one that was finished.
    const { container } = render(VolumeItem, {
      props: { volume: volume({ page_count: 1 }), variant: 'list' }
    });

    expect(container.querySelector('[title="Mark as read"]')).not.toBeNull();
    expect(container.querySelector('[title="Mark as unread"]')).toBeNull();
  });

  const cloudPageFolder = { provider: 'webdav' as const, folderId: 'f', path: 'S/Vol 1' };
  const streamed = { metadata_only: true as const, cloudPageFolder };
  it.each([
    ['streamed', streamed],
    ['installed', {}]
  ])('%s: the last two pages are its end, an earlier one only by the flag', (_what, more) => {
    for (const [progress, completed, shown, finished] of [
      [7, false, '7 / 7', true],
      [6, false, '7 / 7', true],
      [5, true, '5 / 7', true],
      [5, false, '5 / 7', false]
    ] as const) {
      read.pages['uuid-1'] = progress;
      read.records['uuid-1'] = { progress, completed };
      const { container, unmount } = render(VolumeItem, {
        props: { volume: volume({ page_count: 7, ...more }), variant: 'list' }
      });
      expect(container.textContent).toContain(shown);
      expect(!!container.querySelector('[title="Mark as unread"]')).toBe(finished);
      unmount();
    }
    delete read.pages['uuid-1'];
    delete read.records['uuid-1'];
  });
});

describe('VolumeItem cover object-URL identity (mirrors CatalogListItem.svelte)', () => {
  const originalCreate = globalThis.URL.createObjectURL;
  const originalRevoke = globalThis.URL.revokeObjectURL;
  let created: string[] = [];
  let revoked: string[] = [];

  beforeEach(() => {
    created = [];
    revoked = [];
    globalThis.URL.createObjectURL = vi.fn(() => {
      const url = `blob:cover-${created.length + 1}`;
      created.push(url);
      return url;
    }) as unknown as typeof URL.createObjectURL;
    globalThis.URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
  });

  afterEach(() => {
    cleanup();
    catalogVolumes.set({});
    globalThis.URL.createObjectURL = originalCreate;
    globalThis.URL.revokeObjectURL = originalRevoke;
  });

  it('PIN: a catalog re-derive that hands back an equivalent-but-new File for the SAME cover never churns the object URL', async () => {
    // `liveVolume` is `$catalogVolumes?.[uuid] ?? volume` — a whole-table
    // liveQuery re-derive replaces the WHOLE map with fresh row objects
    // (and IndexedDB gives a fresh File instance per read) even for a row
    // whose own cover never changed. Object identity alone would tear down
    // and recreate the object URL (forcing a real browser re-decode/
    // re-paint) on every unrelated re-derive.
    const lastModified = 1_700_000_000_000;
    const coverA = new File(['same-bytes'], 'cover.jpg', { type: 'image/jpeg', lastModified });
    const v = volume({ thumbnail: coverA });
    const { container } = render(VolumeItem, { props: { volume: v, variant: 'list' } });
    await tick();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-1');

    const coverAAgain = new File(['same-bytes'], 'cover.jpg', {
      type: 'image/jpeg',
      lastModified
    });
    catalogVolumes.set({ [v.volume_uuid]: { ...v, thumbnail: coverAAgain } });
    await tick();

    expect(created).toEqual(['blob:cover-1']); // no second createObjectURL call
    expect(revoked).toEqual([]); // the live URL was never revoked
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-1');
  });

  it('still swaps the object URL for a GENUINELY new cover on the same uuid', async () => {
    const coverOld = new File(['old'], 'cover.jpg', {
      type: 'image/jpeg',
      lastModified: 1_700_000_000_000
    });
    const v = volume({ thumbnail: coverOld });
    const { container } = render(VolumeItem, { props: { volume: v, variant: 'list' } });
    await tick();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-1');

    const coverNew = new File(['new-bytes-different-size'], 'cover.jpg', {
      type: 'image/jpeg',
      lastModified: 1_700_000_005_000
    });
    catalogVolumes.set({ [v.volume_uuid]: { ...v, thumbnail: coverNew } });
    await tick();

    expect(created).toEqual(['blob:cover-1', 'blob:cover-2']);
    expect(revoked).toEqual(['blob:cover-1']);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-2');
  });
});

describe('VolumeItem server OCR status', () => {
  const NOW = Date.parse('2026-09-28T15:00:00Z');
  const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
  const hhmm = (iso: string) => {
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const job = (kind: 'ocr' | 'layer', id: string, eta: string | null) => ({
    kind,
    id,
    state: 'queued' as const,
    eta,
    progress: null
  });
  const jobs = [
    job('ocr', 'mokuro-fp16', at(3)),
    job('layer', 'hayai-nova', at(8)),
    job('layer', 'paddle-manga', at(14)),
    job('layer', 'gcv', null)
  ];

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    const { queueStatusStore } = await import('#lib/catalog/server-ocr-pending.js');
    queueStatusStore.set({});
  });

  // The card looks its volume up by (series, volume) — how the queue file names it.
  async function pending(value: unknown[]) {
    const { queueStatusStore, volumeQueueKey } = await import('#lib/catalog/server-ocr-pending.js');
    queueStatusStore.set(
      value.length
        ? { [volumeQueueKey('One Piece', 'Vol 1')]: { jobs: value as never, held: null } }
        : {}
    );
  }

  const status = (c: HTMLElement) => c.querySelector('[data-testid="server-ocr"]') as HTMLElement;

  it('grid: a titled overlay at the bottom of the cover, three lines at most', async () => {
    await pending(jobs);
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'grid' } });
    const el = status(container);
    expect(el.className).toContain('absolute');
    expect(el.className).toContain('bottom-1');
    const text = el.innerText ?? el.textContent!;
    expect(el.textContent).toContain('Server OCR');
    expect(el.textContent).toContain(`Mokuro Fp16`);
    expect(el.textContent).toContain(`in ~3 min · ${hhmm(at(3))}`);
    expect(el.textContent).toContain(`Hayai Nova`);
    expect(el.textContent).toContain('+2 more');
    expect(text).not.toContain('Gcv');
    // The full list, with exact clock times, is in the tooltip and the label.
    expect(el.getAttribute('aria-label')).toContain(`Gcv: queued, no estimate yet`);
    expect(el.getAttribute('title')).toBe(el.getAttribute('aria-label'));
  });

  it('grid: the overlay is inside the cover box, so the card never changes size for it', async () => {
    await pending(jobs);
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'grid' } });
    const el = status(container);
    expect(el.parentElement!.className).toContain('relative');
    expect(el.parentElement!.querySelector('img, [data-testid]')).not.toBeNull();
  });

  it('list: one wrapping line after the metadata, every job named', async () => {
    await pending(jobs);
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'list' } });
    const el = status(container);
    expect(el.textContent!.trim()).toBe(
      'Server OCR: Mokuro Fp16 in ~3 min · Hayai Nova in ~8 min · Paddle Manga in ~14 min · Gcv queued'
    );
    expect(el.className).not.toContain('whitespace-nowrap');
    expect(el.className).toContain('line-clamp-2');
    expect(el.getAttribute('aria-label')).toContain(`Mokuro Fp16: in ~3 min, at ${hhmm(at(3))}`);
  });

  for (const variant of ['list', 'grid'] as const) {
    it(`${variant}: a landed job leaves, and the whole thing goes when nothing is pending`, async () => {
      await pending(jobs);
      const { container } = render(VolumeItem, { props: { volume: volume(), variant } });
      expect(status(container).textContent).toContain('Mokuro Fp16');
      await pending(jobs.slice(1));
      await tick();
      expect(status(container).textContent).not.toContain('Mokuro Fp16');
      await pending([]);
      await tick();
      expect(status(container)).toBeNull();
    });

    it(`${variant}: relative times move with the clock`, async () => {
      await pending(jobs.slice(0, 1));
      const { container } = render(VolumeItem, { props: { volume: volume(), variant } });
      expect(status(container).textContent).toContain('in ~3 min');
      vi.advanceTimersByTime(60_000);
      await tick();
      expect(status(container).textContent).toContain('in ~2 min');
      vi.advanceTimersByTime(3 * 60_000);
      await tick();
      expect(status(container).textContent).toContain('soon');
    });
  }

  it('shows a running job’s progress, and a held one in plain words', async () => {
    await pending([
      { kind: 'ocr', id: 'mokuro-fp16', state: 'running', eta: at(3), progress: 0.42 },
      { kind: 'layer', id: 'hayai-nova', state: 'held', eta: null, progress: null }
    ]);
    const { queueStatusStore, volumeQueueKey } = await import('#lib/catalog/server-ocr-pending.js');
    const key = volumeQueueKey('One Piece', 'Vol 1');
    queueStatusStore.update((s) => ({ [key]: { ...s[key], held: { reason: 'no-processor' } } }));
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'list' } });
    expect(status(container).textContent!.trim()).toBe(
      `Server OCR: Mokuro Fp16 42% · ~${hhmm(at(3))} · Hayai Nova held: no processor connected`
    );
  });

  it('registers the volume it shows with the queue poller, and unregisters on unmount', async () => {
    const { isVolumeShown, volumeQueueKey } = await import('#lib/catalog/server-ocr-pending.js');
    const key = volumeQueueKey('One Piece', 'Vol 1');
    const { unmount } = render(VolumeItem, { props: { volume: volume(), variant: 'grid' } });
    expect(isVolumeShown(key)).toBe(true);
    unmount();
    expect(isVolumeShown(key)).toBe(false);
  });

  it('shows nothing for a volume with no server jobs', () => {
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'grid' } });
    expect(status(container)).toBeNull();
  });
});

describe('VolumeItem failed upload (grid)', () => {
  afterEach(async () => {
    cleanup();
    const { resetUploadFailuresForTest } = await import('#lib/util/upload-failures.js');
    localStorage.clear();
    resetUploadFailuresForTest();
    cloudState.authenticated = false;
  });

  it('marks the cover, without resizing the card, with the reason as its tooltip', async () => {
    const { recordUploadFailure } = await import('#lib/util/upload-failures.js');
    recordUploadFailure({
      volume_uuid: 'uuid-1',
      volume_title: 'Vol 1',
      series_title: 'One Piece',
      provider: 'webdav',
      reason: 'The server stored 4 of 5 bytes'
    });
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'grid' } });
    const mark = container.querySelector('[data-testid="upload-failed"]') as HTMLElement;
    expect(mark.textContent?.trim()).toBe('Upload failed');
    expect(mark.getAttribute('title')).toBe('Upload failed: The server stored 4 of 5 bytes');
    expect(mark.className).toContain('absolute');
  });

  it('shows no mark when nothing failed', () => {
    const { container } = render(VolumeItem, { props: { volume: volume(), variant: 'grid' } });
    expect(container.querySelector('[data-testid="upload-failed"]')).toBeNull();
  });
});

describe('VolumeItem list view open & image-only badge', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('opens the volume in the reader when clicking a list-view row', async () => {
    const { nav } = await import('#lib/util/hash-router.js');
    const { getByText } = render(VolumeItem, {
      props: { volume: volume(), variant: 'list' }
    });
    await fireEvent.click(getByText('Vol 1'));
    expect(nav.toReader).toHaveBeenCalledWith('One Piece', 'uuid-1');
  });

  it('does not show the Image Only badge once locally OCR’d', () => {
    const { queryByText } = render(VolumeItem, {
      props: {
        volume: volume({
          mokuro_version: '',
          character_count: 10,
          ocr_maker: { engine: 'ppocr-manga' }
        }),
        variant: 'list'
      }
    });
    expect(queryByText('Image Only')).toBeNull();
  });
});
