import { browser } from '$app/env';
import { derived, get, readable, writable, type Readable } from 'svelte/store';
import { isMobilePlatform } from '#lib/util/platform.js';
import { PRESETS, resolveTheme, type ResolvedTheme } from './theme';
import { isDisplayTitleLanguage } from '#lib/metadata/sanitize.js';
import type { DisplayTitleLanguage } from '#lib/metadata/types.js';
import { clampPageAdjust, pageFilterCss, PAGE_ADJUST_DEFAULT } from '#lib/reader/page-filter.js';
import {
  INK_STRENGTH_DEFAULT,
  PAPER_AGE_DEFAULT,
  PAPER_TINT_DEFAULT,
  clampInkStrength,
  clampPaperAge,
  clampPaperTint,
  inkLayerVars,
  sanitizeInkColor,
  type InkColorSetting
} from '#lib/reader/ink-color.js';

export type FontSize =
  | 'auto'
  | 'original'
  | '9'
  | '10'
  | '11'
  | '12'
  | '14'
  | '16'
  | '18'
  | '20'
  | '24'
  | '32'
  | '40'
  | '48'
  | '60';

export type ZoomModes =
  'zoomFitToScreen' | 'zoomFitToWidth' | 'zoomFillScreen' | 'zoomOriginal' | 'keepZoom';

// Continuous scroll mode only supports the basic zoom modes (no keep zoom variants)
export type ContinuousZoomMode = 'zoomFitToScreen' | 'zoomFillScreen' | 'zoomOriginal';

export type ScrollMode = 'vertical' | 'horizontal' | 'auto' | 'continuous';

export type PageTransition = 'none' | 'crossfade' | 'pageTurn' | 'swipe';

// AnkiConnect field mapping - template is freeform text with variables
export type FieldMapping = {
  fieldName: string; // Anki field name (e.g., "Front", "Picture")
  template: string; // Freeform text with variables: "{selection}", "{sentence}", "{image}", "{series}", "{volume}"
};

// Configuration for a note type
export type ModelConfig = {
  modelName: string;
  deckName: string; // Supports {series}, {volume} templates
  fieldMappings: FieldMapping[];
  // Tag template with variables: "{series}", "{volume}", "{existing}" (update mode only).
  // '' = cleared by the user; absent = never saved, the card window falls back to the old global tags
  tags?: string;
  quickCapture?: boolean; // Send directly without showing modal (per-model setting)
};

// Cached data from AnkiConnect (stored in settings, refreshed on connect)
export type AnkiConnectionData = {
  connected: boolean;
  version?: number;
  decks: string[];
  models: string[];
  modelFields: Record<string, string[]>; // modelName -> fieldNames
  lastConnected?: string; // ISO timestamp
  isAndroid?: boolean; // Auto-detected: true if createDeck fails
};

export type AnkiConnectSettings = {
  // Connection
  url: string;
  enabled: boolean; // User can explicitly disable even when connected
  connectionData: AnkiConnectionData | null; // Cached from last successful connection
  androidModeOverride?: 'auto' | 'android' | 'desktop'; // Override auto-detection

  // Current selection
  selectedModel: string; // Currently active model

  // Model configurations per mode (keyed by model name)
  // Separate configs for create vs update since templates differ (e.g., {existing} only in update)
  createModelConfigs: Record<string, ModelConfig>;
  updateModelConfigs: Record<string, ModelConfig>;

  // Legacy field - migrated to create/updateModelConfigs on load
  modelConfigs?: Record<string, ModelConfig>;

  // Image settings
  heightField: number;
  widthField: number;
  qualityField: number;
  cropImage: boolean;

  // Trigger settings
  triggerMethod: 'rightClick' | 'doubleTap' | 'both' | 'neither';

  // Card mode
  cardMode: 'update' | 'create';

  // Quick capture - send directly without showing modal
  quickCapture: boolean;

  // Tags (desktop only, not supported on Android)
  tags: string;
};

export type TimeSchedule = {
  enabled: boolean;
  startTime: string; // HH:MM format
  endTime: string; // HH:MM format
};

export type PageViewMode = 'single' | 'dual' | 'auto';

export type VolumeDefaults = {
  rightToLeft: boolean;
  /** @deprecated Moved to top-level Settings.singlePageView. Kept for migration/sync compat. */
  singlePageView: PageViewMode;
  hasCover: boolean;
};

export type CatalogStackingPreset = 'compact' | 'default' | 'spine' | 'custom';

/**
 * Where volumes and series whose pages are NOT on this device are drawn.
 *
 * - `mixed` — in place, among the library (what the catalog has always done).
 * - `cloud-section` — grouped into the "Available in <provider>" section instead, so the
 *   library reads as "what is actually here".
 *
 * Display only: it moves nothing, downloads nothing and deletes nothing. The rows keep
 * their real data and actions wherever they are drawn.
 */

