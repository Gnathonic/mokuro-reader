import { expect, test, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';
import { importVolume } from './helpers/import-volume';
import { writeSyntheticVolume, type SyntheticVolume } from './helpers/synthetic-volume';

/**
 * The `{cover}` field on cards made from the reader's quick-actions plus button
 * ("Add image to Anki", then the text box picker): what the app sends to
 * AnkiConnect, for a new card and for an update, through quick capture and
 * through the card modal (issue #205).
 */

interface SentNote {
  id?: number;
  fields: Record<string, string>;
  picture?: { filename: string; data: string; fields: string[] }[];
}

const FIELDS = ['Front', 'Cover', 'Mixed'];
const TEMPLATES = { Front: '{selection}', Cover: '{cover}', Mixed: '{sentence} {cover}' };

/** Answer AnkiConnect on its default loopback address; every card sent is recorded. */
async function stubAnki(page: Page) {
  const sent: { action: string; note: SentNote }[] = [];
  const lastCard = Date.now();
  await page.route('http://127.0.0.1:8765/**', async (route) => {
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'POST, OPTIONS'
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const { action, params } = JSON.parse(route.request().postData() ?? '{}');
    const results: Record<string, unknown> = {
      version: 6,
      deckNames: ['Default'],
      modelNames: ['Basic'],
      modelFieldNames: FIELDS,
      findNotes: [lastCard],
      notesInfo: [
        {
          noteId: lastCard,
          modelName: 'Basic',
          tags: [],
          fields: Object.fromEntries(
            FIELDS.map((name, order) => [name, { value: '<img src="old.jpg">', order }])
          )
        }
      ],
      addNote: lastCard + 1
    };
    if (action === 'addNote' || action === 'updateNoteFields') {
      sent.push({ action, note: params.note });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers,
      body: JSON.stringify({ result: results[action] ?? null, error: null })
    });
  });
  return { sent, lastCard };
}

/** Load the app with AnkiConnect on in the current profile, for `Basic` with TEMPLATES. */
async function useAnki(page: Page, cardMode: 'create' | 'update', quickCapture: boolean) {
  await page.evaluate(
    ({ cardMode, quickCapture, templates }) => {
      const profiles = JSON.parse(localStorage.getItem('profiles') ?? '{}');
      const current = localStorage.getItem('currentProfile') ?? 'Desktop';
      const Basic = {
        modelName: 'Basic',
        deckName: 'Default',
        fieldMappings: Object.entries(templates).map(([fieldName, template]) => ({
          fieldName,
          template
        })),
        quickCapture
      };
      profiles[current] = {
        ...profiles[current],
        quickActions: true,
        ankiConnectSettings: {
          ...profiles[current]?.ankiConnectSettings,
          enabled: true,
          selectedModel: 'Basic',
          cardMode,
          cropImage: true,
          triggerMethod: 'both',
          createModelConfigs: { Basic },
          updateModelConfigs: { Basic }
        }
      };
      localStorage.setItem('profiles', JSON.stringify(profiles));
    },
    { cardMode, quickCapture, templates: TEMPLATES }
  );
  await gotoApp(page);
}

/** The volume's stored thumbnail as base64. */
async function storedCover(page: Page, uuid: string) {
  return page.evaluate(
    (id) =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open('mokuro_v3');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('volumes').objectStore('volumes').get(id);
          get.onerror = () => reject(get.error);
          get.onsuccess = async () => {
            open.result.close();
            const bytes = new Uint8Array(await get.result.thumbnail.arrayBuffer());
            resolve(btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')));
          };
        };
      }),
    uuid
  );
}

async function removeStoredCover(page: Page, uuid: string) {
  await page.evaluate(
    (id) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('mokuro_v3');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('volumes', 'readwrite');
          const store = tx.objectStore('volumes');
          const get = store.get(id);
          get.onsuccess = () => {
            const row = get.result;
            delete row.thumbnail;
            store.put(row);
          };
          tx.onerror = () => reject(tx.error);
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
    uuid
  );
}

/** Open the volume and wait until its first page has its image and text; returns the text box. */
async function openReader(page: Page, volume: SyntheticVolume) {
  await page.evaluate(
    ([series, vol]) => (window.location.hash = `#/reader/${series}/${vol}`),
    [volume.seriesUuid, volume.volumeUuid]
  );
  const textBox = page.locator('.textBox').first();
  await expect(textBox).toContainText(volume.text, { timeout: 30_000 });
  await expect(page.locator('.pageImage').first()).toHaveCSS('background-image', /^url\("blob:/, {
    timeout: 30_000
  });
  return textBox;
}

