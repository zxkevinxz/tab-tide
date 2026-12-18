import { normalizeHostPattern } from "./urls.js";

const HOUR = 60;

// All durations are in minutes. 0 turns that behaviour off.
export const DEFAULT_SETTINGS = Object.freeze({
  unloadAfterMinutes: 1 * HOUR,
  resetPinnedAfterMinutes: 12 * HOUR,
  archiveAfterMinutes: 12 * HOUR,
  excludedHosts: Object.freeze([]),
});

export const MAX_MINUTES = 365 * 24 * HOUR;

export const SETTINGS_KEY = "settings";

function toMinutes(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(Math.round(number), MAX_MINUTES);
}

export function normalizeHostList(value) {
  const lines = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const hosts = lines.map(normalizeHostPattern).filter(Boolean);
  return [...new Set(hosts)];
}

// Fills in defaults and repairs anything malformed, so callers never see bad values.
export function normalizeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    unloadAfterMinutes: toMinutes(source.unloadAfterMinutes, DEFAULT_SETTINGS.unloadAfterMinutes),
    resetPinnedAfterMinutes: toMinutes(
      source.resetPinnedAfterMinutes,
      DEFAULT_SETTINGS.resetPinnedAfterMinutes,
    ),
    archiveAfterMinutes: toMinutes(source.archiveAfterMinutes, DEFAULT_SETTINGS.archiveAfterMinutes),
    excludedHosts: normalizeHostList(source.excludedHosts ?? DEFAULT_SETTINGS.excludedHosts),
  };
}

export async function loadSettings(storageArea) {
  const stored = await storageArea.get(SETTINGS_KEY);
  return normalizeSettings(stored[SETTINGS_KEY]);
}

export async function saveSettings(storageArea, changes) {
  const current = await loadSettings(storageArea);
  const next = normalizeSettings({ ...current, ...changes });
  await storageArea.set({ [SETTINGS_KEY]: next });
  return next;
}

export function formatDuration(minutes) {
  if (minutes <= 0) return "never";
  if (minutes % (24 * HOUR) === 0) {
    const days = minutes / (24 * HOUR);
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (minutes % HOUR === 0) {
    const hours = minutes / HOUR;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}