export type CatalogSettings = {
  stackingPreset: CatalogStackingPreset;
  horizontalStep: number;
  verticalStep: number;
  stackCount: number;
  hideReadVolumes: boolean;
  centerHorizontal: boolean;
  centerVertical: boolean;
  compactCloudSeries: boolean;
  dropShadow: boolean;
  /** Which series title to display in the catalog/series pages. Folder name is untouched. */
  preferredTitleLanguage: DisplayTitleLanguage;
  /** Master switch for pushing completions to AniList (per-series tracking must also be on). */
  pushProgressToAniList: boolean;
};

export type Settings = {
  defaultFullscreen: boolean;
  textBoxBorders: boolean;
  displayOCR: boolean;
  alwaysShowOCR: boolean;
  boldFont: boolean;
  pageNum: boolean;
  charCount: boolean;
  bounds: boolean;
  mobile: boolean;
  backgroundColor: string;
  theme: string; // preset id ('dark' | 'eink' | 'paper' | 'sepia' | 'nord' | 'custom')
  customTheme: import('./theme').CustomTheme; // edited by the Custom theme mode
  swipeThreshold: number;
  edgeButtonWidth: number;
  showTimer: boolean;
  quickActions: boolean;
  fontSize: FontSize;
  zoomDefault: ZoomModes;
  pageTransition: PageTransition;
  nightMode: boolean;
  nightModeSchedule: TimeSchedule;
  /** Skip zoom/pan/page-turn animations entirely (e-ink devices). */
  disableAnimations: boolean;
  invertColors: boolean;
  invertColorsSchedule: TimeSchedule;
  grayscale: boolean;
  grayscaleSchedule: TimeSchedule;
  /** Page image brightness, % (100 = unchanged). Images only, never the OCR text. #256 */
  pageBrightness: number;
  /** Page image contrast, % (100 = unchanged). Images only, never the OCR text. #256 */
  pageContrast: number;
  /** Ink color for black-and-white pages: off, auto (per volume, every 32 pages) or one colour. #256 */
  pageInkColor: InkColorSetting;
  /** Print effect ink: −100 faded … 0 palette … +100 deep. Inked pages only. #256 */
  pageInkStrength: number;
  /** Print effect paper tint opacity, % (0–30). Inked pages only. #256 */
  pagePaperTint: number;
  /** Print effect paper age, 0 fresh … 100 old newsprint. Inked pages only. #256 */
  pagePaperAge: number;
  swapWheelBehavior: boolean;
  /**
   * Page Down / Space / Page Up scroll a page taller (or wider) than the screen
   * a screenful at a time before turning it (#283). Off = always turn.
   */
  pageKeysScrollFirst: boolean;
  textBoxContextMenu: boolean;
  continuousScroll: boolean;
  singlePageView: PageViewMode;
  scrollMode: ScrollMode;
  continuousZoomDefault: ContinuousZoomMode;
  pageDividers: boolean; // Enable dividers between pages in continuous scroll modes
  scrollGap: number; // Pixels of padding between pages in scroll modes
  pagedGap: number; // Gap between a paged-mode spread's two pages (image px, scales with zoom)
  /** @deprecated Removed — kept for settings migration compatibility */
  seamlessSpreads?: boolean;
  scrollSnap: boolean;
  volumeDefaults: VolumeDefaults;
  ankiConnectSettings: AnkiConnectSettings;
  catalogSettings: CatalogSettings;
  lastUpdated?: string; // ISO 8601 timestamp for sync conflict resolution
  deletedOn?: string; // ISO 8601 timestamp when profile was deleted (tombstone)
};

export type SettingsKey = keyof Settings;

export type AnkiSettingsKey = keyof AnkiConnectSettings;

export type VolumeDefaultsKey = keyof VolumeDefaults;

export type CatalogSettingsKey = keyof CatalogSettings;

export type TimeScheduleKey = keyof TimeSchedule;

export type ScheduleSettingKey = 'nightModeSchedule' | 'invertColorsSchedule' | 'grayscaleSchedule';

// Helper to migrate old AnkiConnect settings to new modelConfigs format
function migrateOldAnkiModelConfig(oldSettings: Record<string, any>): Record<string, ModelConfig> {
  // If no old model settings, return empty
  if (!oldSettings.modelName) {
    return {};
  }

  const modelName = oldSettings.modelName;
  const deckName = oldSettings.deckName || 'Default';
  const pictureField = oldSettings.pictureField || 'Picture';
  const sentenceField = oldSettings.sentenceField || 'Sentence';
  const grabSentence = oldSettings.grabSentence ?? true;

  // Create field mappings based on old settings
  const fieldMappings: FieldMapping[] = [
    { fieldName: 'Front', template: '{selection}' },
    { fieldName: pictureField, template: '{image}' }
  ];

  // Add sentence field if it was enabled
  if (grabSentence && sentenceField !== 'Front' && sentenceField !== pictureField) {
    fieldMappings.push({ fieldName: sentenceField, template: '{sentence}' });
  }

  return {
    [modelName]: {
      modelName,
      deckName,
      fieldMappings
    }
  };
}

