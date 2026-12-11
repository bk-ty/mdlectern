export type FontFamily = 'sans' | 'serif' | 'mono';

export interface AppSettings {
  fontSize: number;
  lineHeight: number;
  // Reader column width in px; 0 means no limit.
  contentWidth: number;
  fontFamily: FontFamily;
  showToc: boolean;
  showFrontmatter: boolean;
  startRaw: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  fontSize: 15,
  lineHeight: 1.65,
  contentWidth: 860,
  fontFamily: 'sans',
  showToc: true,
  showFrontmatter: false,
  startRaw: false,
};

export const FONT_STACKS: Record<FontFamily, string> = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, monospace',
};

const KEY = 'mo-settings';

function numberIn(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function normalizeSettings(value: unknown): AppSettings {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Partial<Record<keyof AppSettings, unknown>>;
  const d = DEFAULT_SETTINGS;
  return {
    fontSize: numberIn(raw.fontSize, 12, 24, d.fontSize),
    lineHeight: numberIn(raw.lineHeight, 1.2, 2.2, d.lineHeight),
    contentWidth: raw.contentWidth === 0 ? 0 : numberIn(raw.contentWidth, 480, 1600, d.contentWidth),
    fontFamily: raw.fontFamily === 'serif' || raw.fontFamily === 'mono' ? raw.fontFamily : d.fontFamily,
    showToc: typeof raw.showToc === 'boolean' ? raw.showToc : d.showToc,
    showFrontmatter: typeof raw.showFrontmatter === 'boolean' ? raw.showFrontmatter : d.showFrontmatter,
    startRaw: typeof raw.startRaw === 'boolean' ? raw.startRaw : d.startRaw,
  };
}

export function loadSettings(): AppSettings {
  try {
    return normalizeSettings(JSON.parse(localStorage.getItem(KEY) ?? '{}'));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}
