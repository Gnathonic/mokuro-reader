/**
 * AnkiConnect integration for creating and updating Anki cards.
 *
 * The CORS permission request pattern is based on code from Mangatan-WebUI
 * by KolbyML, licensed under Mozilla Public License 2.0.
 * https://github.com/KolbyML/Mangatan-WebUI
 */

import type {
  Settings,
  AnkiConnectSettings,
  AnkiConnectionData,
  ModelConfig,
  FieldMapping
} from '#lib/settings/settings.js';
import { settings, DEFAULT_MODEL_CONFIGS } from '#lib/settings/index.js';
import { showSnackbar } from '#lib/util/index.js';
import { displayableCoverBlob } from '#lib/util/raster-image.js';
import { canvasDataUrlNow } from '#lib/util/canvas-encode.js';
import { get } from 'svelte/store';
import { escapeFieldText, placeholderNonce, tagSafeTitle } from './field-html';
import { effectiveAnkiUrl, isAnkiUrlTrusted, unconfirmedAnkiUrlMessage } from './url-trust';

export * from './cropper';
export { escapeFieldText, fieldHtmlToPreviewText, tagSafeTitle } from './field-html';
export {
  DEFAULT_ANKI_CONNECT_URL,
  confirmAnkiUrl,
  confirmedAnkiUrls,
  isAnkiUrlTrusted,
  isLoopbackAnkiUrl
} from './url-trust';

/**
 * The AnkiConnect URL a call goes to: the one being tested, else the
 * profile's, else the default. `trusted` is false for a non-loopback URL not
 * yet confirmed on this device (`url-trust.ts`); nothing may be sent to it.
 */
function resolveAnkiUrl(testUrl?: string): { url: string; trusted: boolean } {
  const url = effectiveAnkiUrl(testUrl || get(settings).ankiConnectSettings.url);
  return { url, trusted: isAnkiUrlTrusted(url) };
}

// Template variables that can be used in field mappings
export const FIELD_TEMPLATES = [
  { template: '{existing}', description: "Card's existing value (update mode)" },
  { template: '{selection}', description: 'Selected/highlighted text' },
  { template: '{sentence}', description: 'Full sentence/textbox content' },
  { template: '{image}', description: 'Screenshot image' },
  { template: '{cover}', description: 'Volume cover image' },
  { template: '{series}', description: 'Series title' },
  { template: '{volume}', description: 'Volume title' },
  { template: '{page_num}', description: 'Current page number' },
  { template: '{page_filename}', description: 'Page image filename' }
] as const;

// Keep old DYNAMIC_TAGS for backwards compatibility with tags field
export const DYNAMIC_TAGS = [
  { tag: '{series}', description: 'Series title' },
  { tag: '{volume}', description: 'Volume title' }
] as const;

export type VolumeMetadata = {
  seriesTitle?: string;
  volumeTitle?: string;
  coverImage?: string; // Base64 data URL of the volume cover/thumbnail
};

/**
 * Sanitizes a string for use in a filename.
 * Replaces spaces with underscores and removes unsafe characters.
 */