// Default configurations for common Anki note types
export const DEFAULT_MODEL_CONFIGS: Record<string, Omit<ModelConfig, 'modelName'>> = {
  Basic: {
    deckName: 'Default',
    fieldMappings: [
      { fieldName: 'Front', template: '{selection}' },
      { fieldName: 'Back', template: '{image}' }
    ]
  },
  'Basic (and reversed card)': {
    deckName: 'Default',
    fieldMappings: [
      { fieldName: 'Front', template: '{selection}' },
      { fieldName: 'Back', template: '{image}' }
    ]
  },
  'Basic (optional reversed card)': {
    deckName: 'Default',
    fieldMappings: [
      { fieldName: 'Front', template: '{selection}' },
      { fieldName: 'Back', template: '{image}' }
    ]
  },
  Cloze: {
    deckName: 'Default',
    fieldMappings: [
      { fieldName: 'Text', template: '{selection}' },
      { fieldName: 'Extra', template: '{image}' }
    ]
  }
};

const defaultSettings: Settings = {
  defaultFullscreen: false,
  displayOCR: true,
  alwaysShowOCR: false,
  textBoxBorders: false,
  boldFont: false,
  pageNum: true,
  charCount: false,
  mobile: false,
  bounds: true,
  backgroundColor: '#030712',
  theme: 'dark',
  customTheme: {
    base: 'light',
    background: '#ffffff',
    surface: '#ffffff',
    text: '#000000',
    muted: '#3f3f3f',
    border: '#000000',
    accent: '#000000',
    secondary: '#3f4756',
    success: '#15803d',
    danger: '#b91c1c'
  },
  swipeThreshold: 35,
  edgeButtonWidth: 40,
  showTimer: false,
  quickActions: true,
  fontSize: 'auto',
  zoomDefault: 'zoomFitToScreen',
  pageTransition: 'none',
  nightMode: false,
  nightModeSchedule: {
    enabled: false,
    startTime: '21:00',
    endTime: '06:00'
  },
  disableAnimations: false,
  invertColors: false,
  invertColorsSchedule: {
    enabled: false,
    startTime: '21:00',
    endTime: '06:00'
  },
  grayscale: false,
  grayscaleSchedule: {
    enabled: false,
    startTime: '21:00',
    endTime: '06:00'
  },
  pageBrightness: PAGE_ADJUST_DEFAULT,
  pageContrast: PAGE_ADJUST_DEFAULT,
  pageInkColor: 'off',
  pageInkStrength: INK_STRENGTH_DEFAULT,
  pagePaperTint: PAPER_TINT_DEFAULT,
  pagePaperAge: PAPER_AGE_DEFAULT,
  swapWheelBehavior: false,
  pageKeysScrollFirst: true,
  textBoxContextMenu: true,
  continuousScroll: false,
  singlePageView: 'auto',
  scrollMode: 'auto',
  continuousZoomDefault: 'zoomFitToScreen',
  pageDividers: false,
  scrollGap: 0,
  pagedGap: 0,
  seamlessSpreads: undefined,
  scrollSnap: true,
  volumeDefaults: {
    singlePageView: 'auto',
    rightToLeft: true,
    hasCover: true
  },
  ankiConnectSettings: {
    url: 'http://127.0.0.1:8765',
    enabled: false,
    connectionData: null,
    androidModeOverride: 'auto',
    selectedModel: '',
    createModelConfigs: {},
    updateModelConfigs: {},
    heightField: 0,
    widthField: 0,
    qualityField: 1,
    cropImage: false,
    triggerMethod: 'both',
    cardMode: 'create',
    quickCapture: false,
    tags: ''
  },
  catalogSettings: {
    stackingPreset: 'default',
    horizontalStep: 11,
    verticalStep: 5,
    stackCount: 3,
    hideReadVolumes: true,
    centerHorizontal: true,
    centerVertical: false,
    compactCloudSeries: false,
    dropShadow: true,
    preferredTitleLanguage: 'native',
    pushProgressToAniList: true
  }
};

// Mobile-optimized default settings
const mobileDefaultSettings: Settings = {
  ...defaultSettings,
  mobile: true,
  defaultFullscreen: true,
  edgeButtonWidth: 60,
  showTimer: false,
  swipeThreshold: 35
};

