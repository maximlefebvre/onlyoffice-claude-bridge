# Claude Bridge for OnlyOffice: Firefox extension

Loads the Claude Bridge editor plugin into OnlyOffice editors without the Plugin Manager or a custom plugin store, for instances that no longer accept alternative stores (kDrive, for example).

## How it works

When an OnlyOffice editor starts, sdkjs loads every plugin config listed in `window.Asc.extensionPlugins`: the hook ONLYOFFICE provides for browser extensions (its own plugin-development extension uses it). The extension's content script runs in the editor frame (the iframe the Docs API names `frameEditor`) at `document_start` and adds the Claude Bridge plugin's config to that list.

The plugin (`editor-plugin/`) is bundled in the extension (`plugin/`, web-accessible), with ONLYOFFICE's plugin SDK, so nothing is loaded from the network: its `baseUrl` is the extension's own URL, `moz-extension://<per-install id>/plugin/`. The plugin then connects to the local server with that origin, which the server accepts (a new browser still has to be approved). Extension pages only run their own scripts, so `build.sh` points the plugin's pages at the bundled SDK. The extension's CSP still allows `eval`: the editor starts a plugin by sending it the plugin runtime as code, which ONLYOFFICE's SDK (`plugins.js`) runs with `eval`. That code comes from the editor page, and the extension only has access to its own pages and to `ws://127.0.0.1`.

The plugin's connection to the local server goes through the extension's background script (`ext-bridge.js` → `background.js`), which the browser's Local Network Access protection does not block (it does block the editor's frames). The toolbar button's popup manages the allowed sites and shows the plugin pages' recent console output.

The extension only runs on the sites you allow: it asks for no site at install. When a tab shows an OnlyOffice editor on a site that is not allowed yet, the toolbar button shows `+`; its popup offers **Allow Claude Bridge on this site**, which requests access to the editor's own domain (the editor frame, `…/web-apps/apps/…`, which may be served from another domain than the page: only that domain is requested), then reloads the tab. The popup lists the allowed sites, each with **Remove**; they also appear under about:addons → the extension → **Permissions**. Technically, the sites are optional host permissions, and `background.js` registers the content script (`browser.contentScripts.register`) for exactly the granted ones. The `webNavigation` permission lets it spot editor frames on other sites.

Page objects are reached through Firefox's Xray wrappers (`wrappedJSObject`, `cloneInto`): no `<script>` is injected, so the page's Content-Security-Policy does not apply to it.

The toolbar button shows the state in each tab: `+` editor on a site not allowed yet, `…` plugin offered to the editor, `ON` plugin running, `?` not running after 30 s (enable it under **Plugins → Background plugins**; if it is not listed there, the editor ignores extension plugins). Details go to the browser console, prefixed with `[Claude Bridge extension]`.

## Try it

1. Run `firefox-extension/build.sh` (it fills `plugin/` and `plugin-config.js`, which are not committed).
2. In Firefox, open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `firefox-extension/manifest.json`.
3. Open a document in the OnlyOffice editor, click the extension's button (it shows `+`) and **Allow Claude Bridge on this site**; the tab reloads.
4. Enable **Claude Bridge** under **Plugins → Background plugins** if needed, then connect it as usual.

A temporary add-on is removed when Firefox quits. For a permanent install, the extension has to be signed by Mozilla (unlisted signing on addons.mozilla.org, free, no public listing), or loaded in Firefox Developer Edition / Nightly with `xpinstall.signatures.required` set to `false`.

## Build

```bash
firefox-extension/build.sh   # bundles the plugin into plugin/, generates plugin-config.js, zips into dist/
```

Run it again after any change to the plugin. If the editor already has a copy of the plugin installed through a store with the same or a newer version, it keeps that copy: remove it in the Plugin Manager, or raise the plugin's version.