function sanitizeForFilename(str: string): string {
  return str
    .replace(/\s+/g, '_') // spaces to underscores
    .replace(/[<>:"/\\|?*]/g, '') // remove unsafe chars
    .replace(/_{2,}/g, '_') // collapse multiple underscores
    .substring(0, 50); // limit length
}

/**
 * Generates a descriptive image filename from metadata.
 * Format: mokuro_{series}_{volume}_{page}.jpg
 */
export function generateImageFilename(
  metadata?: VolumeMetadata,
  pageFilename?: string,
  isCover?: boolean
): string {
  const parts = ['mokuro'];

  if (metadata?.seriesTitle) {
    parts.push(sanitizeForFilename(metadata.seriesTitle));
  }
  if (metadata?.volumeTitle) {
    parts.push(sanitizeForFilename(metadata.volumeTitle));
  }
  if (isCover) {
    parts.push('cover');
  } else if (pageFilename) {
    parts.push(sanitizeForFilename(pageFilename));
  }

  // If no metadata, use timestamp as fallback
  if (parts.length === 1) {
    parts.push(String(Date.now()));
  }

  return parts.join('_') + '.jpg';
}

/**
 * Resolves dynamic tag templates in a tags string
 * e.g., "{series} mining" -> "One_Piece mining"
 *
 * Also used for deck names. Titles go through `tagSafeTitle`: Anki renders
 * `{{Tags}}` and `{{Deck}}` unescaped, so a title must not carry markup there.
 *
 * Given `existingTags` (update mode), `{existing}` is replaced with them in the
 * SAME pass (none → removed); without it `{existing}` is left as written. One
 * pass, so a value is never re-scanned: a title or an old tag that spells
 * `{volume}` is inserted as written. Call this once per template — the card
 * functions do, so callers hand them the raw template.
 */
export function resolveDynamicTags(
  tags: string,
  metadata: VolumeMetadata,
  existingTags?: string[]
): string {
  if (!tags) return '';

  // Function replacers: a title's `$&` / `$'` must never splice the template.
  const values: Record<string, string> = {
    series: metadata.seriesTitle ? tagSafeTitle(metadata.seriesTitle) : '',
    volume: metadata.volumeTitle ? tagSafeTitle(metadata.volumeTitle) : ''
  };
  const pattern = existingTags ? /\{(series|volume|existing)\}/g : /\{(series|volume)\}/g;
  const resolved = tags.replace(pattern, (_match, name: string) =>
    name === 'existing' ? (existingTags ?? []).join(' ') : values[name]
  );

  // Clean up any double spaces and trim
  return resolved.replace(/\s+/g, ' ').trim();
}

/**
 * Options for resolving templates with additional context
 */
export type ResolveTemplateOptions = {
  pageNumber?: number;
  pageFilename?: string;
  previousValues?: Record<string, string>;
  fieldName?: string;
};

/** Every text variable a field template can name (`{image}`/`{cover}` are pictures). */
const TEMPLATE_VARIABLE = /\{(selection|sentence|series|volume|page_num|page_filename|existing)\}/g;

/**
 * Resolves all template variables in a field template string.
 * Returns the resolved string, or null if the template is empty or only contains {image}.
 *
 * The template itself is the user's own field HTML and stays raw, as does the
 * note's `{existing}` content. Every other value is reader-sourced — OCR text,
 * titles, filenames — and is HTML-escaped (`escapeFieldText`) before newlines
 * become `<br>`, so it lands in the note as text and never as markup.
 *
 * All variables are substituted in ONE pass with a function replacer: a value
 * is never re-scanned for other `{variables}`, and replacement patterns such
 * as `$&` or `$'` inside it are inserted literally.
 */
export function resolveTemplate(
  template: string,
  metadata: VolumeMetadata,
  selectedText?: string,
  sentence?: string,
  options?: ResolveTemplateOptions
): string | null {
  if (!template || template === '{image}' || template === '{cover}') {
    return null; // {image} and {cover} are handled specially as picture parameters, not as text
  }

  const values: Record<string, string> = {
    selection: selectedText ? escapeFieldText(selectedText) : '',
    sentence: sentence ? escapeFieldText(sentence) : '',
    series: metadata.seriesTitle ? escapeFieldText(metadata.seriesTitle) : '',
    volume: metadata.volumeTitle ? escapeFieldText(metadata.volumeTitle) : '',
    // Page number is already 1-indexed from callers
    page_num: options?.pageNumber !== undefined ? escapeFieldText(String(options.pageNumber)) : '',
    page_filename: options?.pageFilename ? escapeFieldText(options.pageFilename) : ''
  };

  // {existing} is the existing value of the current field (update mode). It is
  // held back behind a placeholder until after whitespace normalization and
  // the newline conversion, so newlines inside its own HTML (a <style> block)
  // are not turned into <br>. The token carries a random per-call nonce: OCR
  // text that spells a token can never collide with one.
  const existingValue =
    options?.previousValues && options?.fieldName
      ? options.previousValues[options.fieldName] || ''
      : undefined;
  const existingPlaceholders: string[] = [];
  const nonce = placeholderNonce();

  let resolved = template.replace(TEMPLATE_VARIABLE, (_match, name: string) => {
    if (name !== 'existing') return values[name];
    if (existingValue === undefined) return '';
    const token = `__MOKURO_EXISTING_${nonce}_${existingPlaceholders.length}__`;
    existingPlaceholders.push(existingValue);
    return token;
  });

  // Clean up whitespace (but preserve HTML structure)
  // Only collapse multiple spaces, don't trim inside HTML tags
  resolved = resolved
    .replace(/[ \t]+/g, ' ') // Collapse multiple spaces/tabs to single space (not newlines)
    .trim();

  // Convert newlines to <br> for Anki
  resolved = resolved.replace(/\n/g, '<br>');

  // Restore raw existing HTML after normalization.
  if (existingPlaceholders.length > 0) {
    const token = new RegExp(`__MOKURO_EXISTING_${nonce}_(\\d+)__`, 'g');
    resolved = resolved.replace(token, (_match, idx: string) => {
      return existingPlaceholders[Number(idx)] ?? '';
    });
  }

  return resolved || null;
}

/**
 * Fetches connection data from AnkiConnect including decks, models, and fields.
 * Also detects if running on AnkiConnect Android by testing createDeck support.
 */
export async function fetchConnectionData(testUrl?: string): Promise<AnkiConnectionData | null> {
  const { url, trusted } = resolveAnkiUrl(testUrl);
  if (!trusted) {
    showSnackbar(unconfirmedAnkiUrlMessage(url));
    return null;
  }

  try {
    // Test connection first
    const versionResult = await testConnection(url);
    if (!versionResult.success) {
      showSnackbar(versionResult.message);
      return null;
    }

    // Fetch deck names
    const decks = await ankiConnectRaw(url, 'deckNames', {});
    if (!decks) {
      showSnackbar('Failed to fetch deck names');
      return null;
    }

    // Fetch model names
    const models = await ankiConnectRaw(url, 'modelNames', {});
    if (!models) {
      showSnackbar('Failed to fetch model names');
      return null;
    }

    // Fetch field names for each model
    const modelFields: Record<string, string[]> = {};
    for (const model of models) {
      const fields = await ankiConnectRaw(url, 'modelFieldNames', { modelName: model });
      if (fields) {
        modelFields[model] = fields;
      }
    }

    // Detect Android by trying to create a temporary deck
    let isAndroid = false;
    const tempDeckName = `__mokuro_test_${Date.now()}`;
    const createResult = await ankiConnectRaw(url, 'createDeck', { deck: tempDeckName });

    if (createResult === null) {
      // createDeck failed - likely Android
      isAndroid = true;
    } else {
      // createDeck succeeded - delete the temp deck (desktop only)
      await ankiConnectRaw(url, 'deleteDecks', { decks: [tempDeckName], cardsToo: true });
    }

    return {
      connected: true,
      version: versionResult.version,
      decks,
      models,
      modelFields,
      lastConnected: new Date().toISOString(),
      isAndroid
    };
  } catch (e: any) {
    showSnackbar(`Connection failed: ${e?.message ?? String(e)}`);
    return null;
  }
}

/**
 * Raw AnkiConnect call without showing errors (for internal use).
 */
async function ankiConnectRaw(
  url: string,
  action: string,
  params: Record<string, any>
): Promise<any> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ action, params, version: 6 })
    });
    const json = await res.json();
    if (json.error) {
      return null;
    }
    return json.result;
  } catch {
    return null;
  }
}

