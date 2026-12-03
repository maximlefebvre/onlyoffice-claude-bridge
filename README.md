# OnlyOffice Claude Bridge

Let Claude edit the documents, spreadsheets and presentations open in OnlyOffice, live, through a local server on your computer and a plugin inside the editor. Works with a Claude subscription, no API key. Online editors (kDrive, Nextcloud, OnlyOffice Docs…) get the plugin through a Firefox extension; ONLYOFFICE Desktop Editors install it directly.

> Unofficial personal project, not affiliated with Anthropic or Ascensio System SIA (ONLYOFFICE).

```
Claude ──MCP over HTTP──▶ Claude Bridge server (127.0.0.1) ──WebSocket──▶ editor plugin
                                                              (Firefox extension or Desktop Editors)
```

## Contents

- `mcp-server/`: the server (Node.js ≥ 20). It serves the tools to Claude over HTTP and the WebSocket the editor plugin connects to. `dist/server.mjs` is a self-contained bundle (no `npm install` needed), rebuilt with `npm run build`.
- `macos-app/`: the menu bar app that runs the server on macOS.
- `editor-plugin/`: the OnlyOffice editor plugin. It is deliberately generic: it runs code sent by the server, so new actions never need a plugin update. `build.sh` packages it for Desktop Editors.
- `firefox-extension/`: the Firefox extension that runs the plugin in online editors (see its [README](firefox-extension/README.md)).
- `.claude-plugin/`, `skills/`: a Claude Code plugin with the `onlyoffice` skill (workflow, units, known pitfalls). It does not start the server.
- `docs/`: landing page published on GitHub Pages.

## Setup

### 1. Run the server

One server runs on your computer and serves every Claude session. On macOS:

- **Menu bar app** (recommended), started and stopped by hand; **Open at login** is optional. Build it with the Xcode command line tools (no Xcode project):

  ```bash
  macos-app/build.sh install    # builds and copies "Claude-Bridge-for-OnlyOffice.app" to ~/Applications
  ```

  It bundles the server (rebuild it after updating the server) and shows its state: connected documents and where each one connects from (`OnlyOffice Desktop`, `Firefox extension · kdrive.infomaniak.com`), Claude sessions active in the last 30 minutes, and warnings (plugin port taken, editor plugin out of date, Claude Code still set up for the old stdio server). From the menu you can also approve or deny a connection request (a notification tells you when one arrives), list the editors you authorized under **Authorized** and revoke one (its documents disconnect and it has to be approved again), connect Claude Code (**Claude Code → Connect over HTTP…** rewrites `~/.claude.json` and keeps a backup next to it), copy the setup command, open the config folder, restart or stop the server and open the log.

- **Login service** (launchd agent), always running:

  ```bash
  mcp-server/scripts/install-service.sh            # install and start (also: status, restart, uninstall)
  ```

  It points at the `dist/server.mjs` of the checkout the script was run from: run the script again after moving the checkout.

Elsewhere, run `node mcp-server/dist/server.mjs --http` at login (systemd user unit, Task Scheduler…). Without `--http`, the server only prints how to set it up and exits: the old stdio mode (one server per Claude session) was removed in 0.7.0. Log (macOS): `~/Library/Logs/onlyoffice-claude-bridge.log`.

The server:

- owns the WebSocket on port 47615 that editor plugins connect to;
- serves MCP over Streamable HTTP on `http://127.0.0.1:47616/mcp` (`CLAUDE_BRIDGE_MCP_PORT`). It only answers to `127.0.0.1` / `localhost` host names, refuses browser requests (any `Origin` header), and requires the bearer token stored in `~/.config/onlyoffice-claude-bridge/mcp-token`;
- answers connection requests on `POST /pairing` with `{"id": <request id>, "allow": true|false}`, and revokes an authorization on `POST /devices/revoke` with `{"key": <key from /status>}` (same bearer token), both used by the menu bar app;
- reports its state on `GET /status` (same bearer token): connected documents with their plugin version and source, pending connection requests, authorized editors, plugin port, and MCP sessions. `sessions` counts the sessions not closed by their client, including those of clients that exited without closing them; `activeSessions` counts those that sent a request in the last 30 minutes. Idle sessions are never dropped.

