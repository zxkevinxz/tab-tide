import { test } from "node:test";
import assert from "node:assert/strict";

import { INSTALLED_AT_KEY, SWEEP_ALARM, TabValue, createEngine } from "../extension/lib/engine.js";
import { createFakeBrowser } from "./fake-browser.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 17, 12);

const quietLogger = { warn() {}, error() {} };

function setup({ tabs, storage = {}, redirects, groups, browserName } = {}) {
  const fake = createFakeBrowser({
    tabs,
    redirects,
    groups,
    browserName,
    storage: { [INSTALLED_AT_KEY]: NOW - 30 * 24 * HOUR, ...storage },
  });
  const engine = createEngine(fake.browser, {
    now: () => NOW,
    logger: quietLogger,
    loadTimeoutMs: 200,
  });
  return { fake, engine };
}

const activeTab = { id: 1, active: true, url: "https://now.example.com/", lastAccessed: NOW };

test("a sweep archives old unpinned tabs and unloads idle ones", async () => {
  const { fake, engine } = setup({
    tabs: [
      activeTab,
      {
        id: 2,
        url: "https://old.example.com/article",
        title: "Old article",
        cookieStoreId: "firefox-container-1",
        lastAccessed: NOW - 13 * HOUR,
      },
      { id: 3, url: "https://idle.example.com/", lastAccessed: NOW - 2 * HOUR },
      { id: 4, url: "about:newtab", lastAccessed: NOW - 13 * HOUR },
      { id: 5, url: "https://song.example.com/", audible: true, lastAccessed: NOW - 13 * HOUR },
    ],
  });

  const result = await engine.sweep();

  assert.deepEqual(result, { unloaded: 1, reset: 0, archived: 1, closed: 1 });
  assert.ok(!fake.hasTab(2), "archived tab is closed");
  assert.ok(!fake.hasTab(4), "blank tab is closed");
  assert.ok(fake.tab(3).discarded, "idle tab is unloaded");
  assert.ok(fake.hasTab(5) && !fake.tab(5).discarded, "tab playing audio is untouched");
  assert.ok(!fake.tab(1).discarded, "active tab is untouched");

  assert.equal(fake.store.archive.length, 1);
  assert.equal(fake.store.archive[0].url, "https://old.example.com/article");
  assert.equal(fake.store.archive[0].title, "Old article");
  assert.equal(fake.store.archive[0].cookieStoreId, "firefox-container-1");
  assert.equal(fake.store.archive[0].archivedAt, NOW);
});

test("a tab is not closed if saving it to the archive fails", async () => {
  const { fake, engine } = setup({
    tabs: [activeTab, { id: 2, url: "https://old.example.com/", lastAccessed: NOW - 13 * HOUR }],
  });
  fake.state.failStorageWrites = true;

  await assert.rejects(engine.sweep());
  assert.ok(fake.hasTab(2));
});

test("right after install nothing is archived", async () => {
  const { fake, engine } = setup({
    tabs: [activeTab, { id: 2, url: "https://old.example.com/", lastAccessed: NOW - 30 * 24 * HOUR }],
    storage: { [INSTALLED_AT_KEY]: NOW - MINUTE },
  });
  await engine.sweep();
  assert.ok(fake.hasTab(2));
  assert.ok(fake.tab(2).discarded);
});

test("pinned tabs get their current page as home the first time they're seen", async () => {
  const { fake, engine } = setup({
    tabs: [
      activeTab,
      { id: 2, pinned: true, url: "https://mail.example.com/inbox", lastAccessed: NOW - MINUTE },
      { id: 3, pinned: true, url: "about:preferences", lastAccessed: NOW - MINUTE },
    ],
  });
  await engine.sweep();
  assert.deepEqual(fake.getValue(2, TabValue.HOME), { url: "https://mail.example.com/inbox" });
  assert.equal(fake.getValue(3, TabValue.HOME), undefined);
});

