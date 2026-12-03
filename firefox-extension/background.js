// Background script:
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
};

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
    const badge = BADGES[msg.state] || BADGES['not-running'];
    const tabId = sender.tab.id;
    browser.browserAction.setBadgeText({ tabId, text: badge.text });
    browser.browserAction.setBadgeBackgroundColor({ tabId, color: badge.color });
    browser.browserAction.setTitle({ tabId, title: msg.detail ? `${badge.title}\n${msg.detail}` : badge.title });
  }
  return undefined;
});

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
      ws.send(m.data);
    } else if (m.op === 'close' && ws) {
      ws.close();
    }
  });
  port.onDisconnect.addListener(() => { if (ws) ws.close(); });
});
