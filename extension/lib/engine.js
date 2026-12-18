// Everything the background script does, written against an injected `browser`
// object so tests can run it against a fake one.

import {
  Action,
  activeGroups,
  activeSplitViewKeys,
  decideAction,
  groupKey,
  isAtHome,
  protectionReason,
} from "./policy.js";
import { loadSettings } from "./settings.js";
import {
  ARCHIVE_KEY,
  addEntries,
  entryFromTab,
  normalizeArchive,
  removeEntry,
} from "./archive.js";
import { isWebUrl, sameOrigin, sameUrl } from "./urls.js";

export const SWEEP_ALARM = "sweep";
export const SWEEP_PERIOD_MINUTES = 1;
export const INSTALLED_AT_KEY = "installedAt";
export const UNLOAD_COMMAND = "unload-background-tabs";

// Per-tab values, saved with the session so they survive restarts.
export const TabValue = Object.freeze({
  // { url, resolvedUrl? }: the page a pinned tab goes back to.
  HOME: "home",
  // When the extension last sent the tab home.
  RESET_AT: "resetAt",
});

const RESET_LOAD_TIMEOUT_MS = 30_000;
const PARALLEL_RESETS = 3;

function isHomeValue(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isWebUrl(value.url) &&
    (value.resolvedUrl === undefined || isWebUrl(value.resolvedUrl))
  );
}

function isUsableTabId(id) {
  return Number.isInteger(id) && id >= 0;
}

