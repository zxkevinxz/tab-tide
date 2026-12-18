# Tab Tide

Arc-style tab handling for [Zen Browser](https://zen-browser.app/) and Firefox: idle tabs unload,
pinned tabs go back to their home page, and old tabs move to a searchable archive.

| Tab | After it goes unused for | What happens |
| --- | --- | --- |
| Any tab | 1 hour | **Unloaded.** It stays where it is and reloads fresh when you click it. |
| Pinned tab | 12 hours | **Sent back to its home page** (the page it was on when you pinned it) and unloaded. |
| Unpinned tab | 12 hours | **Archived.** Closed and listed under the toolbar button, where you can search and reopen it. |

All three times can be changed or turned off in the settings. "Unused" means time since you last
switched away from the tab. The browser keeps track of this itself, including across restarts.

Tabs are always left alone while they are:

- in front of you (the selected tab in any window),
- playing audio,
- using your camera, microphone or screen,
- in a split view you're looking at (Zen's or Firefox's),
- on a site in your "never touch" list.

Firefox refuses to unload pages with unsaved changes (the kind that ask "Leave page?"). Those tabs
are never reset either, so a reset can't throw work away.

Nothing is archived or reset during the first 12 hours after installing, so installing never closes
a pile of old tabs at once. Private windows are never archived.

## Install

**From Firefox Add-ons:** [addons.mozilla.org/firefox/addon/tab-tide](https://addons.mozilla.org/firefox/addon/tab-tide/)
(works in Zen and Firefox).

**From source, in Zen:** run `npm install` and `npm run build`, set `xpinstall.signatures.required`
to `false` in `about:config` (Zen allows this; release Firefox doesn't), then in `about:addons`
click the gear, choose **Install Add-on From File…**, and pick `dist/tab-tide-<version>.xpi`.

**Pinned tabs you already have:** the first time Tab Tide sees a pinned tab, it takes the page that
tab is on as its home page. If a pinned tab is somewhere else when you install, reset it first (in
Zen: ⌘W on the pinned tab), or later go to the right page in that tab and choose **Make this page
home** from the toolbar button.

To assign a keyboard shortcut to "Unload all background tabs": `about:addons` → gear → **Manage
Extension Shortcuts**.

## The toolbar button

- **On a pinned tab:** shows its home page, with **Go to home page** and **Make this page home**.
- **Unload background tabs:** unloads every tab you're not looking at (same protections as above).
- **Archive:** archived tabs grouped by day, newest first. Click one to reopen it (in the same
  container it was in), × to remove it, or search by title or address. It keeps the newest 500.

## Privacy

Tab Tide collects nothing and sends nothing anywhere. Settings, the archive and each pinned tab's
home page are stored only in your browser.

## Development

```sh
npm install
npm test               # unit tests, against a fake browser API (a few seconds)
npm run lint           # Mozilla's extension linter
npm run test:zen       # end-to-end check in a hidden Zen (~4 minutes)
npm run test:firefox   # the same in a hidden Firefox
npm run start          # open a separate Zen profile with the extension loaded, reloading on save
npm run build          # dist/tab-tide-<version>.xpi
npm run submit         # upload a new version to Firefox Add-ons (needs WEB_EXT_API_KEY
                       # and WEB_EXT_API_SECRET; bump the version in manifest.json first)
```

The end-to-end checks start a headless browser with a throwaway profile, so your own profile and
tabs are never touched. They install the extension, make test tabs look idle, wait for the
extension's real one-minute timer, and check the results, including split views and folders.
`npm run test:zen -- dist/tab-tide-<version>.xpi` checks a built package installed permanently.

### How it works

- `extension/lib/policy.js`: the rules. A pure function decides, per tab, whether to do nothing,
  unload, reset, archive, or close. Most of the tests are here.
- `extension/lib/engine.js`: runs the rules once a minute and carries out the result. It is written
  against an injected `browser` object so the tests can use a fake one.
- `extension/background.js`: connects the engine to browser events.
- Idle time comes from Firefox's own `tab.lastAccessed`, which is kept across restarts. A pinned
  tab's home page is saved with the tab in the session (`browser.sessions`), so it survives
  restarts too. The archive and settings live in `storage.local`.
- Split views: Firefox marks its own with `tab.splitViewId`. Zen builds split views and folders out
  of tab groups, and when one tab of a Zen split view is unloaded, Zen unloads the whole split,
  including the tab you're looking at. So in Zen, an untitled group holding the active tab counts
  as visible. Zen folders always have a name, so they don't.

## License

[MIT](LICENSE)