test("an idle pinned tab away from home is sent home and left unloaded", async () => {
  const { fake, engine } = setup({
    tabs: [
      activeTab,
      {
        id: 2,
        pinned: true,
        discarded: true,
        url: "https://mail.example.com/thread/9",
        lastAccessed: NOW - 13 * HOUR,
      },
    ],
    redirects: { "https://mail.example.com/": "https://mail.example.com/u/0/" },
  });
  fake.setValue(2, TabValue.HOME, { url: "https://mail.example.com/" });

  const result = await engine.sweep();

  assert.equal(result.reset, 1);
  assert.deepEqual(fake.calls.update, [[2, { url: "https://mail.example.com/" }]]);
  assert.equal(fake.tab(2).url, "https://mail.example.com/u/0/");
  assert.ok(fake.tab(2).discarded, "unloaded again after loading home");
  assert.equal(fake.getValue(2, TabValue.RESET_AT), NOW);
  assert.deepEqual(fake.getValue(2, TabValue.HOME), {
    url: "https://mail.example.com/",
    resolvedUrl: "https://mail.example.com/u/0/",
  });
  assert.equal(fake.listenerCount(), 0, "load listener is cleaned up");

  // The next sweep must not reload it again.
  await engine.sweep();
  assert.equal(fake.calls.update.length, 1);
});

test("a pinned tab Firefox won't unload (unsaved changes) is not reset", async () => {
  const { fake, engine } = setup({
    tabs: [
      activeTab,
      {
        id: 2,
        pinned: true,
        unsavedChanges: true,
        url: "https://docs.example.com/draft",
        lastAccessed: NOW - 13 * HOUR,
      },
    ],
  });
  fake.setValue(2, TabValue.HOME, { url: "https://docs.example.com/" });

  const result = await engine.sweep();

  assert.equal(result.reset, 0);
  assert.equal(fake.calls.update.length, 0);
  assert.equal(fake.tab(2).url, "https://docs.example.com/draft");
});

test("a home page that never finishes loading still ends with the tab unloaded", async () => {
  const { fake, engine } = setup({
    tabs: [
      activeTab,
      {
        id: 2,
        pinned: true,
        discarded: true,
        url: "https://app.example.com/somewhere",
        lastAccessed: NOW - 13 * HOUR,
      },
    ],
    // Sent off to another site (a sign-in page), so the wait times out.
    redirects: { "https://app.example.com/": "https://login.example.org/" },
  });
  fake.setValue(2, TabValue.HOME, { url: "https://app.example.com/" });

  await engine.sweep();

  assert.ok(fake.tab(2).discarded);
  assert.deepEqual(fake.getValue(2, TabValue.HOME), { url: "https://app.example.com/" });
  assert.equal(fake.listenerCount(), 0);
});

test("a reset that never arrives doesn't mistake the old page for home", async () => {
  const { fake, engine } = setup({
    tabs: [
      activeTab,
      {
        id: 2,
        pinned: true,
        discarded: true,
        url: "https://app.example.com/away",
        lastAccessed: NOW - 13 * HOUR,
      },
    ],
  });
  fake.setValue(2, TabValue.HOME, { url: "https://app.example.com/" });
  fake.state.blockedUrls.add("https://app.example.com/");

  await engine.sweep();

  assert.equal(fake.tab(2).url, "https://app.example.com/away");
  assert.deepEqual(fake.getValue(2, TabValue.HOME), { url: "https://app.example.com/" });
  assert.ok(fake.tab(2).discarded);
});

test("pinning a tab saves its page as home; unpinning forgets it", async () => {
  const { fake, engine } = setup({
    tabs: [activeTab, { id: 2, pinned: true, url: "https://a.example.com/", lastAccessed: NOW }],
  });

  await engine.onPinnedChanged(2, { pinned: true }, fake.tab(2));
  assert.deepEqual(fake.getValue(2, TabValue.HOME), { url: "https://a.example.com/" });

  // Re-pinned during session restore: the saved home stays.
  fake.tab(2).url = "https://a.example.com/elsewhere";
  await engine.onPinnedChanged(2, { pinned: true }, fake.tab(2));
  assert.deepEqual(fake.getValue(2, TabValue.HOME), { url: "https://a.example.com/" });

  await engine.onPinnedChanged(2, { pinned: false }, fake.tab(2));
  assert.equal(fake.getValue(2, TabValue.HOME), undefined);

  // An unloaded tab being pinned is session restore, not a person pinning it.
  fake.tab(2).discarded = true;
  await engine.onPinnedChanged(2, { pinned: true }, fake.tab(2));
  assert.equal(fake.getValue(2, TabValue.HOME), undefined);
});

