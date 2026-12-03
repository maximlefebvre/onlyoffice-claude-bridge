/*
 * Claude Bridge — panel (UI only).
 *
 * The connection lives in the background part of the plugin (plugin.js), which
 * keeps running while this panel is hidden or closed. This panel shows the
 * state it pushes ("onState") and sends user actions back ("onPanelAction").
 */
(function (window) {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var last = null; // last state received from the background part

  function toBackground(name, data) {
    if (window.Asc && window.Asc.plugin && window.Asc.plugin.sendToPlugin) {
      window.Asc.plugin.sendToPlugin(name, data || {});
    }
  }

  function render(s) {
    last = s || {};
    $('dot').className = 'dot ' + ({ on: 'dot-on', wait: 'dot-wait' }[last.status] || 'dot-off');
    $('status').textContent = last.text || '';
    var h = $('hint');
    h.textContent = last.hint || '';
    h.hidden = !last.hint;
    // Do not overwrite a field the user is editing.
    if (document.activeElement !== $('port') && last.port) $('port').value = last.port;
    if (document.activeElement !== $('token')) $('token').value = last.token || '';
    var el = $('log');
    el.textContent = '';
    (last.log || []).forEach(function (line) {
      var div = document.createElement('div');
      div.textContent = line;
      el.appendChild(div);
    });
  }

  function onConnect() {
    toBackground('onPanelAction', { type: 'connect', port: $('port').value, token: $('token').value });
  }

  function onSettingsChange() {
    toBackground('onPanelAction', { type: 'settings', port: $('port').value, token: $('token').value });
  }

  function start() {
    $('connect').onclick = onConnect;
    $('disconnect').onclick = function () { toBackground('onPanelAction', { type: 'disconnect' }); };
    $('port').onchange = onSettingsChange;
    $('token').onchange = onSettingsChange;
    window.Asc.plugin.attachEvent('onState', render);
    toBackground('onPanelReady');
  }

  if (window.Asc && window.Asc.plugin) {
    window.Asc.plugin.init = start;
    window.Asc.plugin.button = function () {};
  }
})(window);
