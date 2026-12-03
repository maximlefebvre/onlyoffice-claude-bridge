// MCP over Streamable HTTP on 127.0.0.1.
//
// The server is one long-running process (the menu bar app or a login service)
// that owns the WebSocket the editor plugins connect to. Every Claude session
// connects to it over HTTP and uses the same documents.

import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

const log = (...args) => console.error('[claude-bridge]', ...args);

const MAX_BODY = 8 * 1024 * 1024; // images are sent as data URLs
const SERVER_NAME = 'onlyoffice-claude-bridge';

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function rpcError(res, status, message) {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// Serves MCP on http://127.0.0.1:<port>/mcp. `makeServer()` returns a new,
// unconnected McpServer; each MCP session gets its own, all sharing one bridge.
// `getStatus()` feeds GET /status (bearer token required), used by the menu bar app.
// `decidePairing(id, allow)` backs POST /pairing {id, allow} (same token), with which
// the menu bar app approves or denies a browser's connection request, and
// `revokeDevice(key)` backs POST /devices/revoke {key}, which removes an authorization.
//
// A session stays in `sessions` until its client closes it, which a client that
// exits abruptly never does: the open count keeps growing. The status therefore
// also reports `activeSessions`, the sessions that sent a request in the last
// ACTIVE_WINDOW_MS. Nothing is ever expired, so an idle client keeps its session.
const ACTIVE_WINDOW_MS = 30 * 60 * 1000;

export function startHttpServer({ port, token, version, makeServer, getStatus, decidePairing, revokeDevice }) {
  const host = '127.0.0.1';
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const sessions = new Map(); // MCP session id -> transport
  const lastSeen = new Map(); // MCP session id -> time of its last request (ms)
  const activeSessions = () => {
    const since = Date.now() - ACTIVE_WINDOW_MS;
    let n = 0;
    for (const t of lastSeen.values()) if (t >= since) n++;
    return n;
  };

  const server = createServer(async (req, res) => {
    try {
      const path = (req.url || '').split('?')[0];

      // DNS rebinding protection: only answer to the loopback names.
      if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) {
        return sendJson(res, 403, { error: 'Host not allowed' });
      }
      // MCP clients do not send an Origin header; browsers do. No web page may call this server.
      if (req.headers.origin) return sendJson(res, 403, { error: 'Browser requests are not allowed' });

      if (path === '/health' && req.method === 'GET') {
        return sendJson(res, 200, { name: SERVER_NAME, version, sessions: sessions.size });
      }
      if (path !== '/mcp' && path !== '/status' && path !== '/pairing' && path !== '/devices/revoke') return sendJson(res, 404, { error: 'Not found' });

      const auth = String(req.headers.authorization || '');
      if (!auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), token)) {
        return rpcError(res, 401, 'Missing or wrong bearer token');
      }
      if (path === '/status') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
        return sendJson(res, 200, {
          name: SERVER_NAME, version, pid: process.pid,
          sessions: sessions.size,
          activeSessions: activeSessions(),
          activeWindowMinutes: ACTIVE_WINDOW_MS / 60000,
          ...(getStatus ? getStatus() : {}),
        });
      }
      if (path === '/pairing') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        const { id, allow } = (await readJson(req)) || {};
        if (!Number.isInteger(id) || typeof allow !== 'boolean') {
          return sendJson(res, 400, { error: 'Expected {"id": <integer>, "allow": <boolean>}' });
        }
        if (!decidePairing || !decidePairing(id, allow)) return sendJson(res, 404, { error: `No pending request #${id}` });
        log(`pairing request #${id} ${allow ? 'approved' : 'denied'} from the menu bar app`);
        return sendJson(res, 200, { ok: true });
      }

      if (path === '/devices/revoke') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
        const { key } = (await readJson(req)) || {};
        if (typeof key !== 'string' || !key) return sendJson(res, 400, { error: 'Expected {"key": <string>}' });
        if (!revokeDevice || !revokeDevice(key)) return sendJson(res, 404, { error: 'No such authorization' });
        return sendJson(res, 200, { ok: true });
      }

      const sessionId = req.headers['mcp-session-id'];
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      let transport = sessionId ? sessions.get(String(sessionId)) : null;

      if (!transport) {
        if (sessionId) return rpcError(res, 404, 'Unknown MCP session, reconnect');
        if (req.method !== 'POST' || !isInitializeRequest(body)) {
          return rpcError(res, 400, 'No MCP session: send an initialize request first');
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { sessions.set(id, transport); lastSeen.set(id, Date.now()); log(`MCP session opened (${sessions.size} open)`); },
        });
        transport.onclose = () => {
          lastSeen.delete(transport.sessionId);
          if (transport.sessionId && sessions.delete(transport.sessionId)) log(`MCP session closed (${sessions.size} open)`);
        };
        await makeServer().connect(transport);
      } else {
        lastSeen.set(String(sessionId), Date.now());
      }
      await transport.handleRequest(req, res, body);
    } catch (err) {
      log('HTTP error:', err.message);
      if (!res.headersSent) rpcError(res, err.status || 500, err.message);
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      log(`shared MCP endpoint: http://${host}:${port}/mcp`);
      resolve(server);
    });
  });
}