/** Take a card through the plus button and the picker. */
async function addFromPlusButton(page: Page, volume: SyntheticVolume, modalButton?: string) {
  await openReader(page, volume);
  await page.getByRole('button', { name: 'Quick actions menu' }).click();
  await page.getByRole('button', { name: 'Add image to Anki' }).click();
  const picker = page.locator('dialog', { hasText: 'Select Text Box' });
  await picker.locator('.textbox-zone').first().click();
  await picker.getByRole('button', { name: 'Continue' }).click();
  if (modalButton) {
    const save = page.locator('dialog').getByRole('button', { name: modalButton, exact: true });
    await expect
      .poll(
        () => page.evaluate(() => document.querySelector('cropper-selection')?.clientWidth ?? 0),
        { timeout: 20_000, message: 'the card modal placed its crop' }
      )
      .toBeGreaterThan(0);
    await save.click();
  }
}

test.describe('Anki {cover} from the quick-actions plus button', () => {
  let volume: SyntheticVolume;
  let anki: Awaited<ReturnType<typeof stubAnki>>;

  test.beforeEach(async ({ page }) => {
    test.setTimeout(180_000);
    volume = writeSyntheticVolume('AnkiCover', 2);
    anki = await stubAnki(page);
    await gotoApp(page);
    await importVolume(page, volume);
  });

  for (const quickCapture of [true, false]) {
    const via = quickCapture ? 'quick capture' : 'the modal';

    test(`a new card through ${via} gets the cover`, async ({ page }) => {
      await useAnki(page, 'create', quickCapture);
      await addFromPlusButton(page, volume, quickCapture ? undefined : 'Create Card');
      await expect.poll(() => anki.sent.length, { timeout: 20_000 }).toBe(1);

      const { action, note } = anki.sent[0];
      expect(action).toBe('addNote');
      expect(note.fields).toEqual({ Front: volume.text, Mixed: volume.text });
      expect(note.picture).toEqual([
        {
          filename: 'mokuro_AnkiCover_AnkiCover_01_cover.jpg',
          data: await storedCover(page, volume.volumeUuid),
          fields: ['Cover', 'Mixed']
        }
      ]);
    });

    test(`an update through ${via} replaces the cover`, async ({ page }) => {
      await useAnki(page, 'update', quickCapture);
      await addFromPlusButton(page, volume, quickCapture ? undefined : 'Update Card');
      await expect.poll(() => anki.sent.length, { timeout: 20_000 }).toBe(1);

      const { action, note } = anki.sent[0];
      expect(action).toBe('updateNoteFields');
      expect(note.id).toBe(anki.lastCard);
      // Emptied, so the new cover replaces the old one instead of joining it.
      expect(note.fields).toEqual({ Front: volume.text, Cover: '', Mixed: volume.text });
      expect(note.picture).toEqual([
        {
          filename: 'mokuro_AnkiCover_AnkiCover_01_cover.jpg',
          data: await storedCover(page, volume.volumeUuid),
          fields: ['Cover', 'Mixed']
        }
      ]);
    });

    test(`an update through ${via} without a stored cover keeps the card's`, async ({ page }) => {
      await useAnki(page, 'update', quickCapture);
      await removeStoredCover(page, volume.volumeUuid);
      await addFromPlusButton(page, volume, quickCapture ? undefined : 'Update Card');
      await expect.poll(() => anki.sent.length, { timeout: 20_000 }).toBe(1);

      const { note } = anki.sent[0];
      expect(note.fields).toEqual({ Front: volume.text, Mixed: volume.text });
      expect(note.picture).toBeUndefined();
    });
  }

  // The other two ways to a card, which load the cover the same way.
  for (const from of ['a double-tap', 'the context menu']) {
    test(`a new card from ${from} gets the cover too`, async ({ page }) => {
      await useAnki(page, 'create', true);
      const textBox = await openReader(page, volume);
      if (from === 'a double-tap') {
        await textBox.dispatchEvent('dblclick');
      } else {
        await textBox.click({ button: 'right' });
        await page.getByText('Add to Anki').click();
      }
      await expect.poll(() => anki.sent.length, { timeout: 20_000 }).toBe(1);
      expect(anki.sent[0].note.picture).toEqual([
        expect.objectContaining({ data: await storedCover(page, volume.volumeUuid) })
      ]);
    });
  }
});
