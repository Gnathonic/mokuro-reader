const DB_NAME = 'mokuro-filesystem-provider';
const DB_VERSION = 1;
const STORE_NAME = 'handles';
const ROOT_KEY = 'root';
/**
 * The id, and once more the folder it was made for: a tab that still runs a version without
 * ids stores another folder under `ROOT_KEY` alone.
 */
const ID_KEY = 'root-id';

/** The picked folder. A handle tells no more than its name, which two folders can share. */
export interface StoredRoot {
  handle: FileSystemDirectoryHandle;
  /** Made up when the folder is picked, and kept while the same one is picked again. */
  id: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const answerOf = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** One transaction, whole or not at all. */
async function inStore<T>(work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Aborted'));
    });
    const [result] = await Promise.all([
      work(tx.objectStore(STORE_NAME)).catch((error) => {
        try {
          tx.abort();
        } catch {
          // It has failed by itself already.
        }
        throw error;
      }),
      done
    ]);
    return result;
  } finally {
    db.close();
  }
}

export function saveRoot(root: StoredRoot): Promise<void> {
  return inStore(async (store) => {
    await answerOf(store.put(root.handle, ROOT_KEY));
    await answerOf(store.put(root, ID_KEY));
  });
}

export async function loadRoot(): Promise<StoredRoot | null> {
  const [handle, known] = await inStore(
    async (store): Promise<[FileSystemDirectoryHandle?, StoredRoot?]> => [
      await answerOf(store.get(ROOT_KEY)),
      await answerOf(store.get(ID_KEY))
    ]
  );
  if (!handle) return null;
  // It throws for a dead handle, which is no folder anybody knows.
  if (known && (await handle.isSameEntry(known.handle).catch(() => false))) {
    return { handle, id: known.id };
  }
  const root = { handle, id: crypto.randomUUID() };
  try {
    const isStored = await inStore(async (store) => {
      const now: StoredRoot | undefined = await answerOf(store.get(ID_KEY));
      if (now?.id !== known?.id) return false;
      await answerOf(store.put(root, ID_KEY));
      return true;
    });
    // Another tab was faster: the folder has one id in all of them.
    if (!isStored) return loadRoot();
  } catch (error) {
    // No space for the id is no reason to lose the folder: the next start makes another one.
    console.warn('The id of the Local Folder could not be stored:', error);
  }
  return root;
}

export function clearRoot(): Promise<void> {
  return inStore(async (store) => {
    await answerOf(store.delete(ROOT_KEY));
    await answerOf(store.delete(ID_KEY));
  });
}
