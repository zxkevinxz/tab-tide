// The archive: tabs closed for being idle, newest first. Pure list helpers.

import { hostnameOf, isWebUrl } from "./urls.js";

export const ARCHIVE_KEY = "archive";
export const ARCHIVE_LIMIT = 500;

const DEFAULT_CONTAINER = "firefox-default";
const MAX_FAVICON_URL_LENGTH = 2048;
const MAX_FAVICON_DATA_LENGTH = 16_384;

function keepFavicon(url) {
  if (typeof url !== "string") return undefined;
  if (url.startsWith("data:image/")) {
    return url.length <= MAX_FAVICON_DATA_LENGTH ? url : undefined;
  }
  return isWebUrl(url) && url.length <= MAX_FAVICON_URL_LENGTH ? url : undefined;
}

function isEntry(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    isWebUrl(value.url) &&
    Number.isFinite(value.archivedAt)
  );
}

export function normalizeArchive(raw) {
  return Array.isArray(raw) ? raw.filter(isEntry) : [];
}

export function entryFromTab(tab, archivedAt, id = crypto.randomUUID()) {
  const entry = {
    id,
    url: tab.url,
    title: typeof tab.title === "string" && tab.title.trim() !== "" ? tab.title : tab.url,
    archivedAt,
  };
  const favIconUrl = keepFavicon(tab.favIconUrl);
  if (favIconUrl) entry.favIconUrl = favIconUrl;
  if (typeof tab.cookieStoreId === "string" && tab.cookieStoreId !== DEFAULT_CONTAINER) {
    entry.cookieStoreId = tab.cookieStoreId;
  }
  return entry;
}

// Adds entries at the top. A URL appears once: the newest copy wins.
export function addEntries(list, entries, limit = ARCHIVE_LIMIT) {
  const incoming = [...entries].sort((a, b) => b.archivedAt - a.archivedAt);
  const seen = new Set();
  const result = [];
  for (const entry of [...incoming, ...list]) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    result.push(entry);
    if (result.length >= limit) break;
  }
  return result;
}

export function removeEntry(list, id) {
  return list.filter((entry) => entry.id !== id);
}

export function searchArchive(list, query) {
  const terms = String(query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return list;
  return list.filter((entry) => {
    const haystack = `${entry.title} ${entry.url}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function startOfDay(timestamp) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// Groups entries under "Today", "Yesterday", or a date, keeping their order.
export function groupByDay(list, now, locale) {
  const today = startOfDay(now);
  const yesterday = startOfDay(today - 1);
  const groups = [];
  for (const entry of list) {
    const day = startOfDay(entry.archivedAt);
    let label;
    if (day >= today) label = "Today";
    else if (day === yesterday) label = "Yesterday";
    else {
      label = new Date(day).toLocaleDateString(locale, {
        weekday: "short",
        month: "short",
        day: "numeric",
      });
    }
    const last = groups.at(-1);
    if (last && last.label === label) last.entries.push(entry);
    else groups.push({ label, entries: [entry] });
  }
  return groups;
}

export function describeEntry(entry) {
  return hostnameOf(entry.url).replace(/^www\./, "");
}