/**
 * Check if we're in Android compatibility mode.
 */
export function isAndroidMode(): boolean {
  const ankiSettings = get(settings).ankiConnectSettings;
  if (ankiSettings.androidModeOverride === 'android') return true;
  if (ankiSettings.androidModeOverride === 'desktop') return false;
  return ankiSettings.connectionData?.isAndroid ?? false;
}

/**
 * Get the model configurations store for the given mode.
 */
function getModelConfigsForMode(
  ankiSettings: AnkiConnectSettings,
  mode: 'create' | 'update'
): Record<string, ModelConfig> {
  if (mode === 'create') {
    // For create mode, also check legacy modelConfigs (migration path)
    if (ankiSettings.modelConfigs && Object.keys(ankiSettings.modelConfigs).length > 0) {
      return { ...ankiSettings.modelConfigs, ...ankiSettings.createModelConfigs };
    }
    return ankiSettings.createModelConfigs || {};
  } else {
    // Update mode uses only updateModelConfigs - no legacy fallback
    return ankiSettings.updateModelConfigs || {};
  }
}

/**
 * Check if a model has been explicitly configured for the given mode.
 */
export function hasModelConfig(modelName: string, mode: 'create' | 'update'): boolean {
  const ankiSettings = get(settings).ankiConnectSettings;
  const configs = getModelConfigsForMode(ankiSettings, mode);
  return !!configs[modelName];
}

/**
 * Get the current model configuration, or generate a default one.
 * Always uses actual fields from connectionData to ensure all fields are included.
 *
 * @param modelName - The Anki note type name
 * @param mode - 'create' or 'update' - determines which config store to use
 */
export function getModelConfig(
  modelName: string,
  mode: 'create' | 'update' = 'create'
): ModelConfig | null {
  const ankiSettings = get(settings).ankiConnectSettings;

  // Always use actual fields from connectionData to ensure we include all fields
  const actualFields = ankiSettings.connectionData?.modelFields[modelName];
  const modeConfigs = getModelConfigsForMode(ankiSettings, mode);

  if (!actualFields || actualFields.length === 0) {
    // Fall back to saved config if no connection data
    if (modeConfigs[modelName]) {
      return modeConfigs[modelName];
    }
    return null;
  }

  // Get saved config and default config for template suggestions
  const savedConfig = modeConfigs[modelName];
  const defaultConfig = DEFAULT_MODEL_CONFIGS[modelName];

  // Build field mappings from actual Anki fields
  const fieldMappings: FieldMapping[] = [];
  for (const field of actualFields) {
    // Check if we have a saved template for this field
    const savedMapping = savedConfig?.fieldMappings.find((m) => m.fieldName === field);
    if (savedMapping) {
      fieldMappings.push(savedMapping);
      continue;
    }

    // In create mode only, check if default config has a template for this field
    // (DEFAULT_MODEL_CONFIGS are for create mode, not update mode)
    if (mode === 'create') {
      const defaultMapping = defaultConfig?.fieldMappings.find((m) => m.fieldName === field);
      if (defaultMapping) {
        fieldMappings.push(defaultMapping);
        continue;
      }
    }

    // Generate smart default based on field name (mode-specific defaults)
    const lowerField = field.toLowerCase();
    if (mode === 'update') {
      // In update mode, default to {existing} for most fields
      if (
        lowerField.includes('picture') ||
        lowerField.includes('image') ||
        lowerField.includes('screenshot')
      ) {
        fieldMappings.push({ fieldName: field, template: '{existing}{image}' });
      } else if (lowerField.includes('sentence') || lowerField.includes('context')) {
        fieldMappings.push({ fieldName: field, template: '{sentence}' });
      } else {
        fieldMappings.push({ fieldName: field, template: '{existing}' });
      }
    } else {
      // Create mode defaults
      if (
        lowerField.includes('front') ||
        lowerField.includes('expression') ||
        lowerField.includes('word')
      ) {
        fieldMappings.push({ fieldName: field, template: '{selection}' });
      } else if (
        lowerField.includes('picture') ||
        lowerField.includes('image') ||
        lowerField.includes('screenshot')
      ) {
        fieldMappings.push({ fieldName: field, template: '{image}' });
      } else if (lowerField.includes('sentence') || lowerField.includes('context')) {
        fieldMappings.push({ fieldName: field, template: '{sentence}' });
      } else {
        fieldMappings.push({ fieldName: field, template: '' });
      }
    }
  }

  return {
    modelName,
    deckName: savedConfig?.deckName || defaultConfig?.deckName || 'Default',
    fieldMappings,
    tags: savedConfig?.tags,
    quickCapture: savedConfig?.quickCapture
  };
}

