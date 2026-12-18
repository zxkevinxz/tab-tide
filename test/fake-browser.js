// A small in-memory stand-in for the parts of the WebExtension API the engine uses.

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

const TAB_DEFAULTS = {
  windowId: 1,
  active: false,
  pinned: false,
  discarded: false,
  audible: false,
  attention: false,
  incognito: false,
  hidden: false,
  status: "complete",
  groupId: -1,
  title: "",
  cookieStoreId: "firefox-default",
};

export function createFakeBrowser({
  tabs = [],
  storage = {},
  redirects = {},
  groups = {},
  browserName = "Zen",
} = {}) {
  const tabMap = new Map(tabs.map((tab) => [tab.id, { ...TAB_DEFAULTS, ...tab }]));
  const tabValues = new Map();
  const store = clone(storage);
  const alarms = new Map();
  const listeners = [];
  const calls = { discard: [], remove: [], update: [], create: [], alarmsCreate: [] };
  const state = { failStorageWrites: false, missingContainers: new Set(), blockedUrls: new Set() };
  let nextTabId = 1000;

  function requireTab(id) {
    const tab = tabMap.get(id);
    if (!tab) throw new Error(`Invalid tab ID: ${id}`);
    return tab;
  }

  function emitUpdated(id, changeInfo) {
    const tab = tabMap.get(id);
    for (const { fn, filter } of [...listeners]) {
      if (filter?.tabId !== undefined && filter.tabId !== id) continue;
      if (filter?.properties && !filter.properties.some((key) => key in changeInfo)) continue;
      fn(id, changeInfo, clone(tab));
    }
  }

  const browser = {
    runtime: {
      // Matches what each browser really returns. browserName: null makes it fail.
      async getBrowserInfo() {
        if (browserName === null) throw new Error("getBrowserInfo is not available");
        const info = { name: browserName, vendor: "Mozilla", version: "162.0", buildID: "0" };
        // Zen calls itself Firefox here and adds its own version under `zen`.
        if (browserName === "Zen") return { ...info, name: "Firefox", zen: { version: "1.26b" } };
        return info;
      },
    },
    tabs: {
      async query(filter = {}) {
        return [...tabMap.values()]
          .filter((tab) => Object.entries(filter).every(([key, value]) => tab[key] === value))
          .map(clone);
      },
      async get(id) {
        return clone(requireTab(id));
      },
      async discard(id) {
        calls.discard.push(id);
        const tab = requireTab(id);
        // Firefox silently refuses the active tab and pages with unsaved changes.
        if (tab.active || tab.unsavedChanges) return;
        tab.discarded = true;
      },
      async remove(id) {
        calls.remove.push(id);
        requireTab(id);
        tabMap.delete(id);
        tabValues.delete(id);
      },
      async update(id, properties) {
        calls.update.push([id, properties]);
        const tab = requireTab(id);
        if (properties.url) {
          const previousUrl = tab.url;
          tab.discarded = false;
          tab.status = "loading";
          emitUpdated(id, { status: "loading" });
          setTimeout(() => {
            if (!tabMap.has(id)) return;
            // state.blockedUrls: the navigation never happens and the old page comes back.
            tab.url = state.blockedUrls.has(properties.url)
              ? previousUrl
              : (redirects[properties.url] ?? properties.url);
            tab.status = "complete";
            emitUpdated(id, { status: "complete" });
          }, 5);
        }
        return clone(tab);
      },
      async create(properties) {
        calls.create.push(properties);
        if (properties.cookieStoreId && state.missingContainers.has(properties.cookieStoreId)) {
          throw new Error(`No cookie store exists with ID ${properties.cookieStoreId}`);
        }
        const tab = {
          ...TAB_DEFAULTS,
          id: nextTabId++,
          url: properties.url,
          active: Boolean(properties.active),
          cookieStoreId: properties.cookieStoreId ?? "firefox-default",
          lastAccessed: Date.now(),
        };
        tabMap.set(tab.id, tab);
        return clone(tab);
      },
      onUpdated: {
        addListener(fn, filter) {
          listeners.push({ fn, filter });
        },
        removeListener(fn) {
          const index = listeners.findIndex((entry) => entry.fn === fn);
          if (index !== -1) listeners.splice(index, 1);
        },
      },
    },
    sessions: {
      async getTabValue(id, key) {
        requireTab(id);
        return clone(tabValues.get(id)?.get(key));
      },
      async setTabValue(id, key, value) {
        requireTab(id);
        if (!tabValues.has(id)) tabValues.set(id, new Map());
        tabValues.get(id).set(key, clone(value));
      },
      async removeTabValue(id, key) {
        requireTab(id);
        tabValues.get(id)?.delete(key);
      },
    },
    storage: {
      local: {
        async get(keys) {
          const list = keys === undefined ? Object.keys(store) : [keys].flat();
          return Object.fromEntries(
            list.filter((key) => key in store).map((key) => [key, clone(store[key])]),
          );
        },
        async set(items) {
          if (state.failStorageWrites) throw new Error("Storage is full");
          Object.assign(store, clone(items));
        },
      },
    },
    // groups: { [groupId]: { title } }. Pass groups: null to leave the API out.
    tabGroups: groups && {
      async get(groupId) {
        if (!(groupId in groups)) throw new Error(`No group with id: ${groupId}`);
        return { id: groupId, collapsed: false, color: "blue", windowId: 1, ...groups[groupId] };
      },
    },
    alarms: {
      async get(name) {
        return alarms.get(name);
      },
      async create(name, info) {
        calls.alarmsCreate.push([name, info]);
        alarms.set(name, { name, ...info });
      },
    },
  };

  return {
    browser,
    store,
    calls,
    state,
    tab: (id) => tabMap.get(id),
    hasTab: (id) => tabMap.has(id),
    listenerCount: () => listeners.length,
    getValue: (id, key) => tabValues.get(id)?.get(key),
    setValue: (id, key, value) => {
      if (!tabValues.has(id)) tabValues.set(id, new Map());
      tabValues.get(id).set(key, clone(value));
    },
  };
}
