import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudFileMetadata } from '../../provider-interface';

/** The listing `renameFolder` reads its files from; `library()` sets it. */
const cached = vi.hoisted(() => ({ files: [] as { path: string }[] }));

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('./mega-cache', () => ({
  megaCache: {
    fetch: vi.fn(async () => {}),
    getBySeries: (series: string) => cached.files.filter((f) => f.path.startsWith(`${series}/`))
  }
}));
vi.mock('../../cache-manager', () => ({
  cacheManager: { clearAll: vi.fn(), registerCache: vi.fn() }
}));

import { MegaProvider } from './mega-provider';
import { CLIENT_SID, FakeMegaServer } from './mega-fake-server';

// Renames against REAL megajs over the fake MEGA backend. MEGA itself takes any
// name, one already in the folder included, so keeping a folder's names unique
// is the provider's own job. The assertions are about what the server holds.

let server: FakeMegaServer;
let provider: MegaProvider;

beforeEach(() => {
  localStorage.clear();
  server = new FakeMegaServer().install();
});

afterEach(async () => {
  await provider.logout();
  server.uninstall();
});

/** A signed-in provider over a library of `paths`; resolves to its listing by path. */
async function library(...paths: string[]): Promise<Record<string, CloudFileMetadata>> {
  const other = await server.otherDevice();
  for (const path of paths) await other.put(`mokuro-reader/${path}`);
  localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
  provider = new MegaProvider();
  await provider.whenReady();
  const files = await provider.listCloudVolumes(true);
  cached.files = files;
  return Object.fromEntries(files.map((f) => [f.path, f]));
}

/** `path: handle` of every file on the server; a name held twice shows twice. */
async function held(): Promise<string[]> {
  const files = (await server.tree()).nodes.filter((n) => !n.directory);
  return files.map((n) => `${n.path.replace('mokuro-reader/', '')}: ${n.handle}`).sort();
}

describe('renameFile', () => {
  it.each(['Ippo/Ippo 02.cbz', 'Hajime/Ippo 01.cbz'])(
    'refuses a name another file has, and changes nothing (%s)',
    async (taken) => {
      const files = await library('Ippo/Ippo 01.cbz', taken);
      const before = await held();

      await expect(provider.renameFile(files['Ippo/Ippo 01.cbz'], taken)).rejects.toMatchObject({
        code: 'TARGET_EXISTS'
      });
      expect(await held()).toEqual(before);
    }
  );

  it('takes the name of a file it just deleted, before MEGA confirms the delete', async () => {
    const files = await library('Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz', 'Ippo/Ippo 03.cbz');
    const confirm = await server.withholdSc(async () => {
      await provider.deleteFile(files['Ippo/Ippo 02.cbz']);
      await provider.renameFile(files['Ippo/Ippo 01.cbz'], 'Ippo/Ippo 02.cbz');
    });
    const after = [
      `Ippo/Ippo 02.cbz: ${files['Ippo/Ippo 01.cbz'].fileId}`,
      `Ippo/Ippo 03.cbz: ${files['Ippo/Ippo 03.cbz'].fileId}`
    ];
    expect(await held()).toEqual(after);

    // The confirmation that comes later takes nothing else out of the listing.
    confirm();
    await server.flush();
    const listed = await provider.listCloudVolumes(true);
    expect(listed.map((f) => `${f.path}: ${f.fileId}`).sort()).toEqual(after);
  });

  it('tried again after it went through, finds only the file itself there', async () => {
    const files = await library('Hajime/Ippo 03.cbz', 'Ippo/Ippo 01.cbz');
    const { fileId } = files['Ippo/Ippo 01.cbz'];
    await provider.renameFile(files['Ippo/Ippo 01.cbz'], 'Hajime/Ippo 02.cbz');
    // The answer got lost: the caller still holds the old entry.
    await provider.renameFile(files['Ippo/Ippo 01.cbz'], 'Hajime/Ippo 02.cbz');
    expect(await held()).toContain(`Hajime/Ippo 02.cbz: ${fileId}`);
    expect(await held()).toHaveLength(2);
  });

  it('gives a file another case', async () => {
    const { 'Ippo/Ippo 01.cbz': file } = await library('Ippo/Ippo 01.cbz');
    await provider.renameFile(file, 'Ippo/ippo 01.cbz');
    expect(await held()).toEqual([`Ippo/ippo 01.cbz: ${file.fileId}`]);
  });
});

describe('renameFolder', () => {
  it('refuses a name another folder has', async () => {
    await library('Ippo/Ippo 01.cbz', 'Hajime/Ippo 02.cbz');
    const before = await held();
    await expect(provider.renameFolder('Ippo', 'Hajime')).rejects.toMatchObject({
      code: 'TARGET_EXISTS'
    });
    expect(await held()).toEqual(before);
  });

  it('refuses a name another device gives a folder meanwhile', async () => {
    await library('Ippo/Ippo 01.cbz');
    // `Shelf` is made on the way; another device puts a series of that name in it.
    const mkdir = server.hold((req) => req.sid === CLIENT_SID && req.body.a === 'p');
    const renaming = provider.renameFolder('Ippo', 'Shelf/Hajime');
    const refused = expect(renaming).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    await mkdir.arrived;
    await (await server.otherDevice()).put('mokuro-reader/Shelf/Hajime/Ippo 02.cbz');
    await server.flush();
    const before = await held();
    mkdir.release();
    await refused;
    expect(await held()).toEqual(before);
  });

  it('gives a folder another case', async () => {
    const { 'Ippo/Ippo 01.cbz': file } = await library('Ippo/Ippo 01.cbz');
    await provider.renameFolder('Ippo', 'ippo');
    expect(await held()).toEqual([`ippo/Ippo 01.cbz: ${file.fileId}`]);
  });
});

describe('an entry without a file id', () => {
  it('names no file: a delete of it is refused and takes nothing', async () => {
    const { 'Ippo/Ippo 01.cbz': file } = await library('Ippo/Ippo 01.cbz');
    const entry = { ...file, fileId: undefined } as unknown as CloudFileMetadata;
    await expect(provider.deleteFile(entry)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await held()).toEqual([`Ippo/Ippo 01.cbz: ${file.fileId}`]);
  });
});