// Desktop-optimized default settings
const desktopDefaultSettings: Settings = {
  ...defaultSettings,
  mobile: false,
  defaultFullscreen: false,
  edgeButtonWidth: 40,
  showTimer: true,
  swipeThreshold: 35
};

export type Profiles = Record<string, Settings>;

// Built-in profiles that cannot be deleted or renamed
export const BUILT_IN_PROFILES = ['Mobile', 'Desktop'] as const;
export type BuiltInProfile = (typeof BUILT_IN_PROFILES)[number];

/**
 * The stamp of a built-in profile nobody has touched. Profiles sync newest
 * wins, so a new device's defaults must lose to every real edit: stamped with
 * the time of the first visit, they replaced the account's `Mobile` and
 * `Desktop` in the cloud, and then on every other device.
 */
const UNTOUCHED_STAMP = new Date(0).toISOString();

// Default profiles include both built-in profiles
const builtInProfiles: Profiles = {
  Mobile: { ...mobileDefaultSettings, lastUpdated: UNTOUCHED_STAMP },
  Desktop: { ...desktopDefaultSettings, lastUpdated: UNTOUCHED_STAMP }
};

/**
 * Migrate old profiles to ensure all fields exist with defaults
 * Adds missing settings fields and timestamps
 */
export function migrateProfiles(profiles: Profiles): Profiles {
  const migrated: Profiles = {};

  for (const [name, profile] of Object.entries(profiles)) {
    // Start with defaults and overlay profile data
    // This ensures all new fields get their default values
    const migratedProfile: Settings = {
      ...defaultSettings,
      ...profile
    };

    // Ensure nested objects are properly merged (not replaced)
    migratedProfile.volumeDefaults = {
      ...defaultSettings.volumeDefaults,
      ...(profile.volumeDefaults || {})
    };

    // Validate singlePageView at top level: convert legacy boolean to 'auto', or use default for any invalid value
    const validPageViewModes = ['single', 'dual', 'auto'];
    if (!validPageViewModes.includes(migratedProfile.singlePageView as string)) {
      // Migrate from volumeDefaults if present
      if (
        migratedProfile.volumeDefaults?.singlePageView &&
        validPageViewModes.includes(migratedProfile.volumeDefaults.singlePageView)
      ) {
        migratedProfile.singlePageView = migratedProfile.volumeDefaults.singlePageView;
      } else {
        migratedProfile.singlePageView = 'auto';
      }
    }

    // Keep volumeDefaults.singlePageView for backward compat during migration
    if (!validPageViewModes.includes(migratedProfile.volumeDefaults.singlePageView)) {
      migratedProfile.volumeDefaults.singlePageView = 'auto';
    }

    // Migrate AnkiConnect settings - handle conversion from old format
    // Cast to any for legacy property access during migration
    const oldAnki: any = profile.ankiConnectSettings || {};

    // Migrate legacy modelConfigs to create/update split if needed
    const legacyConfigs = oldAnki.modelConfigs || migrateOldAnkiModelConfig(oldAnki);
    const createConfigs = oldAnki.createModelConfigs || legacyConfigs || {};
    const updateConfigs = oldAnki.updateModelConfigs || {};

    migratedProfile.ankiConnectSettings = {
      ...defaultSettings.ankiConnectSettings,
      // Preserve connection settings
      url: oldAnki.url || defaultSettings.ankiConnectSettings.url,
      enabled: oldAnki.enabled ?? defaultSettings.ankiConnectSettings.enabled,
      connectionData: oldAnki.connectionData || null, // Requires reconnect after migration
      androidModeOverride: oldAnki.androidModeOverride || 'auto',
      // Migrate model settings - preserve both create and update configs
      selectedModel: oldAnki.selectedModel || oldAnki.modelName || '',
      createModelConfigs: createConfigs,
      updateModelConfigs: updateConfigs,
      // Preserve other settings
      heightField: oldAnki.heightField ?? defaultSettings.ankiConnectSettings.heightField,
      widthField: oldAnki.widthField ?? defaultSettings.ankiConnectSettings.widthField,
      qualityField: oldAnki.qualityField ?? defaultSettings.ankiConnectSettings.qualityField,
      cropImage: oldAnki.cropImage ?? defaultSettings.ankiConnectSettings.cropImage,
      triggerMethod: oldAnki.triggerMethod || defaultSettings.ankiConnectSettings.triggerMethod,
      cardMode: oldAnki.cardMode || defaultSettings.ankiConnectSettings.cardMode,
      quickCapture: oldAnki.quickCapture ?? defaultSettings.ankiConnectSettings.quickCapture,
      tags: oldAnki.tags ?? defaultSettings.ankiConnectSettings.tags
    };

    migratedProfile.nightModeSchedule = {
      ...defaultSettings.nightModeSchedule,
      ...(profile.nightModeSchedule || {})
    };

    migratedProfile.invertColorsSchedule = {
      ...defaultSettings.invertColorsSchedule,
      ...(profile.invertColorsSchedule || {})
    };

    migratedProfile.grayscaleSchedule = {
      ...defaultSettings.grayscaleSchedule,
      ...(profile.grayscaleSchedule || {})
    };

    // Page brightness/contrast (#256): a synced or hand-edited profile may carry
    // anything; the slider and the filter both expect a whole in-range percent.
    migratedProfile.pageBrightness = clampPageAdjust(migratedProfile.pageBrightness);
    migratedProfile.pageContrast = clampPageAdjust(migratedProfile.pageContrast);
    migratedProfile.pageInkColor = sanitizeInkColor(migratedProfile.pageInkColor);
    migratedProfile.pageInkStrength = clampInkStrength(migratedProfile.pageInkStrength);
    migratedProfile.pagePaperTint = clampPaperTint(migratedProfile.pagePaperTint);
    migratedProfile.pagePaperAge = clampPaperAge(migratedProfile.pagePaperAge);

    migratedProfile.catalogSettings = {
      ...defaultSettings.catalogSettings,
      ...(profile.catalogSettings || {})
    };

    // Validate preferredTitleLanguage (added 2026-08 with series metadata linking).
    // Same guard the cloud-metadata boundary uses, so one list defines the languages.
    if (!isDisplayTitleLanguage(migratedProfile.catalogSettings.preferredTitleLanguage)) {
      migratedProfile.catalogSettings.preferredTitleLanguage = 'native';
    }

    // The not-on-device display mode was removed 2026-08-24 (cloud content is
    // always its own section now); strip the stored key so profiles converge.
    delete (migratedProfile.catalogSettings as { notOnDeviceDisplay?: unknown }).notOnDeviceDisplay;

    // Validate pushProgressToAniList (added 2026-08 with series metadata tracking).
    // A malformed/legacy stored value (e.g. a stringified boolean) must not
    // silently disable the master switch.
    if (typeof migratedProfile.catalogSettings.pushProgressToAniList !== 'boolean') {
      migratedProfile.catalogSettings.pushProgressToAniList = true;
    }

    // Page keys scroll tall pages first (added 2026-11, #283): default ON — a
    // profile stored before the key existed, or carrying a malformed value,
    // reads ON (the spread above only fills a key that is absent).
    if (typeof migratedProfile.pageKeysScrollFirst !== 'boolean') {
      migratedProfile.pageKeysScrollFirst = true;
    }

    // Theme migration. The `...defaultSettings, ...profile` spread above already
    // applies `theme`/`customTheme` defaults or carries existing values forward.
    migratedProfile.customTheme = {
      ...defaultSettings.customTheme,
      ...(profile.customTheme || {})
    };
    // Legacy: a profile predating themes that deliberately changed the reader
    // background keeps its look via a seeded Custom theme.
    if (
      profile.theme === undefined &&
      typeof profile.backgroundColor === 'string' &&
      profile.backgroundColor !== defaultSettings.backgroundColor
    ) {
      // Seed from the Dark preset's (dark-appropriate) tokens and override only
      // the canvas/reader background, so the UI chrome stays light-on-dark.
      // Using the default light customTheme here would map --color-white to the
      // dark text color and make all `text-white` chrome invisible.
      migratedProfile.theme = 'custom';
      migratedProfile.customTheme = {
        ...PRESETS.dark.tokens,
        base: 'dark',
        background: profile.backgroundColor
      };
    }

    // Legacy: continuous fit-to-width was replaced by fill-screen, which
    // fills the cross axis of the scroll direction — identical in vertical
    // mode, but correct (height-fill) when rotation lands in horizontal.
    if ((migratedProfile.continuousZoomDefault as string) === 'zoomFitToWidth') {
      migratedProfile.continuousZoomDefault = 'zoomFillScreen';
    }

    // Add timestamp if missing
    if (!migratedProfile.lastUpdated) {
      const newTimestamp = new Date().toISOString();
      console.log(`📝 Profile migration: Adding timestamp to [${name}]`, newTimestamp);
      migratedProfile.lastUpdated = newTimestamp;
    }

    migrated[name] = migratedProfile;
  }

  return migrated;
}

