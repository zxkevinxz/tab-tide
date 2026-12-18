import { test } from "node:test";
import assert from "node:assert/strict";

import {
  Action,
  activeGroups,
  activeSplitViewKeys,
  decideAction,
  groupKey,
  protectionReason,
  splitViewKey,
} from "../extension/lib/policy.js";
import { DEFAULT_SETTINGS } from "../extension/lib/settings.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 17, 12);
const LONG_AGO = NOW - 365 * 24 * HOUR;

const settings = { ...DEFAULT_SETTINGS, excludedHosts: ["music.example.com"] };

function tab(overrides = {}) {
  return {
    id: 1,
    windowId: 1,
    active: false,
    pinned: false,
    discarded: false,
    audible: false,
    status: "complete",
    groupId: -1,
    url: "https://example.com/page",
    lastAccessed: NOW - 5 * MINUTE,
    ...overrides,
  };
}

function decide(t, extra = {}) {
  return decideAction(t, { now: NOW, settings, installedAt: LONG_AGO, ...extra });
}

test("recently used tabs are left alone", () => {
  assert.equal(decide(tab()), Action.NONE);
  assert.equal(decide(tab({ pinned: true }), { home: { url: "https://other.com/" } }), Action.NONE);
});

test("unpinned tabs unload after the unload time and archive after the archive time", () => {
  assert.equal(decide(tab({ lastAccessed: NOW - 59 * MINUTE })), Action.NONE);
  assert.equal(decide(tab({ lastAccessed: NOW - 60 * MINUTE })), Action.UNLOAD);
  assert.equal(decide(tab({ lastAccessed: NOW - 11 * HOUR })), Action.UNLOAD);
  assert.equal(decide(tab({ lastAccessed: NOW - 12 * HOUR })), Action.ARCHIVE);
  assert.equal(decide(tab({ lastAccessed: NOW - 12 * HOUR, discarded: true })), Action.ARCHIVE);
});

test("already unloaded or still loading tabs are not unloaded again", () => {
  assert.equal(decide(tab({ lastAccessed: NOW - 2 * HOUR, discarded: true })), Action.NONE);
  assert.equal(decide(tab({ lastAccessed: NOW - 2 * HOUR, status: "loading" })), Action.NONE);
});

test("protected tabs are never touched, however old", () => {
  const old = { lastAccessed: NOW - 30 * 24 * HOUR };
  assert.equal(decide(tab({ ...old, active: true })), Action.NONE);
  assert.equal(decide(tab({ ...old, audible: true })), Action.NONE);
  assert.equal(decide(tab({ ...old, attention: true })), Action.NONE);
  assert.equal(decide(tab({ ...old, sharingState: { camera: true } })), Action.NONE);
  assert.equal(decide(tab({ ...old, sharingState: { screen: "Window" } })), Action.NONE);
  assert.equal(decide(tab({ ...old, url: "https://music.example.com/x" })), Action.NONE);
  assert.equal(decide(tab({ ...old, url: "https://a.music.example.com/x" })), Action.NONE);
  // A different site that merely ends with the same letters is not excluded.
  assert.equal(decide(tab({ ...old, url: "https://notmusic.example.com.evil.io/" })), Action.ARCHIVE);
});

test("sharing state with nothing shared does not protect a tab", () => {
  const t = tab({ lastAccessed: NOW - 2 * HOUR, sharingState: { camera: false, microphone: false } });
  assert.equal(decide(t), Action.UNLOAD);
});

test("tabs in the split view on screen are protected", () => {
  const visible = tab({ id: 1, active: true, groupId: 7 });
  const otherPane = tab({ id: 2, groupId: 7, lastAccessed: NOW - 30 * 24 * HOUR });
  const otherWindow = tab({ id: 3, windowId: 2, groupId: 7, lastAccessed: NOW - 2 * HOUR });
  assert.deepEqual(activeGroups([visible, otherPane, otherWindow]), [{ windowId: 1, groupId: 7 }]);
  const splitViews = new Set([groupKey(1, 7)]);
  assert.equal(protectionReason(otherPane, settings, splitViews), "in the split view on screen");
  assert.equal(decide(otherPane, { splitViews }), Action.NONE);
  assert.equal(decide(otherWindow, { splitViews }), Action.UNLOAD);
  // A group that isn't a split view on screen gives no protection.
  assert.equal(decide(otherPane, { splitViews: new Set() }), Action.ARCHIVE);
});

test("Firefox's own split views (splitViewId) are protected", () => {
  const visible = tab({ id: 1, active: true, splitViewId: 3 });
  const otherPane = tab({ id: 2, splitViewId: 3, lastAccessed: NOW - 30 * 24 * HOUR });
  const elsewhere = tab({ id: 3, splitViewId: 5, lastAccessed: NOW - 2 * HOUR });
  const none = tab({ id: 4, splitViewId: -1, lastAccessed: NOW - 2 * HOUR });
  const splitViews = activeSplitViewKeys([visible, otherPane, elsewhere, none]);
  assert.deepEqual([...splitViews], [splitViewKey(1, 3)]);
  assert.equal(decide(otherPane, { splitViews }), Action.NONE);
  assert.equal(decide(elsewhere, { splitViews }), Action.UNLOAD);
  assert.equal(decide(none, { splitViews }), Action.UNLOAD);
});