test("unload now skips the active tab, its split view, and tabs playing audio", async () => {
  const { fake, engine } = setup({
    groups: { 4: { title: "" } },
    tabs: [
      { ...activeTab, groupId: 4 },
      { id: 2, groupId: 4, url: "https://split.example.com/", lastAccessed: NOW - HOUR },
      { id: 3, audible: true, url: "https://music.example.com/", lastAccessed: NOW - HOUR },
      { id: 4, url: "https://a.example.com/", lastAccessed: NOW - MINUTE },
      { id: 5, pinned: true, url: "https://b.example.com/", lastAccessed: NOW - MINUTE },
      { id: 6, unsavedChanges: true, url: "https://c.example.com/", lastAccessed: NOW - MINUTE },
    ],
  });

  const response = await engine.onMessage({ type: "unloadBackgroundTabs" });

  assert.deepEqual(response, { ok: true, unloaded: 2 });
  assert.ok(!fake.tab(2).discarded);
  assert.ok(!fake.tab(3).discarded);
  assert.ok(fake.tab(4).discarded);
  assert.ok(fake.tab(5).discarded);
  assert.ok(!fake.tab(6).discarded);
});

test("a named Zen folder is not a split view: its other tabs still unload", async () => {
  const tabs = [
    { ...activeTab, pinned: true, groupId: 8 },
    { id: 2, pinned: true, groupId: 8, url: "https://folder.example.com/", lastAccessed: NOW - 2 * HOUR },
  ];
  const { fake, engine } = setup({ tabs, groups: { 8: { title: "Work" } } });
  await engine.sweep();
  assert.ok(fake.tab(2).discarded);
});

test("in Firefox, split views are found by splitViewId and untitled groups are plain groups", async () => {
  const tabs = [
    { ...activeTab, groupId: 8, splitViewId: 2 },
    { id: 2, groupId: 8, splitViewId: 2, url: "https://pane.example.com/", lastAccessed: NOW - 2 * HOUR },
    { id: 3, groupId: 8, url: "https://grouped.example.com/", lastAccessed: NOW - 2 * HOUR },
  ];
  const { fake, engine } = setup({ tabs, groups: { 8: { title: "" } }, browserName: "Firefox" });
  await engine.sweep();
  assert.ok(!fake.tab(2).discarded, "the other side of the split view stays loaded");
  assert.ok(fake.tab(3).discarded, "a tab that's only in the same group unloads");
});

test("if the browser can't be identified, Zen's split view rule still applies", async () => {
  const tabs = [
    { ...activeTab, groupId: 8 },
    { id: 2, groupId: 8, url: "https://pane.example.com/", lastAccessed: NOW - 2 * HOUR },
  ];
  const { fake, engine } = setup({ tabs, groups: { 8: { title: "" } }, browserName: null });
  await engine.sweep();
  assert.ok(!fake.tab(2).discarded);
});

test("if a group can't be looked up, its tabs are treated as a split view", async () => {
  const tabs = [
    { ...activeTab, groupId: 8 },
    { id: 2, groupId: 8, url: "https://pane.example.com/", lastAccessed: NOW - 13 * HOUR },
  ];
  for (const groups of [null, {}]) {
    const { fake, engine } = setup({ tabs, groups });
    await engine.sweep();
    assert.ok(fake.hasTab(2) && !fake.tab(2).discarded, `groups: ${JSON.stringify(groups)}`);
  }
});

