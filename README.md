# Delete All Messages for Facebook & Instagram

A Manifest V3 Chrome extension that combines two cleanup workflows in one side panel:

- **Facebook Messenger:** bulk delete conversations, archive chats, and restore archived chats.
- **Instagram:** scan the active DM conversation and bulk unsend messages sent by the signed-in user.

The side panel automatically selects the correct workflow when the active tab changes or either site navigates without a full page reload.

## Chrome Web Store

- Extension ID: `cboolboidgkagffpalhlojepcghkkfej`
- Listing: <https://chromewebstore.google.com/detail/cboolboidgkagffpalhlojepcghkkfej>

## Local installation

Build the production package first:

```bash
npm install
npm run build
```

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select the generated `dist` directory.
4. Open Facebook Messenger or an Instagram DM and click the extension toolbar button.

`npm run build` bundles and minifies the React panels, background service worker, and Messenger content script. It creates:

- `dist/` — unpacked production extension for local testing.
- `dist.zip` — compressed package with `manifest.json` at its root, ready for Chrome Web Store upload.

## Free and unlimited access

Facebook deletes/archives and successful Instagram unsends share a local allowance of 10 actions per calendar day. Facebook restore actions and Instagram scans are not metered. The anonymous CleanMySocial license key is stored in `chrome.storage.sync`. The licence check asks as `facebook-instagram-cleaner` — not the shared `cleanmysocial` group — so the server can tell which tool is asking and per-product licences are enforceable. A key entitled to this extension unlocks both workflows.

The upgrade flow opens `https://cleanmysocial.com/facebook-instagram-cleaner`, and license validation uses `https://cleanmysocial.com/`. No Facebook or Instagram message content is sent to the licensing service.

## Privacy

Facebook conversation actions run in the supported Messenger tab. Instagram scanning communicates directly with Instagram using the user's existing signed-in browser session. The extension does not upload message contents, passwords, cookies, friend lists, or conversation data to the developer.

## Structure

- `src/background/service-worker.js` — shared routing, Instagram jobs, licensing, quota, and platform-aware side-panel selection.
- `src/lib/facebook-content.js` — Facebook Messenger DOM automation.
- `src/lib/session.js`, `instagram.js`, `unsend.js` — Instagram session, scanning, and unsend implementation.
- `src/react/` — React panel entry points, shared React surface, and panel markup.
- `src/panel/home.js`, `facebook.js`, and `instagram.js` — controller adapters loaded after React mounts each panel.
- `scripts/build.mjs` — production bundling, minification, validation, and ZIP packaging.
- `_locales/` — localized manifest metadata for 19 languages.
