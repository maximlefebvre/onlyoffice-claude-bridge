#!/usr/bin/env node
// MCP server for OnlyOffice Claude Bridge.
//
// Claude talks to this server over MCP. The Claude Bridge plugin, running
// inside an OnlyOffice editor, connects to it over a local WebSocket.
//
// Run it once, with --http (the menu bar app or scripts/install-service.sh do):
// it owns the WebSocket and serves MCP over HTTP on 127.0.0.1 to every Claude
// session (bearer token required). There is no stdio mode: without --http it
// prints how to connect over HTTP and exits.
//
// Environment variables:
//   CLAUDE_BRIDGE_PORT             WebSocket port (default 47615)
//   CLAUDE_BRIDGE_MCP_PORT         HTTP MCP port (default 47616)
//   CLAUDE_BRIDGE_ALLOWED_ORIGINS  comma-separated origins allowed to connect
//                                  (default: none; ONLYOFFICE Desktop Editors and
//                                  the Firefox extension are always allowed)
//   CLAUDE_BRIDGE_TIMEOUT_MS       editor call timeout (default 20000)
//   CLAUDE_BRIDGE_GRACE_MS         how long a tool call waits for a document
//                                  that just disconnected to come back (default 6000)

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Bridge, loadToken } from './bridge.mjs';
import { startHttpServer } from './http.mjs';
import { commonTools } from './tools/common.mjs';
import { referenceTools } from './tools/reference.mjs';
import { wordTools } from './tools/word.mjs';
import { cellTools } from './tools/cell.mjs';
import { slideTools } from './tools/slide.mjs';

const VERSION = '0.8.0';
const port = parseInt(process.env.CLAUDE_BRIDGE_PORT || '47615', 10);
const mcpPort = parseInt(process.env.CLAUDE_BRIDGE_MCP_PORT || '47616', 10);
const allowedOrigins = (process.env.CLAUDE_BRIDGE_ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const INSTRUCTIONS = [
  'These tools edit the documents the user has open in OnlyOffice (for example in kDrive), live, through the Claude Bridge plugin.',
  'Start with list_documents to see what is connected. Tools prefixed word_ work on text documents, cell_ on spreadsheets, slide_ on presentations.',
  'Read before editing (word_read_document, cell_read_range, slide_list) and use the indexes they return.',
  'For anything the dedicated tools do not cover, look up the API with api_reference, then use run_script.',
  'Edits are applied immediately in the user\'s document and can be undone with Ctrl/Cmd+Z in the editor. For substantial rewrites of a text document, consider word_set_track_changes so the user can review.',
  'The plugin keeps each open document connected in the background. If no document is connected, ask the user to check that the Claude Bridge Firefox extension is installed (online editors) or the plugin installed (ONLYOFFICE Desktop Editors), that Claude Bridge is enabled under Plugins → Background plugins, then to open its panel (Claude tab → Claude Bridge) and click Connect.',
  'If a tool reports that the port is held by another program or Claude Bridge server, only one server should run: tell the user to stop the other one.',
  'The first time a browser connects, the user approves it in a dialog on their computer. If list_connection_requests shows a pending request (no dialog available), ask the user and only call approve_connection with their explicit answer.',
].join(' ');

const editorOf = { word_: 'word', cell_: 'cell', slide_: 'slide' };

const tools = [...commonTools, ...referenceTools, ...wordTools, ...cellTools, ...slideTools];

// A new MCP server with every tool, driving the given bridge.
function makeServer(bridge) {
  const server = new McpServer({ name: 'onlyoffice-claude-bridge', version: VERSION }, { instructions: INSTRUCTIONS });
  for (const tool of tools) {
    const editor = Object.entries(editorOf).find(([p]) => tool.name.startsWith(p))?.[1];
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema,
        annotations: {
          title: tool.title,
          readOnlyHint: !!tool.readOnly,
          destructiveHint: !!tool.destructive,
          openWorldHint: false,
        },
      },
      async (args = {}) => {
        try {
          const client = tool.noDocument ? null : await bridge.resolve(args.document, editor);
          const result = await tool.run(bridge, client, args);
          const payload = client
            ? { document: { id: client.id, title: client.title, editor: client.editor }, result }
            : result;
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] };
        }
      },
    );
  }
  return server;
}

if (!process.argv.includes('--http')) {
  console.error(`Claude Bridge ${VERSION} runs as one shared server: start it with --http`
    + ' (the menu bar app and scripts/install-service.sh do), then connect Claude over HTTP:\n'
    + `  claude mcp add --scope user --transport http onlyoffice http://127.0.0.1:${mcpPort}/mcp \\\n`
    + '    --header "Authorization: Bearer $(cat ~/.config/onlyoffice-claude-bridge/mcp-token)"\n'
    + 'The stdio mode (one server per Claude session) was removed in 0.7.0.');
  process.exit(1);
}

const { token: pluginToken, file: tokenFile } = loadToken();
const bridge = new Bridge({
  port,
  allowedOrigins,
  token: pluginToken,
  timeoutMs: parseInt(process.env.CLAUDE_BRIDGE_TIMEOUT_MS || '20000', 10),
  graceMs: parseInt(process.env.CLAUDE_BRIDGE_GRACE_MS || '6000', 10),
  version: VERSION,
});
bridge.start();
console.error(`[claude-bridge] token file: ${tokenFile}`);
const shutdown = () => { try { bridge.wss?.close(); } catch {} process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await startHttpServer({
  port: mcpPort,
  token: loadToken('mcp-token').token,
  version: VERSION,
  makeServer: () => makeServer(bridge),
  getStatus: () => bridge.status(),
  decidePairing: (id, allow) => bridge.decidePairing(id, allow),
  revokeDevice: (key) => bridge.revokeDevice(key),
});
console.error(`[claude-bridge] server ${VERSION} ready`);
