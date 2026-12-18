// End-to-end check in the real browser: starts a hidden (headless) Zen or
// Firefox with a throwaway profile, installs the extension, fakes idle tabs,
// waits for the extension's own one-minute sweep and checks what it did. Your
// normal browser profile is never touched. Takes about four minutes.
//
//   npm run test:zen                                uses ./extension, installed temporarily
//   npm run test:zen -- dist/tab-tide-1.0.0.xpi     installs a built .xpi permanently
//   npm run test:firefox                            the same checks in Firefox (temporary
//                                                   install only: Firefox requires signing)
//
// Screenshots of the popup and settings page are saved in the work folder it prints.
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const useFirefox = args.includes("--firefox");
const extensionPath = path.resolve(
  args.find((arg) => !arg.startsWith("--")) ?? path.join(import.meta.dirname, "..", "extension"),
);
const isPackage = extensionPath.endsWith(".xpi");
const permanent = isPackage && !useFirefox;
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tab-tide-smoke-"));
console.log(`info  work folder ${workDir}`);
const BINARY = useFirefox
  ? "/Applications/Firefox.app/Contents/MacOS/firefox"
  : "/Applications/Zen Browser.app/Contents/MacOS/zen";
console.log(`info  browser ${BINARY}`);
const PORT = useFirefox ? 2849 : 2839;
const EXT_ID = "tab-tide@zxkevinxz.github.io";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- local pages
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><title>Page ${req.url}</title><p>${req.url}`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- profile + browser
const profile = path.join(workDir, "profile");
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });
const prefs = {
  "marionette.port": PORT,
  "zen.welcome-screen.seen": true,
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.page": 0,
  "browser.aboutwelcome.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "app.update.disabledForTesting": true,
  "browser.sessionstore.resume_from_crash": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "startup.homepage_welcome_url": "",
  "trailhead.firstrun.didSeeAboutWelcome": true,
  // Zen allows unsigned add-ons once this is off, which a permanent install of a built .xpi needs.
  "xpinstall.signatures.required": false,
};
fs.writeFileSync(
  path.join(profile, "user.js"),
  Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"),
);
const browserProcess = spawn(BINARY, ["--headless", "--marionette", "-no-remote", "-profile", profile], {
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
});
let browserErr = "";
browserProcess.stderr.on("data", (d) => (browserErr += d));

// ---- minimal Marionette client
let socket;
let buffer = "";
let nextId = 1;
const pending = new Map();
let greeted;
const greeting = new Promise((r) => (greeted = r));
function onData(chunk) {
  buffer += chunk;
  for (;;) {
    const colon = buffer.indexOf(":");
    if (colon === -1) return;
    const length = Number(buffer.slice(0, colon));
    const body = Buffer.from(buffer.slice(colon + 1));
    if (body.length < length) return;
    const message = body.subarray(0, length).toString();
    buffer = body.subarray(length).toString();
    const parsed = JSON.parse(message);
    if (!Array.isArray(parsed)) greeted(parsed);
    else {
      const [, id, error, result] = parsed;
      const p = pending.get(id);
      pending.delete(id);
      if (error) p.reject(new Error(`${error.error}: ${error.message}\n${error.stacktrace ?? ""}`));
      else p.resolve(result);
    }
  }
}
for (let i = 0; i < 60; i++) {
  try {
    socket = await new Promise((resolve, reject) => {
      const s = net.connect(PORT, "127.0.0.1", () => resolve(s));
      s.once("error", reject);
    });
    break;
  } catch {
    await sleep(500);
  }
}
if (!socket) throw new Error(`Could not connect to Marionette.\n${browserErr}`);
socket.setEncoding("utf8");
socket.on("data", onData);
await greeting;

function send(name, params = {}) {
  const id = nextId++;
  const json = JSON.stringify([0, id, name, params]);
  socket.write(`${Buffer.byteLength(json)}:${json}`);
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
const chrome = async (fn, ...args) =>
  (await send("WebDriver:ExecuteScript", { script: `return (${fn})(...arguments);`, args })).value;

let exitCode = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) exitCode = 1;
};

try {
  await send("WebDriver:NewSession", {});
  await send("Marionette:SetContext", { value: "chrome" });
  await sleep(3000);
  const install = await send("Addon:Install", { path: extensionPath, temporary: !permanent });
  check(`extension installs (${permanent ? "permanently, from .xpi" : "temporarily"})`, install.value === EXT_ID, install.value);
  await sleep(2000);

  const setup = await chrome(async (base) => {
    const win = Services.wm.getMostRecentWindow("navigator:browser");
    const gB = win.gBrowser;
    const sleep = (ms) => new Promise((r) => win.setTimeout(r, ms));
    const system = Services.scriptSecurityManager.getSystemPrincipal();
    const waitFor = async (tab, url) => {
      for (let i = 0; i < 100; i++) {
        if (tab.linkedBrowser.currentURI?.spec === url && !tab.hasAttribute("busy")) return;
        await sleep(100);
      }
      throw new Error(`timed out loading ${url}`);
    };
    const open = async (name, p) => {
      const tab = gB.addTrustedTab(base + p, { inBackground: true });
      tab.setAttribute("tt-name", name);
      await waitFor(tab, base + p);
      return tab;
    };
    const K = await open("K", "/keep");
    gB.selectedTab = K;
    const A = await open("A", "/archive-me");
    const B = await open("B", "/unload-me");
    const P = await open("P", "/pinned-home");
    gB.pinTab(P);
    await sleep(1500); // let the extension see the pin
    P.linkedBrowser.fixupAndLoadURIString(base + "/elsewhere", { triggeringPrincipal: system });
    await waitFor(P, base + "/elsewhere");

    const S1 = await open("S1", "/split-1");
    const S2 = await open("S2", "/split-2");
    let split = "not attempted";
    try {
      if (win.gZenViewSplitter) {
        win.gZenViewSplitter.splitTabs([S1, S2]);
        await sleep(1500);
        gB.selectedTab = S1;
        await sleep(500);
        split = S2.group?.hasAttribute("split-view-group") ? "Zen split-view-group" : `group=${S2.group?.id ?? "none"}`;
      } else {
        gB.addTabSplitView([S1, S2]);
        await sleep(1500);
        gB.selectedTab = S1;
        await sleep(500);
        split = S2.splitview ? `Firefox split view ${S2.splitview.splitViewId}` : "no split view";
      }
    } catch (e) {
      split = `error: ${e.message}`;
    }
    if (gB.selectedTab !== S1) gB.selectedTab = S1;
    await sleep(500);

    const now = Date.now();
    A.updateLastAccessed(now - 13 * 3600e3);
    B.updateLastAccessed(now - 2 * 3600e3);
    P.updateLastAccessed(now - 13 * 3600e3);
    S2.updateLastAccessed(now - 13 * 3600e3);

    const { ExtensionStorageIDB } = ChromeUtils.importESModule(
      "resource://gre/modules/ExtensionStorageIDB.sys.mjs",
    );
    const ext = WebExtensionPolicy.getByID("tab-tide@zxkevinxz.github.io").extension;
    const db = await ExtensionStorageIDB.open(ExtensionStorageIDB.getStoragePrincipal(ext));
    const before = await db.get(["installedAt"]);
    await db.set({ installedAt: 0 });
    const homeState = JSON.parse(SessionStore.getTabState(P)).extData ?? {};
    return { split, installedAtWasSet: Number.isFinite(before.installedAt), homeState };
  }, base);

  check("install time recorded on install", setup.installedAtWasSet);
  const homeValue = Object.entries(setup.homeState).find(([k]) => k.endsWith("home"));
  check(
    "pinning stores the home page in the session",
    homeValue && JSON.parse(homeValue[1]).url === `${base}/pinned-home`,
    homeValue?.[1],
  );
  console.log(`info  split view: ${setup.split}`);

  const snapshot = () =>
    chrome(async () => {
      const win = Services.wm.getMostRecentWindow("navigator:browser");
      const tabs = {};
      for (const tab of win.gBrowser.tabs) {
        const name = tab.getAttribute("tt-name");
        if (name) {
          tabs[name] = {
            url: tab.linkedBrowser.currentURI?.spec,
            discarded: !tab.linkedPanel,
            selected: tab.selected,
          };
        }
      }
      const { ExtensionStorageIDB } = ChromeUtils.importESModule(
        "resource://gre/modules/ExtensionStorageIDB.sys.mjs",
      );
      const ext = WebExtensionPolicy.getByID("tab-tide@zxkevinxz.github.io").extension;
      const db = await ExtensionStorageIDB.open(ExtensionStorageIDB.getStoragePrincipal(ext));
      const { archive = [] } = await db.get(["archive"]);
      return { tabs, archive: archive.map((e) => e.url) };
    });

  let state;
  const started = Date.now();
  for (;;) {
    state = await snapshot();
    const done = !state.tabs.A && state.tabs.B?.discarded && state.tabs.P?.discarded && state.tabs.P?.url?.endsWith("/pinned-home");
    if (done || Date.now() - started > 100_000) break;
    await sleep(2000);
  }
  console.log(`info  first sweep observed after ${Math.round((Date.now() - started) / 1000)}s`);
  const t = state.tabs;
  check("idle unpinned tab (13h) archived and closed", !t.A && state.archive.includes(`${base}/archive-me`));
  check("idle unpinned tab (2h) unloaded, not closed", t.B && t.B.discarded);
  check("recent tab left loaded", t.K && !t.K.discarded);
  check("idle pinned tab sent back home", t.P?.url === `${base}/pinned-home`, t.P?.url);
  check("pinned tab unloaded after reset", t.P?.discarded === true);
  check("active split-view tab untouched", t.S1 && !t.S1.discarded && t.S1.selected);
  check("other split-view pane neither archived nor unloaded", t.S2 && !t.S2.discarded, JSON.stringify(t.S2));

  // Wait for one more sweep: the reset must not repeat.
  await sleep(65_000);
  const later = await snapshot();
  check("pinned tab stays unloaded on the next sweep", later.tabs.P?.discarded === true);
  check("split view still protected on the next sweep", later.tabs.S2 && !later.tabs.S2.discarded);

  // A named Zen folder (in Firefox: a plain tab group) holding the active tab
  // must not shield its other tabs.
  const folder = await chrome(async (base) => {
    const win = Services.wm.getMostRecentWindow("navigator:browser");
    const gB = win.gBrowser;
    const sleep = (ms) => new Promise((r) => win.setTimeout(r, ms));
    const open = async (name, p) => {
      const tab = gB.addTrustedTab(base + p, { inBackground: true });
      tab.setAttribute("tt-name", name);
      for (let i = 0; i < 100 && (tab.linkedBrowser.currentURI?.spec !== base + p || tab.hasAttribute("busy")); i++) await sleep(100);
      return tab;
    };
    const F1 = await open("F1", "/folder-1");
    const F2 = await open("F2", "/folder-2");
    if (win.gZenFolders) win.gZenFolders.createFolder([F1, F2], { label: "Work", renameFolder: false });
    else gB.addTabGroup([F1, F2], { label: "" });
    await sleep(1500);
    gB.selectedTab = F1;
    await sleep(500);
    F2.updateLastAccessed(Date.now() - 2 * 3600e3);
    return { name: F2.group?.name, sameGroup: F1.group === F2.group, split: F2.group?.hasAttribute("split-view-group") };
  }, base);
  console.log(`info  folder: ${JSON.stringify(folder)}`);
  const folderStart = Date.now();
  let folderState;
  do {
    await sleep(2000);
    folderState = await snapshot();
  } while (!folderState.tabs.F2?.discarded && Date.now() - folderStart < 70_000);
  const groupKind = useFirefox ? "untitled tab group" : "named folder";
  check(`idle tab in the same ${groupKind} as the active tab is unloaded`, folderState.tabs.F2?.discarded === true);
  check(`active ${groupKind} tab untouched`, folderState.tabs.F1 && !folderState.tabs.F1.discarded);

  // Screenshots of the popup and settings page, opened as tabs.
  for (const [file, page] of [["popup.png", "popup/popup.html"], ["options.png", "options/options.html"]]) {
    await chrome(async (page) => {
      const win = Services.wm.getMostRecentWindow("navigator:browser");
      const url = WebExtensionPolicy.getByID("tab-tide@zxkevinxz.github.io").getURL(page);
      const tab = win.gBrowser.addTrustedTab(url, {});
      win.gBrowser.selectedTab = tab;
      await new Promise((r) => win.setTimeout(r, 1500));
    }, page);
    const shot = await send("WebDriver:TakeScreenshot", { full: false });
    fs.writeFileSync(path.join(workDir, file), Buffer.from(shot.value, "base64"));
    console.log(`info  screenshot ${path.join(workDir, file)}`);
  }
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  socket?.destroy();
  browserProcess.kill("SIGTERM");
  server.close();
  // Keep the screenshots, drop the throwaway profile.
  setTimeout(() => fs.rmSync(profile, { recursive: true, force: true }), 0);
}
process.exit(exitCode);