/** `value` has everything `defaults` has; settings since removed don't count. */
function holdsDefaults(value: unknown, defaults: unknown): boolean {
  const plain = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (plain(value) && plain(defaults) && Object.keys(defaults).length > 0) {
    return Object.keys(defaults).every((key) => holdsDefaults(value[key], defaults[key]));
  }
  return JSON.stringify(value) === JSON.stringify(defaults);
}

const UNSTAMPED_KEY = 'profileDefaultsUnstamped';

/**
 * Builds before `UNTOUCHED_STAMP` stored the built-in profiles on the first
 * visit, stamped with that moment. One still at its defaults gets the stamp it
 * would get now. Once per device: from here on a stamped default is a reset
 * made on purpose. (One made on an older build and never synced looks the same
 * as an untouched profile and yields to the cloud.)
 */
function unstampStoredDefaults(stored: Profiles): Profiles {
  if (!browser || window.localStorage.getItem(UNSTAMPED_KEY)) return stored;
  const profiles = { ...stored };
  // The default swipe distance was 50 before 1.7.3, in both. In one alone it was set.
  const oldSwipe = BUILT_IN_PROFILES.every((name) => stored[name]?.swipeThreshold === 50);
  for (const name of BUILT_IN_PROFILES) {
    const profile = profiles[name];
    if (!profile) continue;
    const { lastUpdated: _stamp, ...defaults } = builtInProfiles[name];
    if (oldSwipe) defaults.swipeThreshold = 50;
    if (holdsDefaults(profile, defaults)) {
      profiles[name] = { ...profile, lastUpdated: UNTOUCHED_STAMP };
    }
  }
  if (storedProfiles) window.localStorage.setItem('profiles', JSON.stringify(profiles));
  window.localStorage.setItem(UNSTAMPED_KEY, '1');
  return profiles;
}