export function createEngine(
  browser,
  { now = () => Date.now(), logger = console, loadTimeoutMs = RESET_LOAD_TIMEOUT_MS } = {},
) {
  const resettingTabs = new Set();
  let runningSweep = null;
  let archiveWrites = Promise.resolve();

  // ---- Pinned tab home pages ------------------------------------------------

  async function getHome(tabId) {
    try {
      const value = await browser.sessions.getTabValue(tabId, TabValue.HOME);
      return isHomeValue(value) ? value : null;
    } catch {
      return null;
    }
  }

  async function getResetAt(tabId) {
    try {
      const value = await browser.sessions.getTabValue(tabId, TabValue.RESET_AT);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  async function setHome(tabId, home) {
    await browser.sessions.setTabValue(tabId, TabValue.HOME, home);
    await browser.sessions.removeTabValue(tabId, TabValue.RESET_AT);
  }

  // Pinned tabs the extension hasn't seen before (pinned before it was
  // installed) take the page they're on now as their home.
  async function ensureHome(tab) {
    const existing = await getHome(tab.id);
    if (existing || !isWebUrl(tab.url)) return existing;
    const home = { url: tab.url };
    await browser.sessions.setTabValue(tab.id, TabValue.HOME, home);
    return home;
  }

  async function onPinnedChanged(tabId, changeInfo, tab) {
    try {
      if (changeInfo.pinned === true) {
        // Session restore re-pins tabs at startup, unloaded and with their home
        // already saved. Only a tab pinned just now takes its current page.
        if (tab.discarded || !isWebUrl(tab.url)) return;
        if (!(await getHome(tabId))) {
          await browser.sessions.setTabValue(tabId, TabValue.HOME, { url: tab.url });
        }
      } else if (changeInfo.pinned === false) {
        await browser.sessions.removeTabValue(tabId, TabValue.HOME);
        await browser.sessions.removeTabValue(tabId, TabValue.RESET_AT);
      }
    } catch (error) {
      logger.warn("Tab Tide: could not update pinned tab", tabId, error);
    }
  }

  // ---- Archive ----------------------------------------------------------------

  async function readArchive() {
    const stored = await browser.storage.local.get(ARCHIVE_KEY);
    return normalizeArchive(stored[ARCHIVE_KEY]);
  }

  // All archive writes run one at a time, so two never overwrite each other.
  function updateArchive(change) {
    const write = archiveWrites.then(async () => {
      const next = change(await readArchive());
      await browser.storage.local.set({ [ARCHIVE_KEY]: next });
      return next;
    });
    archiveWrites = write.catch(() => {});
    return write;
  }

  async function restoreArchived(id) {
    const entry = (await readArchive()).find((item) => item.id === id);
    if (!entry) throw new Error("That tab is no longer in the archive.");
    let tab;
    try {
      tab = await browser.tabs.create({
        url: entry.url,
        active: true,
        ...(entry.cookieStoreId ? { cookieStoreId: entry.cookieStoreId } : {}),
      });
    } catch (error) {
      // The container it came from may have been deleted since.
      if (!entry.cookieStoreId) throw error;
      tab = await browser.tabs.create({ url: entry.url, active: true });
    }
    await updateArchive((list) => removeEntry(list, id));
    return { tabId: tab.id };
  }

  // ---- Split views -----------------------------------------------------------------

  // Zen reports its name as "Firefox" but adds a `zen` field. Zen's tab-group
  // rule below applies everywhere except plain Firefox, and also if the browser
  // can't say what it is. At worst that spares a few extra tabs.
  let runningInZen;
  function isZen() {
    runningInZen ??= Promise.resolve()
      .then(() => browser.runtime.getBrowserInfo())
      .then(
        (info) => Boolean(info?.zen) || !/firefox/i.test(info?.name ?? ""),
        () => true,
      );
    return runningInZen;
  }

  // Zen makes split views from untitled tab groups, while its folders always
  // have a name. If a group can't be looked up it is treated as a split view:
  // wrongly sparing a tab costs nothing, unloading a split view on screen does.
  async function isNamedFolder(groupId) {
    try {
      const group = await browser.tabGroups.get(groupId);
      return typeof group?.title === "string" && group.title.trim() !== "";
    } catch {
      return false;
    }
  }

  // Keys of the split views on screen, for protectionReason(). Firefox marks
  // its own split views with splitViewId. In Zen, an untitled group holding the
  // active tab is a split view; in Firefox it's just a tab group.
  async function splitViewsOnScreen(tabs) {
    const keys = activeSplitViewKeys(tabs);
    if (await isZen()) {
      for (const { windowId, groupId } of activeGroups(tabs)) {
        if (!(await isNamedFolder(groupId))) keys.add(groupKey(windowId, groupId));
      }
    }
    return keys;
  }

  // ---- Tab operations -----------------------------------------------------------

  async function discardQuietly(tabId) {
    try {
      await browser.tabs.discard(tabId);
    } catch (error) {
      logger.warn("Tab Tide: could not unload tab", tabId, error);
    }
  }

  async function removeQuietly(tabId) {
    try {
      await browser.tabs.remove(tabId);
      return true;
    } catch (error) {
      logger.warn("Tab Tide: could not close tab", tabId, error);
      return false;
    }
  }

  // Fresh state for a tab about to be closed, or null if it's gone, was
  // switched to, or was pinned since the sweep looked at it.
  async function stillClosable(tabId) {
    try {
      const tab = await browser.tabs.get(tabId);
      return tab.active || tab.pinned ? null : tab;
    } catch {
      return null;
    }
  }

  async function archiveAndClose(archiveIds, closeIds, timestamp) {
    const toArchive = (await Promise.all(archiveIds.map(stillClosable))).filter(
      (tab) => tab && isWebUrl(tab.url),
    );
    const toClose = (await Promise.all(closeIds.map(stillClosable))).filter(Boolean);

    // Save first: a tab is never closed unless it made it into the archive.
    if (toArchive.length > 0) {
      const entries = toArchive.map((tab) => entryFromTab(tab, timestamp));
      await updateArchive((list) => addEntries(list, entries));
    }
    const removed = await Promise.all(
      [...toArchive, ...toClose].map((tab) => removeQuietly(tab.id)),
    );
    const archivedCount = removed.slice(0, toArchive.length).filter(Boolean).length;
    return { archived: archivedCount, closed: removed.length - archivedCount };
  }

  function waitForLoad(tabId, isDone) {
    return new Promise((resolve) => {
      let timer;
      const listener = (id, _changeInfo, tab) => {
        if (id === tabId && tab.status === "complete" && isDone(tab)) finish(tab);
      };
      const finish = (tab) => {
        clearTimeout(timer);
        browser.tabs.onUpdated.removeListener(listener);
        resolve(tab);
      };
      browser.tabs.onUpdated.addListener(listener, { tabId, properties: ["status"] });
      timer = setTimeout(() => finish(null), loadTimeoutMs);
    });
  }

  // Sends an idle pinned tab back to its home page and leaves it unloaded, so
  // the sidebar shows the home page and clicking it loads a fresh copy.
  async function resetPinnedTab(tabId, home) {
    if (resettingTabs.has(tabId)) return false;
    resettingTabs.add(tabId);
    try {
      let tab = await browser.tabs.get(tabId);
      if (!tab.pinned || tab.active) return false;
      if (!tab.discarded) {
        // Firefox won't unload a page that has unsaved changes. Resetting only
        // tabs it agreed to unload means a reset never throws work away.
        await browser.tabs.discard(tabId);
        tab = await browser.tabs.get(tabId);
        if (!tab.discarded || tab.active) return false;
      }

      const previousUrl = tab.url;
      await browser.sessions.setTabValue(tabId, TabValue.RESET_AT, now());
      const loaded = waitForLoad(
        tabId,
        (current) =>
          isAtHome(current.url, home) ||
          (sameOrigin(current.url, home.url) && !sameUrl(current.url, previousUrl)),
      );
      await browser.tabs.update(tabId, { url: home.url });
      // null if it timed out, e.g. the home page sent it to another site's sign-in page.
      const landed = await loaded;

      // Remember where the home page redirects to (say / to /inbox), so the tab
      // counts as home next time and isn't reset again for nothing. Only a
      // confirmed landing counts, never the page the tab was on before.
      if (landed && !isAtHome(landed.url, home)) {
        await browser.sessions.setTabValue(tabId, TabValue.HOME, {
          url: home.url,
          resolvedUrl: landed.url,
        });
      }
      const after = await browser.tabs.get(tabId);
      if (!after.active) await discardQuietly(tabId);
      return true;
    } catch (error) {
      logger.warn("Tab Tide: could not reset pinned tab", tabId, error);
      return false;
    } finally {
      resettingTabs.delete(tabId);
    }
  }

  async function goHome(tabId) {
    const home = await getHome(tabId);
    if (!home) throw new Error("This tab has no home page yet.");
    await browser.tabs.update(tabId, { url: home.url });
    return { url: home.url };
  }

  async function makeCurrentPageHome(tabId) {
    const tab = await browser.tabs.get(tabId);
    if (!tab.pinned) throw new Error("Only pinned tabs have a home page.");
    if (!isWebUrl(tab.url)) throw new Error("Only web pages can be a home page.");
    await setHome(tabId, { url: tab.url });
    return { url: tab.url };
  }

  async function unloadBackgroundTabs() {
    const [settings, tabs] = await Promise.all([
      loadSettings(browser.storage.local),
      browser.tabs.query({}),
    ]);
    const splitViews = await splitViewsOnScreen(tabs);
    const targets = tabs.filter(
      (tab) =>
        isUsableTabId(tab.id) &&
        !tab.discarded &&
        !resettingTabs.has(tab.id) &&
        !protectionReason(tab, settings, splitViews),
    );
    await Promise.all(targets.map((tab) => discardQuietly(tab.id)));
    // Firefox quietly skips pages with unsaved changes, so count what actually unloaded.
    const discarded = new Set((await browser.tabs.query({ discarded: true })).map((tab) => tab.id));
    return targets.filter((tab) => discarded.has(tab.id)).length;
  }

  // ---- The periodic sweep ---------------------------------------------------------

  async function getInstalledAt() {
    const stored = await browser.storage.local.get(INSTALLED_AT_KEY);
    const value = stored[INSTALLED_AT_KEY];
    if (Number.isFinite(value)) return value;
    const timestamp = now();
    await browser.storage.local.set({ [INSTALLED_AT_KEY]: timestamp });
    return timestamp;
  }

  async function runSweep() {
    const [settings, installedAt, tabs] = await Promise.all([
      loadSettings(browser.storage.local),
      getInstalledAt(),
      browser.tabs.query({}),
    ]);
    const timestamp = now();
    const splitViews = await splitViewsOnScreen(tabs);
    const plan = { unload: [], reset: [], archive: [], close: [] };

    for (const tab of tabs) {
      if (!isUsableTabId(tab.id) || resettingTabs.has(tab.id)) continue;
      try {
        const home = tab.pinned ? await ensureHome(tab) : null;
        const resetAt = tab.pinned ? await getResetAt(tab.id) : null;
        const action = decideAction(tab, {
          now: timestamp,
          settings,
          installedAt,
          splitViews,
          home,
          resetAt,
        });
        if (action === Action.UNLOAD) plan.unload.push(tab.id);
        else if (action === Action.RESET) plan.reset.push({ tabId: tab.id, home });
        else if (action === Action.ARCHIVE) plan.archive.push(tab.id);
        else if (action === Action.CLOSE) plan.close.push(tab.id);
      } catch (error) {
        logger.warn("Tab Tide: skipped tab", tab.id, error);
      }
    }

    const { archived, closed } = await archiveAndClose(plan.archive, plan.close, timestamp);
    await Promise.all(plan.unload.map(discardQuietly));

    // Each reset loads a page in the background, so only a few run at once.
    let reset = 0;
    for (let i = 0; i < plan.reset.length; i += PARALLEL_RESETS) {
      const batch = plan.reset.slice(i, i + PARALLEL_RESETS);
      const results = await Promise.all(
        batch.map(({ tabId, home }) => resetPinnedTab(tabId, home)),
      );
      reset += results.filter(Boolean).length;
    }

    return { unloaded: plan.unload.length, reset, archived, closed };
  }

  // One sweep at a time: a call made while one is running gets that one's result.
  function sweep() {
    runningSweep ??= runSweep().finally(() => {
      runningSweep = null;
    });
    return runningSweep;
  }

  // ---- Lifecycle and messages -------------------------------------------------------

  async function ensureAlarm() {
    // Re-creating an alarm restarts its countdown, so only create it when missing.
    const existing = await browser.alarms.get(SWEEP_ALARM);
    if (!existing) {
      await browser.alarms.create(SWEEP_ALARM, { periodInMinutes: SWEEP_PERIOD_MINUTES });
    }
  }

  async function onInstalled(details) {
    if (details?.reason === "install") {
      await browser.storage.local.set({ [INSTALLED_AT_KEY]: now() });
    }
    await ensureAlarm();
    await sweep();
  }

  const handlers = {
    async getTabInfo({ tabId }) {
      const tab = await browser.tabs.get(tabId);
      return {
        pinned: tab.pinned,
        url: tab.url,
        home: tab.pinned ? await getHome(tabId) : null,
      };
    },
    setHome: ({ tabId }) => makeCurrentPageHome(tabId),
    goHome: ({ tabId }) => goHome(tabId),
    async unloadBackgroundTabs() {
      return { unloaded: await unloadBackgroundTabs() };
    },
    restoreArchived: ({ id }) => restoreArchived(id),
    async removeArchived({ id }) {
      await updateArchive((list) => removeEntry(list, id));
      return {};
    },
    async clearArchive() {
      await updateArchive(() => []);
      return {};
    },
  };

  // Answers { ok: true, ...result } or { ok: false, error }. Returns undefined
  // for messages it doesn't handle, which leaves them to any other listener.
  function onMessage(message) {
    const handler = message && Object.hasOwn(handlers, message.type) ? handlers[message.type] : null;
    if (!handler) return undefined;
    return Promise.resolve()
      .then(() => handler(message))
      .then(
        (result) => ({ ok: true, ...result }),
        (error) => ({ ok: false, error: error?.message ?? String(error) }),
      );
  }

  async function onCommand(command) {
    if (command === UNLOAD_COMMAND) await unloadBackgroundTabs();
  }

  return {
    sweep,
    ensureAlarm,
    onInstalled,
    onPinnedChanged,
    onMessage,
    onCommand,
    unloadBackgroundTabs,
    resetPinnedTab,
  };
}