When a document disconnects (plugin reload, network hiccup), tool calls wait a few seconds (`CLAUDE_BRIDGE_GRACE_MS`, default 6000) for it to come back before reporting that nothing is connected, and a reconnecting document keeps its id.

Options (environment variables): `CLAUDE_BRIDGE_PORT` (WebSocket, default 47615), `CLAUDE_BRIDGE_MCP_PORT` (HTTP, default 47616), `CLAUDE_BRIDGE_ALLOWED_ORIGINS` (extra origins allowed to connect, default none: ONLYOFFICE Desktop Editors, which load installed plugins from local files, and the Firefox extension, `moz-extension://` origins, are always accepted, a new browser still needing approval), `CLAUDE_BRIDGE_TIMEOUT_MS`, `CLAUDE_BRIDGE_GRACE_MS`, `CLAUDE_BRIDGE_NO_DIALOG` (never show the approval dialog).

### 2. Connect Claude

```bash
claude mcp add --scope user --transport http onlyoffice http://127.0.0.1:47616/mcp \
  --header "Authorization: Bearer $(cat ~/.config/onlyoffice-claude-bridge/mcp-token)"
```

(or **Claude Code → Connect over HTTP…** in the menu bar app). Every Claude Code session then talks to the server directly, with no process of its own. Things to know:

- The server must be running when a session starts. Otherwise the session has no OnlyOffice tools: start the server, then reconnect `onlyoffice` with `/mcp`. The same applies if the server restarts while a session is open.
- The token in `~/.config/onlyoffice-claude-bridge/mcp-token` persists across restarts. If you replace it, run the command again.
- MCP clients that only start stdio servers (such as the Chat tab of the Claude desktop app) are not supported any more.

Optional: the Claude Code plugin adds the `onlyoffice` skill (workflow and known pitfalls):

```bash
claude plugin marketplace add maximlefebvre/onlyoffice-claude-bridge
claude plugin install onlyoffice-bridge@onlyoffice-bridge
```

### 3. Get the plugin into the editor

- **Online editors** (kDrive, Nextcloud, OnlyOffice Docs…), in Firefox: install the [Firefox extension](firefox-extension/README.md). It runs the plugin in OnlyOffice editors without the Plugin Manager or a plugin store, only on the sites you allow (click its toolbar button on an editor, then **Allow Claude Bridge on this site**), and holds the plugin's connection to `127.0.0.1` itself, which browsers block from inside the editor (Local Network Access).
- **ONLYOFFICE Desktop Editors**: build the package and install it with **Plugins → Plugin Manager → Install plugin manually**:

  ```bash
  editor-plugin/build.sh    # writes editor-plugin/dist/claude-bridge-<version>.plugin
  ```

Then turn Claude Bridge on under **Plugins → Background plugins** if needed (remembered across sessions). It connects by itself and keeps each open document connected while the document is open, whether or not its panel is shown. The panel (left bar, or **Claude** tab → **Claude Bridge**) shows the status, a Connect button and the log.

Requires OnlyOffice 8.1+ (background plugins since 8.0, plugin panels and toolbar buttons since 8.1). Tested target: Desktop Editors 10.0 and kDrive (OnlyOffice 10.0).

How it works: `index.html` / `plugin.js` is the background variation (`"type": "background"` in `config.json`). It owns the connection, runs the commands and reconnects automatically (backoff up to 15 s). It opens `panel.html` / `panel.js` as a plugin panel (`Asc.PluginWindow`), which is UI only: state goes to it with `command("onState")` and user actions come back with `sendToPlugin("onPanelAction")`. Hiding or closing the panel does not touch the connection.

### 4. Approve the first connection