// Initialize profiles: merge stored user profiles with built-in profiles
// Built-in profiles always exist and take precedence to ensure they're never missing
const storedProfiles = browser ? window.localStorage.getItem('profiles') : undefined;
const rawUserProfiles: Profiles = storedProfiles && browser ? JSON.parse(storedProfiles) : {};
const userProfiles = unstampStoredDefaults(migrateProfiles(rawUserProfiles));

// Merge: built-ins first (always present), then user profiles (can override built-ins)
const initialProfiles: Profiles = migrateProfiles({
  ...builtInProfiles,
  ...userProfiles
});

// Internal writable store containing all profiles including tombstones (deleted entries)
const _profilesInternal = writable<Profiles>(initialProfiles);

// Full writable store for sync and special operations (includes tombstones)
// Sync code should use this to read/write all profile data including deleted entries
export const profilesWithTrash = _profilesInternal;

// Public derived store - filters out deleted profiles (tombstones)
// This is what UI code should use
export const profiles = derived(_profilesInternal, ($internal) => {
  return Object.fromEntries(Object.entries($internal).filter(([_, profile]) => !profile.deletedOn));
});

// Initialize current profile: use stored preference, or detect platform
const storedCurrentProfile = browser ? window.localStorage.getItem('currentProfile') : null;
const platformDefaultProfile = isMobilePlatform() ? 'Mobile' : 'Desktop';
const initialCurrentProfile = storedCurrentProfile || platformDefaultProfile;

export const currentProfile = writable(initialCurrentProfile);

// Save internal store (including tombstones) to localStorage.
// Skip the synchronous initial emission when profiles were already stored
// (if no profiles existed yet, persist the initialized defaults).
let _profilesPersistedInit = false;
_profilesInternal.subscribe((profiles) => {
  if (!_profilesPersistedInit) {
    _profilesPersistedInit = true;
    if (storedProfiles) return;
  }
  if (browser) {
    window.localStorage.setItem('profiles', JSON.stringify(profiles));
  }
});

let _currentProfilePersistedInit = false;
currentProfile.subscribe((currentProfile) => {
  if (!_currentProfilePersistedInit) {
    _currentProfilePersistedInit = true;
    if (storedCurrentProfile) return;
  }
  if (browser) {
    window.localStorage.setItem('currentProfile', currentProfile);
  }
});

export const settings = derived(
  [profiles, currentProfile],
  ([$profiles, $currentProfile], set: (value: Settings) => void) => {
    if ($profiles[$currentProfile]) {
      set($profiles[$currentProfile]);
    } else {
      // Fall back to Desktop or Mobile profile if current profile doesn't exist
      const fallbackProfile = $profiles['Desktop'] ? 'Desktop' : 'Mobile';
      if ($profiles[fallbackProfile]) {
        currentProfile.set(fallbackProfile);
        set($profiles[fallbackProfile]);
      } else {
        // Ultimate fallback to default settings
        set(defaultSettings);
      }
    }
  }
);

/** Resolve the active profile's theme into applied CSS variables. */
export const activeTheme = derived(settings, ($settings): ResolvedTheme => {
  if (!$settings) return resolveTheme(PRESETS.dark);
  const id = $settings.theme ?? 'dark';
  if (id === 'custom' && $settings.customTheme) {
    const { base, ...tokens } = $settings.customTheme;
    return resolveTheme({ id: 'custom', name: 'Custom', base, tokens });
  }
  return resolveTheme(PRESETS[id] ?? PRESETS.dark);
});