test("restoring an archived tab reopens it in its container and removes it from the archive", async () => {
  const entry = {
    id: "e1",
    url: "https://a.example.com/",
    title: "A",
    archivedAt: NOW,
    cookieStoreId: "firefox-container-3",
  };
  const { fake, engine } = setup({ tabs: [activeTab], storage: { archive: [entry] } });

  const response = await engine.onMessage({ type: "restoreArchived", id: "e1" });

  assert.equal(response.ok, true);
  assert.deepEqual(fake.calls.create, [
    { url: "https://a.example.com/", active: true, cookieStoreId: "firefox-container-3" },
  ]);
  assert.deepEqual(fake.store.archive, []);
});

test("restoring falls back to no container if the container is gone", async () => {
  const entry = {
    id: "e1",
    url: "https://a.example.com/",
    title: "A",
    archivedAt: NOW,
    cookieStoreId: "firefox-container-9",
  };
  const { fake, engine } = setup({ tabs: [activeTab], storage: { archive: [entry] } });
  fake.state.missingContainers.add("firefox-container-9");

  const response = await engine.onMessage({ type: "restoreArchived", id: "e1" });

  assert.equal(response.ok, true);
  assert.equal(fake.calls.create.length, 2);
  assert.deepEqual(fake.calls.create[1], { url: "https://a.example.com/", active: true });
});

test("popup actions on pinned tabs", async () => {
  const { fake, engine } = setup({
    tabs: [{ id: 1, active: true, pinned: true, url: "https://a.example.com/x", lastAccessed: NOW }],
  });
  fake.setValue(1, TabValue.HOME, { url: "https://a.example.com/" });
  fake.setValue(1, TabValue.RESET_AT, NOW - HOUR);

  const info = await engine.onMessage({ type: "getTabInfo", tabId: 1 });
  assert.deepEqual(info, {
    ok: true,
    pinned: true,
    url: "https://a.example.com/x",
    home: { url: "https://a.example.com/" },
  });

  await engine.onMessage({ type: "goHome", tabId: 1 });
  assert.deepEqual(fake.calls.update.at(-1), [1, { url: "https://a.example.com/" }]);

  fake.tab(1).url = "https://a.example.com/new-home";
  const set = await engine.onMessage({ type: "setHome", tabId: 1 });
  assert.equal(set.ok, true);
  assert.deepEqual(fake.getValue(1, TabValue.HOME), { url: "https://a.example.com/new-home" });
  assert.equal(fake.getValue(1, TabValue.RESET_AT), undefined);
});

test("messages report errors and ignore unknown types", async () => {
  const { engine } = setup({ tabs: [activeTab] });
  assert.equal(engine.onMessage({ type: "somethingElse" }), undefined);
  assert.equal(engine.onMessage({ type: "toString" }), undefined);
  assert.equal(engine.onMessage(null), undefined);
  const response = await engine.onMessage({ type: "setHome", tabId: 1 });
  assert.deepEqual(response, { ok: false, error: "Only pinned tabs have a home page." });
});

test("overlapping sweeps share one run", async () => {
  const { engine } = setup({ tabs: [activeTab] });
  const first = engine.sweep();
  assert.equal(engine.sweep(), first);
  await first;
  assert.notEqual(engine.sweep(), first);
});

test("the alarm is only created when missing, so its countdown isn't restarted", async () => {
  const { fake, engine } = setup({ tabs: [activeTab] });
  await engine.ensureAlarm();
  await engine.ensureAlarm();
  assert.deepEqual(fake.calls.alarmsCreate, [[SWEEP_ALARM, { periodInMinutes: 1 }]]);
});

test("installing records the install time and runs a first sweep", async () => {
  const { fake, engine } = setup({
    tabs: [activeTab, { id: 2, url: "https://old.example.com/", lastAccessed: NOW - 30 * 24 * HOUR }],
  });
  await engine.onInstalled({ reason: "install" });
  assert.equal(fake.store[INSTALLED_AT_KEY], NOW);
  assert.ok(fake.hasTab(2), "not archived right after install");
  assert.ok(fake.tab(2).discarded, "but unloaded");
});
