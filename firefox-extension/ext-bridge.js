// Loaded first in each page of the bundled plugin (build.sh adds it). These pages
// are extension pages shown in frames of the editor, so they can talk to the
// extension's background script:
//   - ClaudeBridgeExtensionSocket: a WebSocket stand-in whose connection is held
//     by the background script, which the browser's Local Network Access
//     protection does not block (plugin.js uses it when it exists);
//   - the page's console output and errors go to the background script too, and
//     show in the extension's popup (toolbar button), for diagnosis.

(function () {
  'use strict';
  if (typeof browser === 'undefined' || !browser.runtime || !browser.runtime.connect) return;

  var page = window.location.pathname.split('/').pop() || 'plugin';

  function text(args) {
    return Array.prototype.map.call(args, function (a) {
      if (a instanceof Error) return a.message;
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }).join(' ');
  }

  function post(level, args) {
    try {
      browser.runtime.sendMessage({ type: 'log', page: page, level: level, text: text(args) }).catch(function () {});
    } catch (e) { /* background unavailable */ }
  }

  ['log', 'info', 'warn', 'error'].forEach(function (level) {
    var original = console[level];
    console[level] = function () {
      post(level, arguments);
      return original.apply(console, arguments);
    };
  });
  window.addEventListener('error', function (e) {
    post('error', [e.message + ' (' + (e.filename || '').split('/').pop() + ':' + e.lineno + ')']);
  });
  window.addEventListener('unhandledrejection', function (e) {
    post('error', ['unhandled rejection: ' + ((e.reason && e.reason.message) || e.reason)]);
  });
  post('info', ['page loaded']);

  function ExtensionSocket(url) {
    var self = this;
    this.url = url;
    this.readyState = 0;
    this._port = browser.runtime.connect({ name: 'ws' });
    this._port.onMessage.addListener(function (m) {
      if (m.ev === 'open') { self.readyState = 1; if (self.onopen) self.onopen({}); }
      else if (m.ev === 'message') { if (self.onmessage) self.onmessage({ data: m.data }); }
      else if (m.ev === 'error') { if (self.onerror) self.onerror({}); }
      else if (m.ev === 'close') self._closed(m.code || 1006, m.reason || '');
    });
    this._port.onDisconnect.addListener(function () { self._closed(1006, 'extension disconnected'); });
    this._port.postMessage({ op: 'open', url: url });
  }
  ExtensionSocket.prototype.send = function (data) {
    if (this.readyState === 1) this._port.postMessage({ op: 'send', data: data });
  };
  ExtensionSocket.prototype.close = function () {
    if (this.readyState === 3) return;
    try { this._port.postMessage({ op: 'close' }); } catch (e) { /* already gone */ }
    this._closed(1000, '');
  };
  ExtensionSocket.prototype._closed = function (code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    try { this._port.disconnect(); } catch (e) { /* already gone */ }
    if (this.onclose) this.onclose({ code: code, reason: reason });
  };

  window.ClaudeBridgeExtensionSocket = ExtensionSocket;
})();