// Derived store for easy access to catalog settings
export const catalogSettings = derived(settings, ($settings) => $settings?.catalogSettings);

/**
 * The preferred series title language on its own.
 *
 * `catalogSettings` (like `settings`) emits a fresh OBJECT on every settings write —
 * including per-wheel-tick ones such as `pagedGap` — so anything joined on it recomputes
 * constantly. Deriving a primitive means Svelte's `safe_not_equal` dedupes by string
 * value, and subscribers (the `catalog` store's display-title pass above all) only rerun
 * when the language actually changes.
 */
export const preferredTitleLanguage: Readable<DisplayTitleLanguage> = derived(
  settings,
  ($settings) => $settings?.catalogSettings?.preferredTitleLanguage ?? 'native'
);

// A store that updates every minute to trigger schedule checks
const currentMinute = readable(Date.now(), (set) => {
  if (!browser) return;
  const interval = setInterval(() => set(Date.now()), 60000);
  return () => clearInterval(interval);
});

/**
 * Check if the current time falls within a schedule's time range.
 * Handles schedules that cross midnight (e.g., 21:00 - 06:00).
 */
export function isWithinSchedule(schedule: TimeSchedule): boolean {
  if (!schedule.enabled) return false;

  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  const [startHour, startMin] = schedule.startTime.split(':').map(Number);
  const [endHour, endMin] = schedule.endTime.split(':').map(Number);

  const startMinutes = startHour * 60 + startMin;
  const endMinutes = endHour * 60 + endMin;

  if (startMinutes <= endMinutes) {
    // Same day range (e.g., 09:00 - 17:00)
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  } else {
    // Crosses midnight (e.g., 21:00 - 06:00)
    return currentMinutes >= startMinutes || currentMinutes < endMinutes;
  }
}

// Derived stores for effective state (manual mode uses toggle, scheduled mode uses time check)
export const nightModeActive = derived([settings, currentMinute], ([$settings, _]) => {
  if (!$settings) return false;
  if ($settings.nightModeSchedule?.enabled) {
    return isWithinSchedule($settings.nightModeSchedule);
  }
  return $settings.nightMode ?? false;
});

export const invertColorsActive = derived([settings, currentMinute], ([$settings, _]) => {
  if (!$settings) return false;
  if ($settings.invertColorsSchedule?.enabled) {
    return isWithinSchedule($settings.invertColorsSchedule);
  }
  return $settings.invertColors ?? false;
});

export const grayscaleActive = derived([settings, currentMinute], ([$settings, _]) => {
  if (!$settings) return false;
  if ($settings.grayscaleSchedule?.enabled) {
    return isWithinSchedule($settings.grayscaleSchedule);
  }
  return $settings.grayscale ?? false;
});

/**
 * Combined CSS filter string for the manga image layer. invert() and
 * grayscale() commute, so order is irrelevant. Night mode is applied
 * separately via NightModeFilter.svelte and is intentionally not included.
 */
export const imageFilter = derived(
  [invertColorsActive, grayscaleActive],
  ([$invertColorsActive, $grayscaleActive]) =>
    `invert(${$invertColorsActive ? 1 : 0}) grayscale(${$grayscaleActive ? 1 : 0})`
);

/**
 * CSS filter for the page IMAGES only (brightness/contrast, #256) — `none` at
 * the defaults. A primitive string, so subscribers rerun only when it changes,
 * not on every settings write. The reader sets it once as `--page-filter`;
 * each page's image layer reads the variable, so no per-page work.
 */
export const pageFilter: Readable<string> = derived(settings, ($settings) =>
  pageFilterCss($settings?.pageBrightness, $settings?.pageContrast)
);

/**
 * Ink color for black-and-white pages (#256). A primitive, so each mounted
 * page reruns only when the choice itself changes; at 'off' a page samples
 * nothing and renders no ink layer.
 */
export const pageInkSetting: Readable<InkColorSetting> = derived(settings, ($settings) =>
  sanitizeInkColor($settings?.pageInkColor)
);

/**
 * The print effect's controls as reader-wide CSS variables (#256): a finished
 * ink and paper colour per palette colour (`inkLayerVars`), set once by the
 * reader and read only by inked pages' layers. Keyed on a primitive first so
 * an unrelated settings write re-emits nothing.
 */
const pageInkEffectKey: Readable<string> = derived(settings, ($settings) =>
  [
    clampInkStrength($settings?.pageInkStrength),
    clampPaperTint($settings?.pagePaperTint),
    clampPaperAge($settings?.pagePaperAge)
  ].join('|')
);