test("idle blank tabs are closed, special pages are only unloaded", () => {
  const old = { lastAccessed: NOW - 13 * HOUR };
  assert.equal(decide(tab({ ...old, url: "about:newtab" })), Action.CLOSE);
  assert.equal(decide(tab({ ...old, url: "about:blank" })), Action.CLOSE);
  assert.equal(decide(tab({ ...old, url: "about:preferences" })), Action.UNLOAD);
  assert.equal(decide(tab({ ...old, url: "file:///tmp/a.html", discarded: true })), Action.NONE);
});

test("private tabs are unloaded but never archived", () => {
  assert.equal(decide(tab({ incognito: true, lastAccessed: NOW - 13 * HOUR })), Action.UNLOAD);
});

test("a fresh install waits before archiving or resetting, but still unloads", () => {
  const justInstalled = { installedAt: NOW - HOUR };
  assert.equal(decide(tab({ lastAccessed: NOW - 30 * 24 * HOUR }), justInstalled), Action.UNLOAD);
  const pinned = tab({ pinned: true, lastAccessed: NOW - 30 * 24 * HOUR, discarded: true });
  assert.equal(decide(pinned, { ...justInstalled, home: { url: "https://home.com/" } }), Action.NONE);
  assert.equal(
    decide(tab({ lastAccessed: NOW - 30 * 24 * HOUR }), { installedAt: NOW - 12 * HOUR }),
    Action.ARCHIVE,
  );
});

test("pinned tabs are never archived", () => {
  const t = tab({ pinned: true, lastAccessed: NOW - 30 * 24 * HOUR, discarded: true });
  assert.equal(decide(t, { home: { url: t.url } }), Action.NONE);
  assert.equal(decide({ ...t, discarded: false }, { home: { url: t.url } }), Action.UNLOAD);
});

test("pinned tabs away from home are reset once idle long enough", () => {
  const home = { url: "https://mail.example.com/inbox" };
  const away = tab({ pinned: true, url: "https://mail.example.com/thread/42" });
  assert.equal(decide({ ...away, lastAccessed: NOW - 2 * HOUR }, { home }), Action.UNLOAD);
  assert.equal(decide({ ...away, lastAccessed: NOW - 12 * HOUR }, { home }), Action.RESET);
  assert.equal(
    decide({ ...away, lastAccessed: NOW - 12 * HOUR, discarded: true }, { home }),
    Action.RESET,
  );
});

test("a pinned tab on its home page (ignoring #fragments) is only unloaded", () => {
  const home = { url: "https://mail.example.com/inbox" };
  const t = tab({ pinned: true, lastAccessed: NOW - 13 * HOUR, url: `${home.url}#unread` });
  assert.equal(decide(t, { home }), Action.UNLOAD);
});

test("a pinned tab on the page its home redirects to counts as home", () => {
  const home = { url: "https://mail.example.com/", resolvedUrl: "https://mail.example.com/u/0/" };
  const t = tab({ pinned: true, lastAccessed: NOW - 13 * HOUR, url: "https://mail.example.com/u/0/" });
  assert.equal(decide(t, { home }), Action.UNLOAD);
});

test("a pinned tab is reset at most once per idle stretch", () => {
  const home = { url: "https://example.com/" };
  const lastAccessed = NOW - 20 * HOUR;
  const t = tab({ pinned: true, lastAccessed, url: "https://example.com/elsewhere" });
  // Reset after the last visit: no second reset, just make sure it ends up unloaded.
  assert.equal(decide(t, { home, resetAt: NOW - 5 * HOUR }), Action.UNLOAD);
  assert.equal(decide({ ...t, discarded: true }, { home, resetAt: NOW - 5 * HOUR }), Action.NONE);
  // Visited again since that reset: eligible again.
  assert.equal(decide(t, { home, resetAt: lastAccessed - HOUR }), Action.RESET);
});

test("pinned tabs without a home page are only unloaded", () => {
  const t = tab({ pinned: true, lastAccessed: NOW - 13 * HOUR });
  assert.equal(decide(t, { home: null }), Action.UNLOAD);
});

test("0 turns each behaviour off", () => {
  const off = { ...settings, unloadAfterMinutes: 0, archiveAfterMinutes: 0, resetPinnedAfterMinutes: 0 };
  const old = NOW - 30 * 24 * HOUR;
  assert.equal(decideAction(tab({ lastAccessed: old }), { now: NOW, settings: off }), Action.NONE);
  const pinned = tab({ pinned: true, lastAccessed: old, url: "https://example.com/away" });
  assert.equal(
    decideAction(pinned, { now: NOW, settings: off, home: { url: "https://example.com/" } }),
    Action.NONE,
  );
});

test("tabs without a usable lastAccessed are left alone", () => {
  assert.equal(decide(tab({ lastAccessed: undefined })), Action.NONE);
  assert.equal(decide(tab({ lastAccessed: 0 })), Action.NONE);
  // Clock moved backwards: the tab looks used in the future, so it isn't idle.
  assert.equal(decide(tab({ lastAccessed: NOW + HOUR })), Action.NONE);
});
