/*
 * Claude Bridge — OnlyOffice plugin, background part.
 *
 * This is a "background" plugin variation: the editor keeps it running for as
 * long as the document is open, whether or not any panel is shown. It owns the
 * connection to the local server (127.0.0.1) and runs the commands it sends
 * against the open document. The panel (panel.html) is UI only: it shows the
 * state pushed from here and sends user actions back.
 *
 * Protocol with the server (JSON over WebSocket):
 *   plugin -> server : { type: "hello", token?, info }
 *   server -> plugin : { type: "pending" }             (unknown browser: the user is asked to approve)
 *   server -> plugin : { type: "welcome", token? }     (token: issued on first approval, stored here)
 *   server closes with 4003 when the user denies the connection, and with 4004
 *   when the user revokes its authorization (the plugin then forgets its token).
 *   server -> plugin : { id, method, params }
 *   plugin -> server : { id, result } | { id, error }
 *
 * Methods: ping, get_info, run_command { code, scope, recalc }, execute_method { name, args }
 *
 * Protocol with the panel (OnlyOffice plugin window messages):
 *   panel -> here : "onPanelReady" | "onPanelAction" { type: "connect" | "disconnect" | "settings" | "log", ... }
 *   here -> panel : "onState" { status, text, hint, log, port, token }
 *
 * Transport: in ONLYOFFICE Desktop Editors, a direct WebSocket to 127.0.0.1.
 * In a browser, the plugin is run by the Claude Bridge Firefox extension, which
 * provides ClaudeBridgeExtensionSocket (ext-bridge.js): its background script
 * holds the connection, which the browser's Local Network Access protection
 * would block from inside the editor.
 */
