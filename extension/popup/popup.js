import {
  ARCHIVE_KEY,
  describeEntry,
  groupByDay,
  normalizeArchive,
  searchArchive,
} from "../lib/archive.js";
import { isAtHome } from "../lib/policy.js";
import { formatDuration, loadSettings } from "../lib/settings.js";
import { isWebUrl } from "../lib/urls.js";

const $ = (id) => document.getElementById(id);

let settings;
let archive = [];
let currentTab = null;
let statusTimer;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function send(type, payload = {}) {
  const response = await browser.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error ?? "Something went wrong.");
  return response;
}

function showStatus(text, { error = false } = {}) {
  const status = $("status");
  clearTimeout(statusTimer);
  status.textContent = text;
  status.classList.toggle("error", error);
  statusTimer = setTimeout(() => {
    status.textContent = "";
  }, 4000);
}

function showError(error) {
  showStatus(error.message, { error: true });
}

function displayUrl(url) {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

// ---- Pinned tab card ------------------------------------------------------------

async function renderPinnedCard() {
  const card = $("pinned-card");
  if (!currentTab?.pinned) {
    card.hidden = true;
    return;
  }
  const info = await send("getTabInfo", { tabId: currentTab.id });
  const { home } = info;
  const atHome = Boolean(home) && isAtHome(info.url, home);

  $("pinned-home").textContent = home ? displayUrl(home.url) : "No home page set";
  let note;
  if (!home) note = "Open a web page in this tab and make it the home page.";
  else if (atHome) note = "This tab is on its home page.";
  else if (settings.resetPinnedAfterMinutes > 0) {
    note = `It goes back there after ${formatDuration(settings.resetPinnedAfterMinutes)} unused.`;
  } else note = "Automatic reset is off in settings.";
  $("pinned-status").textContent = note;

  $("go-home").hidden = !home || atHome;
  $("set-home").hidden = atHome || !isWebUrl(info.url);
  card.hidden = false;
}

// ---- Archive list -----------------------------------------------------------------

function favicon(entry) {
  if (!entry.favIconUrl) return element("span", "favicon placeholder");
  const image = element("img", "favicon");
  image.alt = "";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => image.replaceWith(element("span", "favicon placeholder")), {
    once: true,
  });
  image.src = entry.favIconUrl;
  return image;
}

function renderEntry(entry) {
  const row = element("div", "entry");

  const open = element("button", "entry-open");
  open.title = entry.url;
  const text = element("span", "entry-text");
  const time = new Date(entry.archivedAt).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  text.append(
    element("span", "entry-title", entry.title),
    element("span", "entry-meta", `${describeEntry(entry)} · ${time}`),
  );
  open.append(favicon(entry), text);
  open.addEventListener("click", () => restore(entry));

  const remove = element("button", "entry-remove", "×");
  remove.title = "Remove from archive";
  remove.setAttribute("aria-label", `Remove ${entry.title} from archive`);
  remove.addEventListener("click", () => removeFromArchive(entry));

  row.append(open, remove);
  return row;
}

function emptyMessage() {
  if (archive.length > 0) return "No archived tabs match.";
  if (settings.archiveAfterMinutes > 0) {
    return `Unpinned tabs you haven't used for ${formatDuration(settings.archiveAfterMinutes)} are closed and kept here.`;
  }
  return "Archiving is off. You can turn it on in settings.";
}

function renderArchive() {
  const matches = searchArchive(archive, $("search").value);
  $("archive-count").textContent = archive.length > 0 ? `(${archive.length})` : "";
  $("clear-archive").hidden = archive.length === 0;

  const list = $("archive-list");
  list.replaceChildren();
  for (const group of groupByDay(matches, Date.now())) {
    list.append(element("div", "day", group.label));
    for (const entry of group.entries) list.append(renderEntry(entry));
  }

  const empty = $("archive-empty");
  empty.hidden = matches.length > 0;
  empty.textContent = matches.length > 0 ? "" : emptyMessage();
}

async function restore(entry) {
  try {
    await send("restoreArchived", { id: entry.id });
    window.close();
  } catch (error) {
    showError(error);
  }
}

async function removeFromArchive(entry) {
  archive = archive.filter((item) => item.id !== entry.id);
  renderArchive();
  try {
    await send("removeArchived", { id: entry.id });
  } catch (error) {
    showError(error);
  }
}

function setUpClearButton() {
  const button = $("clear-archive");
  let confirmTimer;
  const disarm = () => {
    button.classList.remove("confirm");
    button.textContent = "Clear all";
  };
  button.addEventListener("click", async () => {
    if (!button.classList.contains("confirm")) {
      button.classList.add("confirm");
      button.textContent = "Click again to clear";
      confirmTimer = setTimeout(disarm, 3000);
      return;
    }
    clearTimeout(confirmTimer);
    disarm();
    try {
      await send("clearArchive");
    } catch (error) {
      showError(error);
    }
  });
}

// ---- Wiring ----------------------------------------------------------------------

async function init() {
  settings = await loadSettings(browser.storage.local);
  [currentTab] = await browser.tabs.query({ active: true, currentWindow: true });

  const stored = await browser.storage.local.get(ARCHIVE_KEY);
  archive = normalizeArchive(stored[ARCHIVE_KEY]);
  renderArchive();
  $("search").focus();

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[ARCHIVE_KEY]) {
      archive = normalizeArchive(changes[ARCHIVE_KEY].newValue);
      renderArchive();
    }
  });

  $("search").addEventListener("input", renderArchive);
  setUpClearButton();

  $("open-settings").addEventListener("click", async () => {
    await browser.runtime.openOptionsPage();
    window.close();
  });

  $("unload-now").addEventListener("click", async () => {
    try {
      const { unloaded } = await send("unloadBackgroundTabs");
      showStatus(
        unloaded === 0
          ? "Nothing to unload."
          : `Unloaded ${unloaded} ${unloaded === 1 ? "tab" : "tabs"}.`,
      );
    } catch (error) {
      showError(error);
    }
  });

  $("go-home").addEventListener("click", async () => {
    try {
      await send("goHome", { tabId: currentTab.id });
      window.close();
    } catch (error) {
      showError(error);
    }
  });

  $("set-home").addEventListener("click", async () => {
    try {
      await send("setHome", { tabId: currentTab.id });
      await renderPinnedCard();
      showStatus("Home page updated.");
    } catch (error) {
      showError(error);
    }
  });

  await renderPinnedCard().catch(showError);
}

init().catch(showError);