export type ConnectionTestResult = {
  success: boolean;
  error?:
    | 'network'
    | 'cors'
    | 'invalid_response'
    | 'anki_error'
    | 'permission_denied'
    | 'unconfirmed_url';
  message: string;
  version?: number;
};

/**
 * Requests permission from AnkiConnect.
 * This triggers a popup in Anki asking the user to grant permission to this website.
 * Returns true if permission was granted, false otherwise.
 */
async function requestAnkiPermission(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ action: 'requestPermission', version: 6 })
    });
    const json = await res.json();
    return json.result?.permission === 'granted';
  } catch {
    return false;
  }
}

/**
 * Tests the AnkiConnect connection and returns detailed error information.
 * Uses the "version" action which is a simple ping that returns the API version.
 * If CORS blocks the request, attempts to request permission from Anki.
 */
export async function testConnection(testUrl?: string): Promise<ConnectionTestResult> {
  const { url, trusted } = resolveAnkiUrl(testUrl);
  if (!trusted) {
    return { success: false, error: 'unconfirmed_url', message: unconfirmedAnkiUrlMessage(url) };
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ action: 'version', version: 6 })
    });

    const json = await res.json();

    if (json.error) {
      return {
        success: false,
        error: 'anki_error',
        message: `Anki error: ${json.error}`
      };
    }

    return {
      success: true,
      message: `Connected to AnkiConnect v${json.result}`,
      version: json.result
    };
  } catch (e: any) {
    // Distinguish between different error types
    const errorMessage = e?.message ?? String(e);

    // CORS errors typically show as "Failed to fetch" or similar network errors
    if (e instanceof TypeError && errorMessage.includes('Failed to fetch')) {
      // Try requesting permission from Anki - this triggers a popup in Anki
      const granted = await requestAnkiPermission(url);

      if (granted) {
        // Permission granted, retry the connection
        return testConnection(testUrl);
      }

      // Permission not granted or request failed
      return {
        success: false,
        error: 'cors',
        message:
          'Connection blocked. If Anki showed a permission popup, click "Yes" and try again. Otherwise, add this site to webCorsOriginList in AnkiConnect settings.'
      };
    }

    if (errorMessage.includes('NetworkError') || errorMessage.includes('net::')) {
      return {
        success: false,
        error: 'network',
        message: 'Network error: Check that Anki is running and the URL is correct'
      };
    }

    return {
      success: false,
      error: 'invalid_response',
      message: `Connection failed: ${errorMessage}`
    };
  }
}

export async function ankiConnect(
  action: string,
  params: Record<string, any>,
  options?: { silent?: boolean; retried?: boolean }
) {
  const { url, trusted } = resolveAnkiUrl();
  if (!trusted) {
    if (!options?.silent) showSnackbar(unconfirmedAnkiUrlMessage(url));
    return undefined;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ action, params, version: 6 })
    });
    const json = await res.json();

    if (json.error) {
      throw new Error(json.error);
    }

    return json.result;
  } catch (e: any) {
    // Skip showing errors if silent mode
    if (options?.silent) {
      return undefined;
    }

    // Provide more helpful error messages
    const errorMessage = e?.message ?? String(e);

    if (e instanceof TypeError && errorMessage.includes('Failed to fetch')) {
      // Try requesting permission if we haven't already retried
      if (!options?.retried) {
        const granted = await requestAnkiPermission(url);
        if (granted) {
          // Retry the request
          return ankiConnect(action, params, { ...options, retried: true });
        }
      }

      showSnackbar(
        'Error: Cannot connect to AnkiConnect. If Anki showed a permission popup, click "Yes" and try again.'
      );
    } else {
      showSnackbar(`Error: ${errorMessage}`);
    }
  }
}

export async function getCardInfo(id: number) {
  const [noteInfo] = await ankiConnect('notesInfo', { notes: [id] });
  return noteInfo;
}

