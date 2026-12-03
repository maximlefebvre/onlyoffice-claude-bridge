// Popup: the sites where Claude Bridge may run (allow the current tab's
// OnlyOffice editor, remove a site), and the plugin pages' recent console
// output kept by background.js.

// ---------- Sites ----------

const EDITOR_PATH = /\/web-apps\/apps\/[a-z]+\//; // same as background.js
const pattern = (url) => `${url.protocol}//${url.hostname}/*`;
const hostOf = (p) => p.replace(/^[a-z]+:\/\//, '').replace(/\/\*$/, '');
let tabId = null;
let wanted = []; // patterns of this tab's editor frames

async function renderSites() {
  const here = document.getElementById('here');
  const allow = document.getElementById('allow');
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? null;
  const frames = tabId === null ? [] : (await browser.webNavigation.getAllFrames({ tabId }).catch(() => [])) || [];
  wanted = [...new Set(frames.filter((f) => f.frameId !== 0 && EDITOR_PATH.test(f.url))
    .map((f) => { try { return pattern(new URL(f.url)); } catch { return null; } })
    .filter((p) => p && /^https?:/.test(p)))];

  const { origins = [] } = await browser.permissions.getAll();
  const allowed = origins.filter((o) => !o.startsWith('ws:'));
  const missing = wanted.filter((p) => !allowed.includes(p));

  if (!wanted.length) {
    here.textContent = 'No OnlyOffice editor in this tab.';
    allow.hidden = true;
  } else if (missing.length) {
    here.textContent = `OnlyOffice editor found on ${missing.map(hostOf).join(', ')}. Claude Bridge is not allowed there yet.`;
    allow.hidden = false;
  } else {
    here.textContent = `Claude Bridge is allowed on this tab's editor (${wanted.map(hostOf).join(', ')}).`;
    allow.hidden = true;
  }

  const list = document.getElementById('allowed');
  list.textContent = '';
  if (!allowed.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'None yet.';
    list.appendChild(li);
  }
  for (const p of allowed) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = hostOf(p);
    const remove = document.createElement('button');
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      await browser.permissions.remove({ origins: [p] });
      renderSites();
    });
    li.append(name, remove);
    list.appendChild(li);
  }
}

// permissions.request must be called straight from the click. Firefox may
// close the popup while it asks, so the background reloads the tab once granted.
document.getElementById('allow').addEventListener('click', () => {
  browser.runtime.sendMessage({ type: 'reloadAfterGrant', tabId });
  browser.permissions.request({ origins: wanted }).then((granted) => {
    if (granted) renderSites();
    else browser.runtime.sendMessage({ type: 'reloadAfterGrant', tabId: null });
  });
});
renderSites();

// ---------- Log ----------

const out = document.getElementById('log');
let lines = [];

async function render() {
  const logs = await browser.runtime.sendMessage({ type: 'getLogs' });
  lines = logs.map((l) => `${new Date(l.time).toLocaleTimeString()} [${l.page}] ${l.level === 'log' || l.level === 'info' ? '' : `${l.level}: `}${l.text}`);
  out.textContent = '';
  if (!logs.length) { out.textContent = 'Nothing logged yet: open a document in an OnlyOffice editor.'; return; }
  logs.forEach((l, i) => {
    const row = document.createElement('div');
    row.textContent = lines[i];
    if (l.level === 'error' || l.level === 'warn') row.className = l.level;
    out.appendChild(row);
  });
  out.scrollTop = out.scrollHeight;
}

document.getElementById('copy').addEventListener('click', () => navigator.clipboard.writeText(lines.join('\n')));
document.getElementById('clear').addEventListener('click', async () => {
  await browser.runtime.sendMessage({ type: 'clearLogs' });
  render();
});
render();
setInterval(render, 2000);
