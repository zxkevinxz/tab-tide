import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ARCHIVE_LIMIT,
  addEntries,
  entryFromTab,
  groupByDay,
  normalizeArchive,
  removeEntry,
  searchArchive,
} from "../extension/lib/archive.js";
import {
  DEFAULT_SETTINGS,
  MAX_MINUTES,
  formatDuration,
  normalizeSettings,
  saveSettings,
} from "../extension/lib/settings.js";
import { hostMatches, normalizeHostPattern, sameOrigin, sameUrl } from "../extension/lib/urls.js";

test("sameUrl ignores the fragment but nothing else", () => {
  assert.ok(sameUrl("https://a.com/x#one", "https://a.com/x#two"));
  assert.ok(sameUrl("https://a.com", "https://a.com/"));
  assert.ok(!sameUrl("https://a.com/x?q=1", "https://a.com/x?q=2"));
  assert.ok(!sameUrl("https://a.com/x", "not a url"));
  assert.ok(!sameUrl(undefined, "https://a.com/"));
});

test("sameOrigin compares scheme, host and port", () => {
  assert.ok(sameOrigin("https://a.com/x", "https://a.com/y"));
  assert.ok(!sameOrigin("https://a.com/", "http://a.com/"));
  assert.ok(!sameOrigin("about:blank", "about:blank"));
});

test("site patterns accept hosts, wildcards and pasted URLs", () => {
  assert.equal(normalizeHostPattern("  Music.YouTube.com "), "music.youtube.com");
  assert.equal(normalizeHostPattern("*.example.com"), "example.com");
  assert.equal(normalizeHostPattern("https://meet.google.com/abc-defg"), "meet.google.com");
  assert.equal(normalizeHostPattern(""), "");
  assert.equal(normalizeHostPattern("http://"), "");
  assert.ok(hostMatches("https://www.example.com/", ["example.com"]));
  assert.ok(!hostMatches("https://badexample.com/", ["example.com"]));
  assert.ok(!hostMatches("about:blank", ["example.com"]));
});

test("settings fill in defaults and repair bad values", () => {
  assert.deepEqual(normalizeSettings(undefined), { ...DEFAULT_SETTINGS, excludedHosts: [] });
  const repaired = normalizeSettings({
    unloadAfterMinutes: "-5",
    resetPinnedAfterMinutes: "abc",
    archiveAfterMinutes: 10 ** 12,
    excludedHosts: "a.com, b.com\n\n*.a.com https://c.com/path",
  });
  assert.equal(repaired.unloadAfterMinutes, DEFAULT_SETTINGS.unloadAfterMinutes);
  assert.equal(repaired.resetPinnedAfterMinutes, DEFAULT_SETTINGS.resetPinnedAfterMinutes);
  assert.equal(repaired.archiveAfterMinutes, MAX_MINUTES);
  assert.deepEqual(repaired.excludedHosts, ["a.com", "b.com", "c.com"]);
  assert.equal(normalizeSettings({ unloadAfterMinutes: 0 }).unloadAfterMinutes, 0);
});

test("saving one setting keeps the others", async () => {
  const data = { settings: { archiveAfterMinutes: 1440, unloadAfterMinutes: 30 } };
  const storage = {
    async get(key) {
      return { [key]: data[key] };
    },
    async set(items) {
      Object.assign(data, items);
    },
  };
  const next = await saveSettings(storage, { unloadAfterMinutes: 15 });
  assert.equal(next.unloadAfterMinutes, 15);
  assert.equal(next.archiveAfterMinutes, 1440);
  assert.deepEqual(data.settings, next);
});

test("durations read naturally", () => {
  assert.equal(formatDuration(0), "never");
  assert.equal(formatDuration(1), "1 minute");
  assert.equal(formatDuration(90), "90 minutes");
  assert.equal(formatDuration(60), "1 hour");
  assert.equal(formatDuration(720), "12 hours");
  assert.equal(formatDuration(10080), "7 days");
});

test("archive entries keep what's needed to reopen a tab", () => {
  const entry = entryFromTab(
    {
      url: "https://a.com/",
      title: "  ",
      favIconUrl: `data:image/png;base64,${"x".repeat(20_000)}`,
      cookieStoreId: "firefox-container-2",
    },
    123,
    "id-1",
  );
  assert.deepEqual(entry, {
    id: "id-1",
    url: "https://a.com/",
    title: "https://a.com/",
    archivedAt: 123,
    cookieStoreId: "firefox-container-2",
  });
  const plain = entryFromTab(
    { url: "https://b.com/", title: "B", favIconUrl: "https://b.com/f.ico", cookieStoreId: "firefox-default" },
    5,
    "id-2",
  );
  assert.equal(plain.favIconUrl, "https://b.com/f.ico");
  assert.equal(plain.cookieStoreId, undefined);
});

test("the archive is newest first, one entry per URL, and capped", () => {
  const make = (url, archivedAt) => ({ id: `${url}@${archivedAt}`, url, title: url, archivedAt });
  let list = addEntries([], [make("https://a.com/", 1), make("https://b.com/", 2)]);
  assert.deepEqual(list.map((e) => e.url), ["https://b.com/", "https://a.com/"]);
  list = addEntries(list, [make("https://a.com/", 3)]);
  assert.deepEqual(list.map((e) => e.id), ["https://a.com/@3", "https://b.com/@2"]);
  list = removeEntry(list, "https://b.com/@2");
  assert.deepEqual(list.map((e) => e.id), ["https://a.com/@3"]);

  const many = Array.from({ length: ARCHIVE_LIMIT + 20 }, (_, i) => make(`https://x.com/${i}`, i));
  const capped = addEntries([], many);
  assert.equal(capped.length, ARCHIVE_LIMIT);
  assert.equal(capped[0].archivedAt, ARCHIVE_LIMIT + 19);
});

test("damaged archive data is dropped instead of breaking the popup", () => {
  assert.deepEqual(normalizeArchive(undefined), []);
  assert.deepEqual(normalizeArchive({}), []);
  const good = { id: "1", url: "https://a.com/", title: "A", archivedAt: 1 };
  assert.deepEqual(normalizeArchive([good, null, { id: "2", url: "javascript:alert(1)", archivedAt: 1 }]), [good]);
});

test("archive search matches every word in title or URL", () => {
  const list = [
    { id: "1", url: "https://github.com/a/b/pull/1", title: "Fix login bug", archivedAt: 1 },
    { id: "2", url: "https://news.example.com/", title: "Morning news", archivedAt: 1 },
  ];
  assert.deepEqual(searchArchive(list, "github login").map((e) => e.id), ["1"]);
  assert.deepEqual(searchArchive(list, "NEWS").map((e) => e.id), ["2"]);
  assert.equal(searchArchive(list, "  ").length, 2);
});

test("archive groups by day", () => {
  const now = new Date(2026, 11, 17, 15).getTime();
  const at = (day, hour) => new Date(2026, 11, day, hour).getTime();
  const list = [
    { id: "a", archivedAt: at(17, 9) },
    { id: "b", archivedAt: at(16, 22) },
    { id: "c", archivedAt: at(16, 1) },
    { id: "d", archivedAt: at(10, 12) },
  ];
  const groups = groupByDay(list, now, "en-US");
  assert.deepEqual(
    groups.map((g) => [g.label, g.entries.map((e) => e.id)]),
    [
      ["Today", ["a"]],
      ["Yesterday", ["b", "c"]],
      ["Thu, Dec 10", ["d"]],
    ],
  );
});