export async function getLastCardId(): Promise<number | undefined> {
  const notesToday = await ankiConnect('findNotes', { query: 'added:1' });
  if (!notesToday || !Array.isArray(notesToday) || notesToday.length === 0) {
    return undefined;
  }
  // Sort numerically (not lexicographically) and get the highest ID (most recent)
  const id = notesToday.sort((a: number, b: number) => a - b).at(-1);
  return id;
}

export async function getLastCardInfo() {
  const id = await getLastCardId();
  if (id === undefined) return undefined;
  return await getCardInfo(id);
}

export function getCardAgeInMin(id: number) {
  return Math.floor((Date.now() - id) / 60000);
}

export async function blobToBase64(blob: Blob) {
  return new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.readAsDataURL(blob);
  });
}

/**
 * A volume's stored thumbnail as a data URL for the `{cover}` field, or null
 * when it is not displayable (`displayableCoverBlob`): a thumbnail stored as
 * `image/svg+xml` before the raster-only rule is never sent to Anki, while an
 * untyped one from an older archive import goes under a raster label.
 */
export async function coverImageDataUrl(
  thumbnail: Blob | null | undefined
): Promise<string | null> {
  const cover = displayableCoverBlob(thumbnail);
  return cover ? await blobToBase64(cover) : null;
}

export async function imageToWebp(source: File, settings: Settings) {
  const image = await createImageBitmap(source);
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext('2d');

  if (context) {
    context.drawImage(image, 0, 0);
    await imageResize(
      canvas,
      context,
      settings.ankiConnectSettings.widthField,
      settings.ankiConnectSettings.heightField
    );
    // Encoded now, not in a main-thread idle task (canvas-encode.ts).
    const dataUrl = canvasDataUrlNow(
      canvas,
      'image/jpeg',
      settings.ankiConnectSettings.qualityField
    );
    image.close();

    return dataUrl;
  }
}

export async function imageResize(
  canvas: OffscreenCanvas,
  ctx: OffscreenCanvasRenderingContext2D,
  maxWidth: number,
  maxHeight: number
): Promise<OffscreenCanvas> {
  return new Promise((resolve, reject) => {
    const widthRatio = maxWidth <= 0 ? 1 : maxWidth / canvas.width;
    const heightRatio = maxHeight <= 0 ? 1 : maxHeight / canvas.height;
    const ratio = Math.min(1, Math.min(widthRatio, heightRatio));

    if (ratio < 1) {
      const newWidth = canvas.width * ratio;
      const newHeight = canvas.height * ratio;
      createImageBitmap(canvas, {
        resizeWidth: newWidth,
        resizeHeight: newHeight,
        resizeQuality: 'high'
      })
        .then((sprite) => {
          canvas.width = newWidth;
          canvas.height = newHeight;
          ctx.drawImage(sprite, 0, 0);
          resolve(canvas);
        })
        .catch((e) => reject(e));
    } else {
      resolve(canvas);
    }
  });
}

export type CreateCardOptions = {
  fieldMappings?: FieldMapping[];
  previousValues?: Record<string, string>;
  pageNumber?: number;
  pageFilename?: string;
  deckName?: string;
};