(function (window) {
  'use strict';

  var PLUGIN_VERSION = '0.8.0';
  var STORAGE_KEY = 'claude-bridge-settings';
  var ICONS = 'resources/%theme-type%(light|dark)/icon%scale%(default).svg';

  var settings = { port: '47615', token: '' };
  var ws = null;
  var wantConnected = false;
  var retryDelay = 1000;
  var retryTimer = null;
  var panelWin = null;

  // State shown by the panel.
  var state = { status: 'off', text: 'Starting…', hint: '', log: [] };

  // ---------- State and panel ----------

  function pushState() {
    if (!panelWin) return;
    try {
      panelWin.command('onState', {
        status: state.status,
        text: state.text,
        hint: state.hint,
        log: state.log,
        port: settings.port,
        token: settings.token
      });
    } catch (e) { /* panel is going away */ }
  }

  function setStatus(status, text) {
    if (state.status !== status || state.text !== text) console.info('[Claude Bridge] status: ' + text);
    state.status = status;
    state.text = text;
    pushState();
  }

  function hint(text) {
    state.hint = text || '';
    pushState();
  }

  function log(msg) {
    console.info('[Claude Bridge] ' + msg);
    state.log.unshift(new Date().toLocaleTimeString() + '  ' + msg);
    if (state.log.length > 50) state.log.length = 50;
    pushState();
  }

  function rawExecuteMethod(name, args, cb) {
    if (window.Asc && window.Asc.plugin && window.Asc.plugin.executeMethod) {
      window.Asc.plugin.executeMethod(name, args || [], cb);
    }
  }

  // Shows the panel. `activate` expands it (or brings it forward); otherwise it
  // only gets its button in the left bar (OnlyOffice 8.3+ honours isActivated).
  function showPanel(activate) {
    if (!(window.Asc && window.Asc.PluginWindow)) return;
    if (panelWin) {
      if (activate && typeof panelWin.activate === 'function') panelWin.activate();
      return;
    }
    var w = new window.Asc.PluginWindow();
    w.attachEvent('onPanelReady', function () { pushState(); });
    w.attachEvent('onPanelAction', onPanelAction);
    panelWin = w;
    w.show({
      url: 'panel.html',
      description: 'Claude Bridge',
      isVisual: true,
      isModal: false,
      isViewer: false,
      EditorsSupport: ['word', 'cell', 'slide'],
      type: 'panel',
      icons: ICONS,
      buttons: [],
      size: [300, 400],
      isActivated: !!activate
    });
  }

  function onPanelAction(a) {
    a = a || {};
    if (a.type === 'connect') {
      if (a.port) settings.port = String(a.port);
      if (a.token !== undefined) settings.token = String(a.token).trim();
      saveSettings();
      retryDelay = 1000;
      connect();
    } else if (a.type === 'disconnect') {
      disconnect();
    } else if (a.type === 'settings') {
      if (a.port) settings.port = String(a.port);
      if (a.token !== undefined) settings.token = String(a.token).trim();
      saveSettings();
      pushState();
    } else if (a.type === 'log' && a.text) {
      log(String(a.text));
    }
  }

  function addToolbarButton() {
    if (!(window.Asc && window.Asc.ButtonToolbar && window.Asc.Buttons)) return;
    try {
      var tab = new window.Asc.ButtonToolbar(null);
      tab.text = 'Claude';
      var btn = new window.Asc.ButtonToolbar(tab);
      btn.text = 'Claude Bridge';
      btn.hint = 'Show the Claude Bridge panel (connection status)';
      btn.icons = ICONS;
      btn.attachOnClick(function () { showPanel(true); });
      window.Asc.Buttons.registerToolbarMenu();
    } catch (e) { /* older editor: the panel is still shown at start */ }
  }

  // ---------- Settings ----------

  function loadSettings() {
    try {
      var s = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
      if (s.port) settings.port = String(s.port);
      if (s.token) settings.token = String(s.token);
    } catch (e) { /* storage unavailable: defaults */ }
  }

  function saveSettings() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (e) { /* storage unavailable: carry on without it */ }
  }

  // ---------- Document info ----------

  // Host name of the editor page this plugin runs in (for example the document
  // server of kDrive), shown by the menu bar app. None in Desktop Editors.
  function editorHost() {
    try { return (document.referrer && new URL(document.referrer).host) || null; } catch (e) { return null; }
  }

  function docInfo() {
    var info = (window.Asc && window.Asc.plugin && window.Asc.plugin.info) || {};
    return {
      editorHost: editorHost(),
      editorType: info.editorType || null,
      documentId: info.documentId || null,
      documentTitle: info.documentTitle || null,
      lang: info.lang || null,
      pluginVersion: PLUGIN_VERSION,
      insideEditor: !!(window.Asc && window.Asc.plugin && window.Asc.plugin.executeMethod)
    };
  }

  // ---------- Commands ----------

  // Editor calls are serialized: OnlyOffice handles one command at a time.
  var queue = Promise.resolve();
  function enqueue(fn) {
    var p = queue.then(fn, fn);
    queue = p.catch(function () {});
    return p;
  }

  // Runs `code` (the source of a JS function) inside the editor with the
  // Document Builder API (`Api`). `scope` is exposed as `Asc.scope`.
  function runCommand(code, scope, recalc) {
    return enqueue(function () {
      return new Promise(function (resolve, reject) {
        if (!(window.Asc && window.Asc.plugin && window.Asc.plugin.callCommand)) {
          reject(new Error('Not running inside an OnlyOffice editor'));
          return;
        }
        window.Asc.scope = scope || {};
        var wrapped =
          'function () {' +
          '  try {' +
          '    var __r = (' + code + ')();' +
          '    return JSON.stringify({ ok: true, value: __r === undefined ? null : __r });' +
          '  } catch (e) {' +
          '    return JSON.stringify({ ok: false, error: String((e && e.message) || e) });' +
          '  }' +
          '}';
        window.Asc.plugin.callCommand(wrapped, false, recalc !== false, function (res) {
          if (typeof res !== 'string') { resolve(res === undefined ? null : res); return; }
          var out;
          try { out = JSON.parse(res); } catch (e) { resolve(res); return; }
          if (out && out.ok === false) reject(new Error(out.error));
          else resolve(out ? out.value : null);
        });
      });
    });
  }

  function executeMethod(name, args) {
    return enqueue(function () {
      return new Promise(function (resolve, reject) {
        if (!(window.Asc && window.Asc.plugin && window.Asc.plugin.executeMethod)) {
          reject(new Error('Not running inside an OnlyOffice editor'));
          return;
        }
        window.Asc.plugin.executeMethod(name, args || [], function (res) {
          resolve(res === undefined ? null : res);
        });
      });
    });
  }

  // The plugin stays generic on purpose: every document action is written in
  // the local server and sent here as code, so new actions never require a
  // plugin update.
  var handlers = {
    ping: function () {
      return Promise.resolve({ pong: true, at: Date.now() });
    },
    get_info: function () {
      return Promise.resolve(docInfo());
    },
    run_command: function (params) {
      if (!params.code) return Promise.reject(new Error('Missing "code"'));
      return runCommand(String(params.code), params.scope, params.recalc);
    },
    execute_method: function (params) {
      if (!params.name) return Promise.reject(new Error('Missing "name"'));
      return executeMethod(String(params.name), params.args || []);
    }
  };

  function handleCommand(msg) {
    var h = handlers[msg.method];
    var p = h ? h(msg.params || {}) : Promise.reject(new Error('Unknown method: ' + msg.method));
    log('← ' + msg.method);
    p.then(function (result) {
      send({ id: msg.id, result: result });
    }, function (err) {
      log('✗ ' + msg.method + ': ' + err.message);
      send({ id: msg.id, error: { message: err.message } });
    });
  }

  // ---------- WebSocket ----------

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function scheduleRetry() {
    if (!wantConnected) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  }

  function connect() {
    clearTimeout(retryTimer);
    var port = parseInt(settings.port, 10);
    var token = settings.token;
    if (!port) { setStatus('off', 'Invalid port'); return; }
    wantConnected = true;

    if (ws) { var prev = ws; ws = null; try { prev.close(); } catch (e) {} }

    var url = 'ws://127.0.0.1:' + port;
    setStatus('wait', 'Connecting…');
    hint('');
    try {
      // In the Firefox extension, its background script holds the connection.
      ws = typeof window.ClaudeBridgeExtensionSocket === 'function'
        ? new window.ClaudeBridgeExtensionSocket(url) : new WebSocket(url);
    } catch (e) {
      log('Cannot open ' + url + ': ' + e.message);
      setStatus('off', 'Connection failed');
      scheduleRetry();
      return;
    }

    var welcomed = false;
    var sock = ws;

    sock.onopen = function () {
      send({ type: 'hello', token: token || null, info: docInfo() });
    };

    sock.onmessage = function (ev) {
      if (sock !== ws) return;
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'pending') {
        setStatus('wait', 'Approve the connection on your computer…');
        log('Waiting for approval (a dialog should be open on your computer)');
        showPanel(true);
        return;
      }
      if (msg.type === 'welcome') {
        welcomed = true;
        retryDelay = 1000;
        if (msg.token) {
          settings.token = msg.token;
          saveSettings();
          log('Approved: this browser is now paired');
        }
        setStatus('on', 'Connected to Claude');
        log('Connected (' + url + ')');
        return;
      }
      if (!welcomed) return;
      if (msg.id !== undefined && msg.method) handleCommand(msg);
    };

    sock.onerror = function () {
      if (sock !== ws) return;
      if (!welcomed) setStatus('wait', 'Waiting for Claude…');
    };

    sock.onclose = function (ev) {
      if (sock !== ws) return;
      ws = null;
      if (ev.code === 4003) {
        wantConnected = false;
        setStatus('off', 'Connection denied');
        log('The connection was denied on your computer. Click Connect to ask again.');
        return;
      }
      if (ev.code === 4004) {
        // The authorization was revoked from the menu bar app: forget the token.
        wantConnected = false;
        settings.token = '';
        saveSettings();
        setStatus('off', 'Access revoked');
        log('Access was revoked on your computer. Click Connect to ask again.');
        return;
      }
      if (welcomed) log('Disconnected from Claude: reconnecting…');
      else if (retryDelay <= 2000) log('Cannot reach the local server yet (is the Claude Bridge server running on this computer?). Retrying in the background.');
      setStatus(wantConnected ? 'wait' : 'off', wantConnected ? (welcomed ? 'Reconnecting…' : 'Waiting for Claude…') : 'Disconnected');
      scheduleRetry();
    };
  }

  function disconnect() {
    wantConnected = false;
    clearTimeout(retryTimer);
    if (ws) { var s = ws; ws = null; try { s.close(); } catch (e) {} }
    hint('');
    setStatus('off', 'Disconnected');
    log('Disconnected. Click Connect to reconnect.');
  }

  // ---------- Startup ----------

  function start() {
    loadSettings();
    addToolbarButton();
    showPanel(false);
    connect(); // connects (or asks for approval) automatically, and keeps reconnecting
  }

  var started = false;
  function startOnce() { if (!started) { started = true; start(); } }

  if (window.Asc && window.Asc.plugin) {
    window.Asc.plugin.init = startOnce;
    // Called when a window of this plugin is closed (its id is `windowId`).
    // Closing the panel only hides the UI: the connection stays up here.
    window.Asc.plugin.button = function (id, windowId) {
      if (!windowId) return;
      if (panelWin && panelWin.id === windowId) panelWin = null;
      rawExecuteMethod('CloseWindow', [windowId]);
    };
  }
})(window);