export const pageInkLayers: Readable<Record<string, string>> = derived(pageInkEffectKey, ($key) => {
  const [strength, tint, age] = $key.split('|').map(Number);
  return inkLayerVars(strength, tint, age);
});

/**
 * Helper function to update a profile's timestamp
 */
function touchProfile(profile: Settings): Settings {
  return {
    ...profile,
    lastUpdated: new Date().toISOString()
  };
}

export function updateSetting(key: SettingsKey, value: any) {
  _profilesInternal.update((profiles) => {
    const profileId = get(currentProfile);
    return {
      ...profiles,
      [profileId]: touchProfile({
        ...profiles[profileId],
        [key]: value
      })
    };
  });
}

export function updateVolumeDefaults(key: VolumeDefaultsKey, value: any) {
  _profilesInternal.update((profiles) => {
    const profileId = get(currentProfile);
    return {
      ...profiles,
      [profileId]: touchProfile({
        ...profiles[profileId],
        volumeDefaults: {
          ...profiles[profileId].volumeDefaults,
          [key]: value
        }
      })
    };
  });
}

export function updateAnkiSetting(key: AnkiSettingsKey, value: any) {
  _profilesInternal.update((profiles) => {
    const profileId = get(currentProfile);
    return {
      ...profiles,
      [profileId]: touchProfile({
        ...profiles[profileId],
        ankiConnectSettings: {
          ...profiles[profileId].ankiConnectSettings,
          [key]: value
        }
      })
    };
  });
}

export function updateCatalogSetting(key: CatalogSettingsKey, value: any) {
  _profilesInternal.update((profiles) => {
    const profileId = get(currentProfile);
    return {
      ...profiles,
      [profileId]: touchProfile({
        ...profiles[profileId],
        catalogSettings: {
          ...profiles[profileId].catalogSettings,
          [key]: value
        }
      })
    };
  });
}

export function updateScheduleSetting(
  scheduleKey: ScheduleSettingKey,
  key: TimeScheduleKey,
  value: any
) {
  _profilesInternal.update((profiles) => {
    const profileId = get(currentProfile);
    return {
      ...profiles,
      [profileId]: touchProfile({
        ...profiles[profileId],
        [scheduleKey]: {
          ...profiles[profileId][scheduleKey],
          [key]: value
        }
      })
    };
  });
}

export function resetSettings() {
  const profile = get(currentProfile);

  // Determine which default to use based on profile name
  let defaultForProfile: Settings;
  if (profile === 'Mobile') {
    defaultForProfile = mobileDefaultSettings;
  } else if (profile === 'Desktop') {
    defaultForProfile = desktopDefaultSettings;
  } else {
    // Custom profile - reset to generic default
    defaultForProfile = defaultSettings;
  }

  _profilesInternal.update((profiles) => {
    return {
      ...profiles,
      [profile]: touchProfile(defaultForProfile)
    };
  });
}

export function createProfile(profileId: string) {
  _profilesInternal.update((profiles) => {
    return {
      ...profiles,
      [profileId]: touchProfile(defaultSettings)
    };
  });
}

export function deleteProfile(profileId: string) {
  // Protect built-in profiles from deletion
  if (BUILT_IN_PROFILES.includes(profileId as BuiltInProfile)) {
    console.warn(`Cannot delete built-in profile: ${profileId}`);
    return false;
  }

  if (get(currentProfile) === profileId) {
    currentProfile.set('Desktop');
  }

  _profilesInternal.update((profiles) => {
    const existing = profiles[profileId];
    if (!existing) return profiles; // Already gone or never existed

    // Create tombstone with deletion timestamp
    const tombstone: Settings = {
      ...defaultSettings,
      deletedOn: new Date().toISOString(),
      lastUpdated: new Date().toISOString()
    };

    return {
      ...profiles,
      [profileId]: tombstone
    };
  });

  return true;
}

export function renameProfile(oldName: string, newName: string) {
  // Protect built-in profiles from renaming
  if (BUILT_IN_PROFILES.includes(oldName as BuiltInProfile)) {
    console.warn(`Cannot rename built-in profile: ${oldName}`);
    return false;
  }

  if (get(currentProfile) === oldName) {
    currentProfile.set(newName);
  }

  _profilesInternal.update((profiles) => {
    delete Object.assign(profiles, { [newName]: profiles[oldName] })[oldName];
    return profiles;
  });

  return true;
}

export function copyProfile(profileToCopy: string, newName: string) {
  _profilesInternal.update((profiles) => {
    return {
      ...profiles,
      [newName]: touchProfile({
        ...profiles[profileToCopy],
        deletedOn: undefined // Remove tombstone flag if copying a deleted profile
      })
    };
  });
}

export function changeProfile(profileId: string) {
  currentProfile.set(profileId);
}

export * from './theme';