export async function createCard(
  imageData: string | null | undefined,
  selectedText?: string,
  sentence?: string,
  tags?: string,
  metadata?: VolumeMetadata,
  options?: CreateCardOptions
) {
  const ankiSettings = get(settings).ankiConnectSettings;
  const { enabled, selectedModel } = ankiSettings;

  if (!enabled) {
    return;
  }

  // Get model configuration for create mode
  const config = getModelConfig(selectedModel, 'create');
  if (!config) {
    showSnackbar(`Error: No configuration found for model "${selectedModel}"`);
    return;
  }

  showSnackbar('Creating new card...', 10000);

  // Resolve dynamic templates in deck name (e.g., "Mining::{series}" -> "Mining::One_Piece")
  // Use provided deckName from options (modal) or fall back to config
  const baseDeckName = options?.deckName || config.deckName;
  const resolvedDeckName = metadata ? resolveDynamicTags(baseDeckName, metadata) : baseDeckName;

  // Resolve dynamic tags with volume metadata — the ONE place a create's tag
  // template is resolved (callers pass it raw, so no value is re-scanned)
  const resolvedTags = tags ? resolveDynamicTags(tags, metadata || {}) : '';
  const tagList = resolvedTags ? resolvedTags.split(' ').filter((t) => t.length > 0) : [];

  if (!imageData) {
    showSnackbar('Error: No image data');
    return;
  }

  // Use provided field mappings (from modal) or fall back to saved config
  const fieldMappings = options?.fieldMappings || config.fieldMappings;

  // Find fields that use {image} or {cover} - these will receive pictures via AnkiConnect's picture parameter
  const imageFields: string[] = [];
  const coverFields: string[] = [];
  for (const mapping of fieldMappings) {
    if (mapping.template?.includes('{image}')) {
      imageFields.push(mapping.fieldName);
    }
    if (mapping.template?.includes('{cover}')) {
      coverFields.push(mapping.fieldName);
    }
  }

  // Generate image filename
  const imageFilename = generateImageFilename(metadata, options?.pageFilename);

  // Extract base64 data from data URL
  const base64Data = imageData.split(';base64,')[1];
  if (!base64Data) {
    showSnackbar('Error: Invalid image data format');
    return;
  }

  // Build fields object from field mappings
  // For fields with {image}/{cover}, we resolve without them (AnkiConnect will insert the pictures)
  const fields: Record<string, string> = {};

  for (const mapping of fieldMappings) {
    if (!mapping.template) continue;

    // Remove {image} and {cover} from template - AnkiConnect's picture parameter handles image insertion
    const templateWithoutImages = mapping.template
      .replace(/\{image\}/g, '')
      .replace(/\{cover\}/g, '');

    const resolved = resolveTemplate(
      templateWithoutImages,
      metadata || {},
      selectedText,
      sentence,
      {
        pageNumber: options?.pageNumber,
        pageFilename: options?.pageFilename,
        previousValues: options?.previousValues,
        fieldName: mapping.fieldName
      }
    );
    if (resolved) {
      fields[mapping.fieldName] = resolved;
    }
  }

  // Ensure we have at least one non-empty field (excluding image-only fields)
  const allPictureFields = [...new Set([...imageFields, ...coverFields])];
  const nonImageFields = Object.keys(fields).filter(
    (f) => !allPictureFields.includes(f) || fields[f]
  );
  if (nonImageFields.length === 0 && allPictureFields.length === 0) {
    showSnackbar('Error: No fields would be populated. Check your field mappings.');
    return;
  }

  const notePayload: Record<string, any> = {
    deckName: resolvedDeckName,
    modelName: selectedModel,
    fields,
    options: {
      allowDuplicate: true
    }
  };

  // Add pictures using AnkiConnect's built-in picture parameter (works on desktop and Android)
  const pictures: Array<{ filename: string; data: string; fields: string[] }> = [];

  if (imageFields.length > 0) {
    pictures.push({
      filename: imageFilename,
      data: base64Data,
      fields: imageFields
    });
  }

  if (coverFields.length > 0 && metadata?.coverImage) {
    const coverBase64 = metadata.coverImage.split(';base64,')[1];
    if (coverBase64) {
      pictures.push({
        filename: generateImageFilename(metadata, undefined, true),
        data: coverBase64,
        fields: coverFields
      });
    }
  }

  if (pictures.length > 0) {
    notePayload.picture = pictures;
  }

  // Only add tags if non-empty
  if (tagList.length > 0) {
    notePayload.tags = tagList;
  }

  // Validate deck exists
  const existingDecks = await ankiConnect('deckNames', {});
  if (!existingDecks) {
    // Connection failed - ankiConnect already showed error
    return;
  }
  const deckExists = existingDecks.includes(resolvedDeckName);

  if (!deckExists) {
    // Try to create deck (not supported by AnkiConnect Android)
    const createResult = await ankiConnect(
      'createDeck',
      { deck: resolvedDeckName },
      { silent: true }
    );

    if (createResult === undefined) {
      showSnackbar(
        `Error: Deck "${resolvedDeckName}" doesn't exist. Please create it in Anki first.`
      );
      return;
    }
  }

  // Validate model exists
  const existingModels = await ankiConnect('modelNames', {});
  if (!existingModels) {
    return;
  }
  const modelExists = existingModels.includes(selectedModel);

  if (!modelExists) {
    showSnackbar(
      `Error: Note type "${selectedModel}" doesn't exist. Available: ${existingModels.join(', ')}`
    );
    return;
  }

  // Validate fields exist on model
  const modelFields = await ankiConnect('modelFieldNames', { modelName: selectedModel });
  if (!modelFields) {
    return;
  }

  // Check all configured fields exist
  const usedFields = Object.keys(fields);
  const missingFields = usedFields.filter((f) => !modelFields.includes(f));

  if (missingFields.length > 0) {
    showSnackbar(
      `Error: Fields ${missingFields.map((f) => `"${f}"`).join(', ')} not found. Available: ${modelFields.join(', ')}`
    );
    return;
  }

  const result = await ankiConnect('addNote', { note: notePayload });

  if (result) {
    showSnackbar('Card created!');
  } else {
    // If we get here, validation passed but addNote still failed
    showSnackbar('Error: Failed to create card. The note may be a duplicate.');
  }
}

export type UpdateCardOptions = {
  fieldMappings?: FieldMapping[];
  previousValues?: Record<string, string>;
  previousTags?: string[];
  pageNumber?: number;
  pageFilename?: string;
  selectedText?: string;
};

/** How long an updated card waits for Anki to confirm its tags before the user is told. */
const TAGS_TIMEOUT_MS = 10_000;

