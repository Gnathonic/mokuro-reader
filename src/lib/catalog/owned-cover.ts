import Dexie, { type DBCore, type DBCoreTransaction, type Middleware } from 'dexie';
import type { VolumeMetadata } from '#lib/types/index.js';

/** The row with a cover that owns its bytes. One that cannot be read is left for the engine to refuse. */
async function withOwnedCover(row: VolumeMetadata): Promise<VolumeMetadata> {
  const cover = row.thumbnail;
  if (!cover) return row;
  try {
    const { type, lastModified } = cover;
    const bytes = await cover.arrayBuffer();
    return {
      ...row,
      thumbnail: new File([bytes], cover.name || 'thumbnail', { type, lastModified })
    };
  } catch {
    return row;
  }
}

/**
 * One write's covers after another's, within a transaction: `Dexie.waitFor` hangs when the
 * later of two ends first. Not across transactions: a read that never ends holds up its own only.
 */
const reading = new WeakMap<DBCoreTransaction, Promise<unknown>>();
function withOwnedCovers(
  trans: DBCoreTransaction,
  rows: readonly VolumeMetadata[]
): Promise<VolumeMetadata[]> {
  const before = reading.get(trans) ?? Promise.resolve();
  const owned = before.then(() => Promise.all(rows.map(withOwnedCover)));
  reading.set(trans, owned);
  return owned;
}

/**
 * Every write of a `volumes` row stores a copy of its cover, for engines that need it.
 *
 * Any change to a row writes the whole row, `db.volumes.update` too, and so puts back the
 * cover Blob it has just read. WebKit then deletes the file that Blob reads from: until a
 * reload, often until the browser was quit, the cover could not be read and every further
 * write of the row failed, a rename, a removal, and the OCR edit in the same transaction.
 *
 * `Dexie.waitFor` keeps the caller's transaction alive while the cover is read.
 */
export const ownedCovers: Middleware<DBCore> = {
  stack: 'dbcore',
  name: 'owned-covers',
  create: (core) => ({
    table(name) {
      const table = core.table(name);
      if (name !== 'volumes') return table;
      return {
        ...table,
        mutate(req) {
          if (req.type !== 'put' && req.type !== 'add') return table.mutate(req);
          const rows: readonly VolumeMetadata[] = req.values;
          if (!rows.some((row) => row.thumbnail)) return table.mutate(req);
          return Dexie.waitFor(withOwnedCovers(req.trans, rows)).then((values) =>
            table.mutate({ ...req, values })
          );
        }
      };
    }
  })
};
