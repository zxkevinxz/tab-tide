// Pure decisions about what to do with each tab. No browser APIs in here, so it
// can be tested directly.

import { hostMatches, isBlankUrl, isWebUrl, sameUrl } from "./urls.js";

export const Action = Object.freeze({
  NONE: "none",
  UNLOAD: "unload",
  RESET: "reset",
  ARCHIVE: "archive",
  CLOSE: "close",
});

const MINUTE_MS = 60_000;

export function isSharing(tab) {
  const state = tab.sharingState;
  return Boolean(state && (state.camera || state.microphone || state.screen));
}

// Split views on screen are tracked as a Set of these keys.
export function groupKey(windowId, groupId) {
  return `group:${windowId}:${groupId}`;
}

export function splitViewKey(windowId, splitViewId) {
  return `split:${windowId}:${splitViewId}`;
}

function hasGroup(tab) {
  return typeof tab.groupId === "number" && tab.groupId >= 0;
}

function inSplitView(tab) {
  return typeof tab.splitViewId === "number" && tab.splitViewId >= 0;
}

// Firefox's own split views, with the active tab in them.
export function activeSplitViewKeys(tabs) {
  return new Set(
    tabs
      .filter((tab) => tab.active && inSplitView(tab))
      .map((tab) => splitViewKey(tab.windowId, tab.splitViewId)),
  );
}

// The tab groups that hold each window's active tab. Zen builds both its split
// views and its folders out of tab groups; the engine works out which is which.
export function activeGroups(tabs) {
  return tabs
    .filter((tab) => tab.active && hasGroup(tab))
    .map((tab) => ({ windowId: tab.windowId, groupId: tab.groupId }));
}

// Returns why a tab must be left alone, or null if it may be unloaded or closed.
//
// splitViews holds the keys of split views on screen (see above). Every tab in
// one is visible. In Zen it matters even more: unloading one tab of a split
// makes Zen unload the whole split, including the tab you're looking at.
export function protectionReason(tab, settings, splitViews = new Set()) {
  if (tab.active) return "active";
  if (tab.audible) return "playing audio";
  if (isSharing(tab)) return "sharing camera, microphone or screen";
  if (tab.attention) return "wants attention";
  if (
    (hasGroup(tab) && splitViews.has(groupKey(tab.windowId, tab.groupId))) ||
    (inSplitView(tab) && splitViews.has(splitViewKey(tab.windowId, tab.splitViewId)))
  ) {
    return "in the split view on screen";
  }
  if (hostMatches(tab.url, settings.excludedHosts)) return "excluded site";
  return null;
}

export function isAtHome(url, home) {
  if (!home) return false;
  return sameUrl(url, home.url) || (Boolean(home.resolvedUrl) && sameUrl(url, home.resolvedUrl));
}

function isDue(limitMinutes, idleMs) {
  return limitMinutes > 0 && idleMs >= limitMinutes * MINUTE_MS;
}

/**
 * Decides what to do with one tab.
 *
 * Idle time comes from the browser's own `tab.lastAccessed`: the moment you
 * last left the tab, kept across restarts.
 *
 * ctx.installedAt delays the two actions that change a tab you can see (reset
 * and archive) until the extension has been installed for that long, so
 * installing it never closes a pile of old tabs at once.
 *
 * ctx.splitViews: see protectionReason().
 *
 * ctx.home / ctx.resetAt are only given for pinned tabs: home is
 * { url, resolvedUrl? }, resetAt is when the extension last reset the tab.
 */
export function decideAction(tab, ctx) {
  const { now, settings, installedAt = 0, splitViews, home = null, resetAt = null } = ctx;

  if (protectionReason(tab, settings, splitViews)) return Action.NONE;

  const lastAccessed = Number(tab.lastAccessed);
  if (!Number.isFinite(lastAccessed) || lastAccessed <= 0) return Action.NONE;

  const idle = now - lastAccessed;
  const idleSinceInstall = now - Math.max(lastAccessed, installedAt);
  // Never unload mid-load: that is either a page still starting up or a reset in progress.
  const canUnload = !tab.discarded && tab.status !== "loading";

  if (tab.pinned) {
    // The extension reset this tab and it hasn't been visited since. Make sure
    // it ends up unloaded, and never reset it twice in one idle stretch (a home
    // page that redirects would otherwise be reloaded over and over).
    if (resetAt !== null && resetAt >= lastAccessed) {
      return canUnload ? Action.UNLOAD : Action.NONE;
    }
    if (
      home &&
      isDue(settings.resetPinnedAfterMinutes, idleSinceInstall) &&
      !isAtHome(tab.url, home)
    ) {
      return Action.RESET;
    }
  } else if (!tab.incognito && isDue(settings.archiveAfterMinutes, idleSinceInstall)) {
    if (isBlankUrl(tab.url)) return Action.CLOSE;
    if (isWebUrl(tab.url)) return Action.ARCHIVE;
    // Other pages (settings, local files, extension pages) can't be reopened
    // from the archive, so they are only unloaded.
  }

  if (canUnload && isDue(settings.unloadAfterMinutes, idle)) return Action.UNLOAD;
  return Action.NONE;
}