The first time a browser (or the Desktop app) connects, the server asks you to approve it: in the menu bar app, or in a dialog on your computer (macOS: AppleScript, Windows: PowerShell, Linux: `zenity` or `kdialog`). Where no dialog can be shown, Claude asks you in the conversation (`list_connection_requests` / `approve_connection`). The plugin then receives its own token and reconnects silently afterwards. Approved editors are listed in `~/.config/onlyoffice-claude-bridge/devices.json` (hashed tokens) and can be revoked from the menu bar app (**Authorized**) or with the `manage_paired_browsers` tool. A manual token (`~/.config/onlyoffice-claude-bridge/token`) can still be pasted under **Advanced** in the panel.

## Development

```bash
cd mcp-server && npm install
npm start -- --http   # run from the sources
npm run build         # rebuild dist/server.mjs (commit it: the menu bar app and the service run the bundle)
```

### Versions

Every part (server, editor plugin, Firefox extension, menu bar app, Claude plugin) carries the same version, `MAJOR.MINOR.PATCH`, kept in `VERSION`. Parts on the same `MAJOR.MINOR` line work together: a `PATCH` release (0.8.1) only fixes things, so a 0.8.0 plugin or extension keeps working with a 0.8.1 server without any warning. An editor plugin from an older line (0.7.x with a 0.8.x server) still connects, but the menu bar app suggests updating it.

To release a version, set it everywhere, then rebuild:

```bash
scripts/set-version.sh 0.8.1       # VERSION, package.json/-lock, server, plugin, extension, Claude plugin
scripts/set-version.sh --check     # verify that every part agrees
(cd mcp-server && npm run build) && editor-plugin/build.sh && firefox-extension/build.sh && macos-app/build.sh install
```

The plugin's version must stay at least that of any copy installed earlier from a plugin store, or the editor keeps the older copy.

## Tools

| Scope | Tools |
| --- | --- |
| All | `list_documents`, `get_selection`, `replace_selection`, `list_fonts`, `api_reference`, `run_script`, `execute_method` |
| Connections | `list_connection_requests`, `approve_connection`, `manage_paired_browsers` |
| Text documents | `word_read_document`, `word_insert_paragraphs`, `word_replace_paragraph`, `word_delete_elements`, `word_search_replace`, `word_format_text`, `word_format_paragraphs`, `word_list_styles`, `word_modify_style`, `word_set_style`, `word_add_comment`, `word_list_comments`, `word_insert_table`, `word_insert_image`, `word_set_list`, `word_set_header_footer`, `word_add_footnote`, `word_add_hyperlink`, `word_page_setup`, `word_insert_page_break`, `word_set_track_changes` |
| Spreadsheets | `cell_list_sheets`, `cell_read_range`, `cell_write_range`, `cell_get_selection`, `cell_format_range`, `cell_clear_range`, `cell_insert_cells`, `cell_delete_cells`, `cell_manage_sheet`, `cell_add_comment`, `cell_add_chart`, `cell_add_image` |
| Presentations | `slide_list`, `slide_add`, `slide_manage`, `slide_set_text`, `slide_add_text_box`, `slide_format_text`, `slide_edit_shape`, `slide_set_notes`, `slide_add_image`, `slide_set_background`, `slide_set_bullets` |

Formatting covers fonts, sizes, colors, highlight, caps, alignment, line spacing, space before/after, indents and paragraph backgrounds in text documents (per selection, paragraph, search match, whole document, or by changing a style); fonts, colors, borders, alignment, number formats and sizes in spreadsheets; fonts, colors, alignment and line spacing in presentations.

Images can come from a URL, a file on your computer, or a data URL; the server embeds them, so the document server never has to fetch anything.

### API reference

The OnlyOffice Office API has about 2,600 methods; only the common tasks have dedicated tools. For the rest, Claude searches `api_reference` (generated from the OnlyOffice sources, see `mcp-server/scripts/build-api-reference.mjs`) and writes a `run_script`. To match another OnlyOffice version, regenerate it:

```bash
cd mcp-server && node scripts/build-api-reference.mjs v10.0.0.176
```

`run_script` runs any [OnlyOffice Office API](https://api.onlyoffice.com/docs/office-api/get-started/overview/) code in the editor, for everything the other tools do not cover.