export async function updateLastCard(
  imageData: string | null | undefined,
  sentence?: string,
  tags?: string,
  metadata?: VolumeMetadata,
  cardId?: number,
  modelName?: string,
  options?: UpdateCardOptions
) {
  const ankiSettings = get(settings).ankiConnectSettings;
  const { enabled, selectedModel } = ankiSettings;

  if (!enabled) {
    return;
  }

  // Before anything else is said: every later step would fail on the guard's
  // silence and its own error ("could not find recent card") would replace
  // the guard's notice in the one-message snackbar.
  const { url, trusted } = resolveAnkiUrl();
  if (!trusted) {
    showSnackbar(unconfirmedAnkiUrlMessage(url));
    return;
  }

  // Model name is required for update mode - must know the card's actual note type
  if (!modelName) {
    showSnackbar('Error: Model name required for update mode');
    return;
  }

  // Get model configuration for update mode
  const config = getModelConfig(modelName, 'update');
  if (!config) {
    showSnackbar(`Error: No configuration found for model "${modelName}"`);
    return;
  }

  showSnackbar('Updating card...', 10000);

  // Use provided card ID or fetch the last one
  let id = cardId;
  if (!id) {
    id = await getLastCardId();

    if (!id) {
      showSnackbar('Error: Could not find recent card (connection failed or no cards today)');
      return;
    }

    // Only check timeout when we're fetching the card (not when ID is provided)
    if (getCardAgeInMin(id) >= 5) {
      showSnackbar('Error: Card created over 5 minutes ago');
      return;
    }
  }

  // Use provided field mappings (from modal) or fall back to saved config
  const fieldMappings = options?.fieldMappings || config.fieldMappings;

  // Resolve {existing}, {series} and {volume} in one pass, so an old tag that
  // spells `{volume}` is kept as written
  const resolvedTags = resolveDynamicTags(tags || '', metadata || {}, options?.previousTags ?? []);

  if (!imageData) {
    showSnackbar('Error: No image data');
    return;
  }

  // Find fields that use {image} or {cover} - these will receive pictures via AnkiConnect's picture parameter
  const imageFields: string[] = [];
  const coverFields: string[] = [];
  for (const mapping of fieldMappings) {
    if (mapping.template?.includes('{image}')) {
      imageFields.push(mapping.fieldName);
    }
    if (mapping.template?.includes('{cover}')) {
      coverFields.push(mapping.fieldName);
    }
  }

  // Generate image filename (use card ID for uniqueness in updates)
  const imageFilename = generateImageFilename(metadata, options?.pageFilename);

  // Extract base64 data from data URL
  const base64Data = imageData.split(';base64,')[1];
  if (!base64Data) {
    showSnackbar('Error: Invalid image data format');
    return;
  }

  // Build fields object from field mappings
  // For fields with {image}/{cover}, we resolve without them (AnkiConnect will insert the pictures)
  const fields: Record<string, any> = {};
  const allPictureFields = [...new Set([...imageFields, ...coverFields])];

  for (const mapping of fieldMappings) {
    if (!mapping.template) continue;

    // Remove {image} and {cover} from template - AnkiConnect's picture parameter handles image insertion
    const templateWithoutImages = mapping.template
      .replace(/\{image\}/g, '')
      .replace(/\{cover\}/g, '');

    // Resolve text content
    const resolved = resolveTemplate(
      templateWithoutImages,
      metadata || {},
      options?.selectedText,
      sentence,
      {
        pageNumber: options?.pageNumber,
        pageFilename: options?.pageFilename,
        previousValues: options?.previousValues,
        fieldName: mapping.fieldName
      }
    );

    // For picture fields: if template resolves to empty (e.g., just "{image}" or "{cover}"),
    // we must explicitly clear the field first so the new image replaces rather than appends
    if (allPictureFields.includes(mapping.fieldName)) {
      fields[mapping.fieldName] = resolved || '';
    } else if (resolved) {
      fields[mapping.fieldName] = resolved;
    }
  }

  try {
    const noteUpdate: Record<string, any> = {
      id,
      fields
    };

    // Add pictures using AnkiConnect's built-in picture parameter (works on desktop and Android)
    const pictures: Array<{ filename: string; data: string; fields: string[] }> = [];

    if (imageFields.length > 0) {
      pictures.push({
        filename: imageFilename,
        data: base64Data,
        fields: imageFields
      });
    }

    if (coverFields.length > 0 && metadata?.coverImage) {
      const coverBase64 = metadata.coverImage.split(';base64,')[1];
      if (coverBase64) {
        pictures.push({
          filename: generateImageFilename(metadata, undefined, true),
          data: coverBase64,
          fields: coverFields
        });
      }
    }

    if (pictures.length > 0) {
      noteUpdate.picture = pictures;
    }

    const updateResult = await ankiConnect('updateNoteFields', { note: noteUpdate });

    // ankiConnect returns undefined on error (after showing snackbar)
    if (updateResult === undefined) {
      return;
    }

    // Tags the note already has need no request: with an Anki that cannot add
    // tags, the default `{existing}` would report a failure on every update.
    const previousTags = options?.previousTags ?? [];
    const hasNewTags = resolvedTags.split(' ').some((tag) => tag && !previousTags.includes(tag));

    // Ask the connected Anki rather than guess from the device: a phone may be
    // using a desktop Anki. Only `null` is success; AnkiConnect Android has no
    // addTags and answers with an error or its version text.
    if (hasNewTags) {
      const NO_ANSWER = Symbol('no answer');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tagsResult = await Promise.race([
        ankiConnect('addTags', { notes: [id], tags: resolvedTags }, { silent: true }),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(NO_ANSWER), TAGS_TIMEOUT_MS);
        })
      ]);
      clearTimeout(timer);
      if (tagsResult === NO_ANSWER) {
        // Anki may still add them once it answers again.
        showSnackbar('Card updated, but Anki did not confirm the tags');
        return;
      }
      if (tagsResult !== null) {
        showSnackbar('Card updated, but the tags could not be added');
        return;
      }
    }

    showSnackbar('Card updated!');
  } catch (e) {
    showSnackbar(String(e));
  }
}

