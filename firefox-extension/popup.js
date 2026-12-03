// Popup: shows the plugin pages' recent console output kept by background.js.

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
