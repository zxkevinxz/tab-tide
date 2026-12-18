import { formatDuration, loadSettings, saveSettings } from "../lib/settings.js";

const HOUR = 60;
const DAY = 24 * HOUR;

const CHOICES = {
  unloadAfterMinutes: [0, 15, 30, HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR],
  resetPinnedAfterMinutes: [0, HOUR, 4 * HOUR, 12 * HOUR, DAY, 7 * DAY],
  archiveAfterMinutes: [0, 12 * HOUR, DAY, 7 * DAY, 30 * DAY],
};

const storage = browser.storage.local;
const saved = document.getElementById("saved");
let savedTimer;

function label(minutes) {
  return minutes === 0 ? "Never" : formatDuration(minutes);
}

function fillSelect(select, choices, value) {
  // Keep a value set some other way selectable instead of silently changing it.
  const values = choices.includes(value) ? choices : [...choices, value].sort((a, b) => a - b);
  select.replaceChildren(
    ...values.map((minutes) => {
      const option = document.createElement("option");
      option.value = String(minutes);
      option.textContent = label(minutes);
      return option;
    }),
  );
  select.value = String(value);
}

function confirmSaved(text = "Saved", { error = false } = {}) {
  clearTimeout(savedTimer);
  saved.textContent = text;
  saved.classList.toggle("error", error);
  savedTimer = setTimeout(() => {
    saved.textContent = "";
  }, 2000);
}

async function save(changes) {
  try {
    const next = await saveSettings(storage, changes);
    confirmSaved();
    return next;
  } catch (error) {
    confirmSaved(`Couldn't save: ${error.message}`, { error: true });
    return null;
  }
}

async function init() {
  const settings = await loadSettings(storage);

  for (const [key, choices] of Object.entries(CHOICES)) {
    const select = document.getElementById(key);
    fillSelect(select, choices, settings[key]);
    select.addEventListener("change", () => save({ [key]: Number(select.value) }));
  }

  const hosts = document.getElementById("excludedHosts");
  hosts.value = settings.excludedHosts.join("\n");
  // Save while typing too, in case the page is closed before the field loses focus.
  let typingTimer;
  hosts.addEventListener("input", () => {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => save({ excludedHosts: hosts.value }), 600);
  });
  hosts.addEventListener("change", async () => {
    clearTimeout(typingTimer);
    const next = await save({ excludedHosts: hosts.value });
    // Show the list as it was understood, e.g. a pasted URL trimmed to its site.
    if (next) hosts.value = next.excludedHosts.join("\n");
  });
}

init().catch((error) => confirmSaved(`Couldn't load settings: ${error.message}`, { error: true }));
