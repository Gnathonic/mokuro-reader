/**
 * The first sync of a brand-new device against a cloud that already has the
 * account's `Mobile` and `Desktop` profiles. The real settings store, the real
 * merge; only the provider and its cache are stand-ins. Each test loads the
 * modules afresh, as a page load does.
 */
import { get } from 'svelte/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const EPOCH = new Date(0).toISOString();
const STAMP = '2026-08-01T00:00:00.000Z';

type Stored = Record<string, Record<string, unknown>>;

/** One page load: this device's stores and sync service, over `localStorage`. */
async function loadDevice() {
  vi.resetModules();
  const settings = await import('#lib/settings/settings.js');
  const { cacheManager } = await import('./cache-manager');
  const { unifiedSyncService } = await import('./unified-sync-service');
  return {
    settings,
    local: () => get(settings.profilesWithTrash) as unknown as Stored,
    /** The profiles step of a sync against `cloud.file` (null: no profiles.json yet). */
    async sync(cloud: { file: Stored | null; uploads: number }) {
      const meta = { provider: 'webdav', fileId: 'p', path: 'profiles.json', size: 1 };
      vi.spyOn(cacheManager, 'getCache').mockReturnValue({
        get: (name: string) => (name === 'profiles.json' && cloud.file ? meta : null),
        getAll: (name: string) => (name === 'profiles.json' && cloud.file ? [meta] : []),
        add: vi.fn()
      } as never);
      const provider = {
        type: 'webdav',
        name: 'Test',
        downloadFile: async () => new Blob([JSON.stringify(cloud.file)]),
        uploadFile: async (_path: string, blob: Blob) => {
          cloud.file = JSON.parse(await blob.text());
          cloud.uploads += 1;
          return { fileId: 'p' };
        }
      };
      await (unifiedSyncService as any).syncProfiles(provider);
    }
  };
}

/** The account as another device left it: both built-in profiles set up, and one of its own. */
async function accountCloud() {
  const { settings } = await loadDevice();
  const { Mobile, Desktop } = get(settings.profilesWithTrash);
  const file = JSON.parse(
    JSON.stringify({
      Mobile: { ...Mobile, swipeThreshold: 77, fontSize: '24', lastUpdated: STAMP },
      Desktop: { ...Desktop, edgeButtonWidth: 99, lastUpdated: STAMP },
      Night: { ...Mobile, swipeThreshold: 66, lastUpdated: STAMP }
    })
  ) as Stored;
  localStorage.clear();
  return { file, uploads: 0 };
}

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe("a brand-new device's first profile sync", () => {
  it("takes the cloud's Mobile and Desktop over its own defaults, and writes nothing", async () => {
    const cloud = await accountCloud();
    const before = structuredClone(cloud.file);

    const device = await loadDevice();
    expect(device.local().Mobile.swipeThreshold).toBe(35);
    await device.sync(cloud);

    expect(device.local().Mobile).toMatchObject({ swipeThreshold: 77, fontSize: '24' });
    expect(device.local().Desktop).toMatchObject({ edgeButtonWidth: 99 });
    expect(device.local().Night).toMatchObject({ swipeThreshold: 66 });
    expect(cloud.file).toEqual(before);
    expect(cloud.uploads).toBe(0);
  });

  it('does so on a later visit too, when the defaults were already stored', async () => {
    const cloud = await accountCloud();
    await loadDevice();
    expect(localStorage.getItem('profiles')).not.toBeNull();
    const device = await loadDevice();
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(77);
    expect(cloud.uploads).toBe(0);
  });

  /** What an older build left here: both defaults, stamped on the first visit. */
  async function olderBuildStored(
    change: (stored: Stored) => void = () => {},
    stamp = '2026-12-20T10:00:00.581Z'
  ) {
    const { local } = await loadDevice();
    const stored = structuredClone(local());
    localStorage.clear();
    for (const profile of Object.values(stored)) profile.lastUpdated = stamp;
    change(stored);
    localStorage.setItem('profiles', JSON.stringify(stored));
  }

  it('does so where an older build stored the defaults stamped with the time of that visit', async () => {
    const cloud = await accountCloud();
    await olderBuildStored();
    const device = await loadDevice();
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(77);
    expect(device.local().Desktop.edgeButtonWidth).toBe(99);
    expect(cloud.uploads).toBe(0);
  });

  it('does so for defaults with settings since removed, or the old swipe distance', async () => {
    const cloud = await accountCloud();
    await olderBuildStored((stored) => {
      for (const profile of Object.values(stored)) {
        Object.assign(profile, {
          inactivityTimeoutMinutes: 5,
          textEditable: false,
          swipeThreshold: 50
        });
      }
    });
    const device = await loadDevice();
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(77);
    expect(device.local().Desktop.edgeButtonWidth).toBe(99);
    expect(cloud.uploads).toBe(0);
  });

  it('keeps what was changed on an older build, and only that', async () => {
    const cloud = await accountCloud();
    await olderBuildStored((stored) => {
      stored.Desktop.fontSize = '30';
      stored.Desktop.lastUpdated = '2026-12-21T10:00:00.000Z';
    });
    const device = await loadDevice();
    await device.sync(cloud);
    expect(cloud.file?.Desktop.fontSize).toBe('30');
    expect(cloud.file?.Mobile.swipeThreshold).toBe(77);
    expect(device.local().Mobile.swipeThreshold).toBe(77);
  });

  it('keeps a swipe distance of 50 that was set, and loses no stored value on the way', async () => {
    const cloud = await accountCloud();
    await olderBuildStored((stored) => {
      stored.Mobile.swipeThreshold = 50;
    });
    const device = await loadDevice();
    expect(device.local().Mobile.swipeThreshold).toBe(50);
    await device.sync(cloud);
    expect(cloud.file?.Mobile.swipeThreshold).toBe(50);
    expect(cloud.file?.Desktop.edgeButtonWidth).toBe(99);
  });

  it('takes a cloud profile whose device had a fast clock, too', async () => {
    const cloud = await accountCloud();
    const ahead = new Date(Date.now() + 24 * 3600_000).toISOString();
    cloud.file.Mobile.lastUpdated = ahead;
    const device = await loadDevice();
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(77);
    expect(cloud.file.Mobile.swipeThreshold).toBe(77);
    expect(Date.parse(cloud.file.Mobile.lastUpdated as string)).toBeLessThan(Date.parse(ahead));
  });

  it('gives an account without profiles its defaults, which any real edit replaces', async () => {
    const cloud = { file: null as Stored | null, uploads: 0 };
    const first = await loadDevice();
    await first.sync(cloud);
    expect(cloud.uploads).toBe(1);
    expect(cloud.file?.Mobile.lastUpdated).toBe(EPOCH);

    cloud.file!.Mobile = { ...cloud.file!.Mobile, swipeThreshold: 50, lastUpdated: STAMP };
    await first.sync(cloud);
    expect(first.local().Mobile.swipeThreshold).toBe(50);
  });
});