/**
 * Main entry point for sending data to Anki.
 * Dispatches to either createCard or updateLastCard based on settings.
 *
 * @param imageData - Base64 image data
 * @param selectedText - The selected/highlighted text (for Front field)
 * @param sentence - The full sentence/context (for Sentence field)
 * @param tags - Tags to add to the card
 * @param metadata - Volume metadata for dynamic tag resolution
 */
export async function sendToAnki(
  imageData: string | null | undefined,
  selectedText?: string,
  sentence?: string,
  tags?: string,
  metadata?: VolumeMetadata
) {
  const { cardMode } = get(settings).ankiConnectSettings;

  if (cardMode === 'create') {
    return createCard(imageData, selectedText, sentence, tags, metadata);
  } else {
    return updateLastCard(imageData, sentence, tags, metadata);
  }
}

/**
 * Extracts field values from an Anki note info object.
 * Returns a map of field name -> raw field value (preserving HTML).
 * This is important for the {existing} template to work with images and formatting.
 */
export function extractFieldValues(noteInfo: any): Record<string, string> {
  if (!noteInfo?.fields) return {};

  const values: Record<string, string> = {};
  for (const [fieldName, fieldData] of Object.entries(noteInfo.fields)) {
    // fieldData is { value: string, order: number }
    const data = fieldData as { value: string; order: number };
    // Preserve raw HTML so {existing} can include images and formatting
    values[fieldName] = data.value || '';
  }
  return values;
}

/**
 * Crops an image URL to the specified bounds and converts to base64 jpg.
 * If no textBox is provided, uses the full image.
 */
export async function cropImageToBounds(
  imageUrl: string,
  textBox?: [number, number, number, number]
): Promise<string | null> {
  const currentSettings = get(settings);

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = async () => {
      let x = 0,
        y = 0,
        width = img.width,
        height = img.height;

      if (textBox && currentSettings.ankiConnectSettings.cropImage) {
        const [xmin, ymin, xmax, ymax] = textBox;
        x = xmin;
        y = ymin;
        width = xmax - xmin;
        height = ymax - ymin;
      }

      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(null);
        return;
      }

      ctx.drawImage(img, x, y, width, height, 0, 0, width, height);

      // Apply size limits
      await imageResize(
        canvas,
        ctx,
        currentSettings.ankiConnectSettings.widthField,
        currentSettings.ankiConnectSettings.heightField
      );

      // Encoded now, not in a main-thread idle task (canvas-encode.ts); a
      // failure answers null like a failed load, never a promise left hanging.
      try {
        resolve(
          canvasDataUrlNow(canvas, 'image/jpeg', currentSettings.ankiConnectSettings.qualityField)
        );
      } catch (error) {
        console.error('Anki crop: could not encode the image', error);
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = imageUrl;
  });
}

/**
 * Quick capture function - sends card directly without showing modal.
 * Auto-crops image to textBox bounds if cropImage setting is enabled.
 */
export async function sendQuickCapture(
  mode: 'create' | 'update',
  imageUrl: string,
  selectedText?: string,
  sentence?: string,
  metadata?: VolumeMetadata,
  textBox?: [number, number, number, number],
  previousValues?: Record<string, string>,
  previousCardId?: number,
  previousTags?: string[],
  modelName?: string,
  pageFilename?: string
): Promise<void> {
  const ankiSettings = get(settings).ankiConnectSettings;
  const { enabled, selectedModel } = ankiSettings;

  if (!enabled) return;

  // Crop image
  const imageData = await cropImageToBounds(imageUrl, textBox);
  if (!imageData) {
    showSnackbar('Error: Failed to process image');
    return;
  }

  if (mode === 'create') {
    // Get the model config for create mode
    const config = getModelConfig(selectedModel, 'create');

    // Tags template from config, passed raw: createCard resolves it
    const tagsTemplate = config?.tags || '';

    await createCard(imageData, selectedText, sentence, tagsTemplate, metadata, {
      deckName: config?.deckName,
      pageFilename
    });
  } else {
    // Update mode - must have card's model name
    if (!modelName) {
      showSnackbar('Error: Could not detect card note type for update');
      return;
    }
    const config = getModelConfig(modelName, 'update');

    // Use tags template from config (will be resolved with {existing} in updateLastCard)
    const tagsTemplate = config?.tags || '{existing}';

    await updateLastCard(imageData, sentence, tagsTemplate, metadata, previousCardId, modelName, {
      previousValues,
      pageFilename,
      previousTags,
      selectedText
    });
  }
}
