// URL helpers shared by the background script, popup and options page.

const WEB_PROTOCOLS = new Set(["http:", "https:"]);

// Pages that hold nothing worth archiving. Idle tabs on these are closed outright.
const BLANK_URLS = new Set(["about:blank", "about:newtab", "about:home"]);

export function parseUrl(url) {
  if (typeof url !== "string" || url === "") return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function isWebUrl(url) {
  const parsed = parseUrl(url);
  return parsed !== null && WEB_PROTOCOLS.has(parsed.protocol);
}

export function isBlankUrl(url) {
  return BLANK_URLS.has(url);
}

export function hostnameOf(url) {
  return parseUrl(url)?.hostname ?? "";
}

// Compares two URLs the way Zen decides whether a pinned tab is on its pinned
// page: the fragment is ignored, so in-page anchors still count as the same page.
export function sameUrl(a, b) {
  const pa = parseUrl(a);
  const pb = parseUrl(b);
  if (!pa || !pb) return false;
  pa.hash = "";
  pb.hash = "";
  return pa.href === pb.href;
}

export function sameOrigin(a, b) {
  const pa = parseUrl(a);
  const pb = parseUrl(b);
  return Boolean(pa && pb && pa.origin !== "null" && pa.origin === pb.origin);
}

// Turns what someone typed into the "never touch" list into a bare hostname.
// Accepts "example.com", "*.example.com", "https://example.com/path" and similar.
export function normalizeHostPattern(input) {
  if (typeof input !== "string") return "";
  let value = input.trim().toLowerCase();
  if (value === "") return "";
  value = value.replace(/^\*\./, "");
  const parsed = parseUrl(value.includes("://") ? value : `https://${value}`);
  if (!parsed || parsed.hostname === "") return "";
  return parsed.hostname.replace(/\.$/, "");
}

// True when the URL's host is one of the patterns or a subdomain of one.
export function hostMatches(url, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const host = hostnameOf(url);
  if (host === "") return false;
  return patterns.some((pattern) => host === pattern || host.endsWith(`.${pattern}`));
}