describe('what the user set on this device still counts', () => {
  it('a changed setting replaces an older profile in the cloud', async () => {
    const cloud = await accountCloud();
    localStorage.setItem('currentProfile', 'Mobile');
    const device = await loadDevice();
    device.settings.updateSetting('swipeThreshold', 40);
    await device.sync(cloud);
    expect(cloud.file?.Mobile.swipeThreshold).toBe(40);
    expect(cloud.file?.Desktop.edgeButtonWidth).toBe(99);
  });

  it('a profile reset on purpose replaces it too, also after a reload', async () => {
    const cloud = await accountCloud();
    localStorage.setItem('currentProfile', 'Mobile');
    (await loadDevice()).settings.resetSettings();
    const device = await loadDevice();
    await device.sync(cloud);
    expect(cloud.file?.Mobile.swipeThreshold).toBe(35);
    expect(cloud.file?.Desktop.edgeButtonWidth).toBe(99);
  });

  it('a stored profile without a stamp that is not a default keeps counting as an edit', async () => {
    const cloud = await accountCloud();
    const { local } = await loadDevice();
    const { lastUpdated: _none, ...mobile } = local().Mobile;
    localStorage.clear();
    localStorage.setItem('profiles', JSON.stringify({ Mobile: { ...mobile, swipeThreshold: 12 } }));
    const device = await loadDevice();
    await device.sync(cloud);
    expect(cloud.file?.Mobile.swipeThreshold).toBe(12);
  });
});

describe('an imported profiles file', () => {
  it('counts as an edit: the next sync keeps it, whatever stamps the file has', async () => {
    const cloud = await accountCloud();
    const exported = structuredClone((await loadDevice()).local()) as never;
    localStorage.clear();
    const device = await loadDevice();
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(77);

    const { planProfileImport } = await import('#lib/settings/profile-import.js');
    const plan = planProfileImport(exported, get(device.settings.profiles));
    device.settings.profilesWithTrash.update((prev) => ({ ...prev, ...plan.profiles }));
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(35);
    expect(cloud.file.Mobile.swipeThreshold).toBe(35);
    expect(cloud.file.Night.swipeThreshold).toBe(66);
  });
});

describe('two devices whose builds have different defaults', () => {
  it('settle on the copy in the cloud instead of overwriting each other on every sync', async () => {
    const cloud = { file: null as Stored | null, uploads: 0 };
    await (await loadDevice()).sync(cloud);
    // The other build's default, as untouched as this one's.
    cloud.file!.Mobile = { ...cloud.file!.Mobile, swipeThreshold: 30 };
    cloud.uploads = 0;
    localStorage.clear();
    const device = await loadDevice();
    await device.sync(cloud);
    await device.sync(cloud);
    expect(device.local().Mobile.swipeThreshold).toBe(30);
    expect(cloud.uploads).toBe(0);
  });
});
