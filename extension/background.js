import { SWEEP_ALARM, createEngine } from "./lib/engine.js";

const engine = createEngine(browser);

function report(error) {
  console.error("Tab Tide:", error);
}

// Listeners are registered at the top level so the browser can wake this
// background page for them.
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SWEEP_ALARM) engine.sweep().catch(report);
});

browser.tabs.onUpdated.addListener(
  (tabId, changeInfo, tab) => engine.onPinnedChanged(tabId, changeInfo, tab),
  { properties: ["pinned"] },
);

browser.runtime.onMessage.addListener((message) => engine.onMessage(message));

browser.commands.onCommand.addListener((command) => {
  engine.onCommand(command).catch(report);
});

browser.runtime.onInstalled.addListener((details) => {
  engine.onInstalled(details).catch(report);
});

browser.runtime.onStartup.addListener(() => {
  engine.ensureAlarm().catch(report);
});

engine.ensureAlarm().catch(report);
