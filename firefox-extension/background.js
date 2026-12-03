// Background script:
//   - runs the content script only on the sites the user allowed (see
//     "Allowed sites" below), and flags editors found on other sites;
//   - shows on the toolbar button of each tab whether the Claude Bridge plugin
//     runs in that tab's OnlyOffice editor;
//   - holds the plugin's WebSocket to the local server (port "ws" from
//     ext-bridge.js): unlike the editor's frames, the extension may reach
//     127.0.0.1 (the editor frames may not, because of Local Network Access);
//   - keeps the plugin pages' recent console output for the popup.

const BADGES = {
  offered: { text: '…', color: '#757575', title: 'Claude Bridge: plugin offered to the OnlyOffice editor' },
  running: { text: 'ON', color: '#2E7D32', title: 'Claude Bridge: plugin running in the OnlyOffice editor' },
  'not-running': { text: '?', color: '#E65100', title: 'Claude Bridge: plugin not running' },
  'not-allowed': { text: '+', color: '#1565C0', title: 'Claude Bridge: OnlyOffice editor found. Click to allow Claude Bridge on this site' },
};

function setBadge(tabId, state, detail) {
  const badge = BADGES[state] || BADGES['not-running'];
  browser.browserAction.setBadgeText({ tabId, text: badge.text });
  browser.browserAction.setBadgeBackgroundColor({ tabId, color: badge.color });
  browser.browserAction.setTitle({ tabId, title: detail ? `${badge.title}\n${detail}` : badge.title });
}

const tabHosts = new Map(); // tab id -> host of the page embedding its editor (from content.js)
browser.tabs.onRemoved.addListener((tabId) => tabHosts.delete(tabId));
const LOCAL_SERVER = /^ws:\/\/127\.0\.0\.1:\d{1,5}$/;
const logs = [];

function addLog(entry) {
  logs.push({ time: Date.now(), ...entry });
  if (logs.length > 300) logs.shift();
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'log') {
    addLog({ tab: sender.tab?.id, page: msg.page, level: msg.level, text: String(msg.text).slice(0, 2000) });
    return undefined;
  }
  if (msg?.type === 'getLogs') return Promise.resolve(logs);
  if (msg?.type === 'clearLogs') { logs.length = 0; return Promise.resolve(true); }
  if (msg?.type === 'status' && sender.tab) {
    addLog({ tab: sender.tab.id, page: 'content', level: 'info', text: `${msg.state}: ${msg.detail || ''}` });
    setBadge(sender.tab.id, msg.state, msg.detail);
  }
  if (msg?.type === 'editorHost' && sender.tab) { tabHosts.set(sender.tab.id, String(msg.host || '')); return undefined; }
  if (msg?.type === 'reloadAfterGrant') { reloadAfterGrant = msg.tabId; return undefined; }
  return undefined;
});

// Fills in the editor's host in the plugin's hello when the plugin could not
// (its pages are extension pages, whose referrer is not the editor's site).
function withEditorHost(data, tab) {
  const host = tabHosts.get(tab);
  if (!host || typeof data !== 'string' || !data.includes('"hello"')) return data;
  try {
    const msg = JSON.parse(data);
    if (msg.type !== 'hello' || !msg.info || msg.info.editorHost) return data;
    msg.info.editorHost = host;
    return JSON.stringify(msg);
  } catch { return data; }
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ws') return;
  const tab = port.sender?.tab?.id;
  let ws = null;
  const send = (m) => { try { port.postMessage(m); } catch { /* page gone */ } };

  port.onMessage.addListener((m) => {
    if (m.op === 'open' && !ws) {
      if (!LOCAL_SERVER.test(m.url)) {
        addLog({ tab, page: 'background', level: 'error', text: `refused to open ${m.url}: not the local server` });
        send({ ev: 'close', code: 4000, reason: 'not the local server' });
        return;
      }
      ws = new WebSocket(m.url);
      ws.onopen = () => { addLog({ tab, page: 'background', level: 'info', text: `connected to ${m.url}` }); send({ ev: 'open' }); };
      ws.onmessage = (e) => send({ ev: 'message', data: e.data });
      ws.onerror = () => send({ ev: 'error' });
      ws.onclose = (e) => {
        addLog({ tab, page: 'background', level: 'info', text: `closed ${m.url} (${e.code}${e.reason ? `, ${e.reason}` : ''})` });
        send({ ev: 'close', code: e.code, reason: e.reason });
      };
    } else if (m.op === 'send' && ws?.readyState === WebSocket.OPEN) {
      ws.send(withEditorHost(m.data, tab));
    } else if (m.op === 'close' && ws) {
      ws.close();
    }
  });
  port.onDisconnect.addListener(() => { if (ws) ws.close(); });
});

// ---------- Allowed sites ----------
//
// The extension asks for no site at install. The popup's "Allow on this site"
// requests the host permission of the tab's OnlyOffice editor frames (an
// optional permission, confirmed by Firefox), and the content script is
// registered for exactly the granted sites. Removing a permission (popup, or
// about:addons → Permissions) unregisters it. Firefox keeps the granted
// permissions, so the list survives restarts without any storage of ours.

// The editor frame (the Docs API's "frameEditor") loads web-apps/apps/<editor>/…
const EDITOR_PATH = /\/web-apps\/apps\/[a-z]+\//;
let registration = null;
let registering = Promise.resolve();
let reloadAfterGrant = null; // tab to reload once the popup's request is granted

async function allowedSites() {
  const { origins = [] } = await browser.permissions.getAll();
  return origins.filter((o) => !o.startsWith('ws:'));
}

function registerContentScript() {
  registering = registering.then(async () => {
    if (registration) { await registration.unregister().catch(() => {}); registration = null; }
    const matches = await allowedSites();
    if (!matches.length) return;
    registration = await browser.contentScripts.register({
      matches, allFrames: true, matchAboutBlank: true, runAt: 'document_start',
      js: [{ file: 'plugin-config.js' }, { file: 'content.js' }],
    });
    addLog({ page: 'background', level: 'info', text: `enabled on ${matches.join(', ')}` });
  }).catch((e) => addLog({ page: 'background', level: 'error', text: `cannot register the content script: ${e}` }));
  return registering;
}

registerContentScript();
browser.permissions.onAdded.addListener(async () => {
  await registerContentScript();
  // The content script must run before the editor starts: reload the tab.
  if (reloadAfterGrant !== null) { browser.tabs.reload(reloadAfterGrant).catch(() => {}); reloadAfterGrant = null; }
});
browser.permissions.onRemoved.addListener(() => registerContentScript());

// An OnlyOffice editor on a site that is not allowed: say so on the button.
browser.webNavigation.onCompleted.addListener(async ({ tabId, frameId, url }) => {
  if (frameId === 0 || !EDITOR_PATH.test(url)) return;
  let pattern;
  try { pattern = `${new URL(url).protocol}//${new URL(url).hostname}/*`; } catch { return; }
  if (!/^https?:/.test(pattern)) return;
  if (!(await browser.permissions.contains({ origins: [pattern] }))) {
    setBadge(tabId, 'not-allowed', new URL(url).hostname);
  }
});
