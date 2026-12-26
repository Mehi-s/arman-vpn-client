/* Arman VPN for LG webOS TV - app logic (ES5, D-pad friendly) */
(function () {
  'use strict';

  var SERVICE_URI = 'luna://com.mehis.armanvpn.service';
  var STATE_POLL_MS = 1800;

  // -------------------------------------------------------------------------
  // Small utilities
  // -------------------------------------------------------------------------

  function byId(id) { return document.getElementById(id); }

  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.appendChild(document.createTextNode(String(text)));
    return e;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function setText(el, text) {
    if (!el) return;
    text = text === undefined || text === null ? '' : String(text);
    if (el.textContent !== text) el.textContent = text;
  }

  function toggleClass(el, cls, on) {
    if (!el) return;
    if (on) el.classList.add(cls); else el.classList.remove(cls);
  }

  // Replaces the class list but keeps the focus ring when el is focused.
  function setClass(el, cls) {
    el.className = cls;
    if (Focus.el === el) el.classList.add('focused');
  }

  function trim(s) { return String(s === undefined || s === null ? '' : s).replace(/^\s+|\s+$/g, ''); }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function fmtClock(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return Math.round(n) + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var v = n / 1024;
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + units[i];
  }

  function fmtRate(n) { return fmtBytes(n || 0) + '/s'; }

  function logErr(e) {
    try { if (window.console && console.error) console.error('[ArmanVPN]', e && e.stack ? e.stack : e); } catch (x) { /* ignore */ }
  }

  function describeNetwork(net) {
    if (!net) return '';
    if (net.kind === 'wifi') return 'Wi-Fi' + (net.ssid ? ' (' + net.ssid + ')' : '');
    if (net.kind === 'wired') return 'Ethernet' + (net.interfaceName ? ' (' + net.interfaceName + ')' : '');
    return net.networkName || '';
  }

  function countsText(map) {
    if (!map) return '';
    var parts = [];
    for (var k in map) {
      if (map.hasOwnProperty(k) && map[k]) parts.push(String(k).replace(/_/g, ' ') + ': ' + map[k]);
    }
    return parts.join(' · ');
  }

  function accountUsageLine(a) {
    var u = a && a.usage;
    if (u) {
      if (u.unlimited) return 'Unlimited quota';
      if (u.limit_bytes > 0) {
        var pct = Number(a.used_percent);
        if (!(pct >= 0)) pct = Math.max(0, Math.min(100, (u.limit_bytes - (u.remaining_bytes || 0)) / u.limit_bytes * 100));
        var used = Math.max(0, u.limit_bytes - (u.remaining_bytes || 0));
        return fmtBytes(used) + ' of ' + fmtBytes(u.limit_bytes) + ' used (' + Math.round(pct) + '%)';
      }
    }
    if (a && Number(a.used_percent) > 0) return Math.round(Number(a.used_percent)) + '% of quota used';
    return '';
  }

  function statusBadge(status) {
    var s = String(status || '').toLowerCase();
    if (!s) return null;
    if (s === 'ready' || s === 'ok' || s === 'active') return h('span', 'badge green', 'Ready');
    if (s === 'disabled' || s === 'off') return h('span', 'badge', 'Disabled');
    if (s === 'needs_reauth' || s === 'reauth' || s === 'reauth_required' || s === 'expired' || s === 'error' || s === 'failed' || s === 'unavailable') {
      return h('span', 'badge red', s.replace(/_/g, ' '));
    }
    return h('span', 'badge amber', s.replace(/_/g, ' '));
  }

  // -------------------------------------------------------------------------
  // Toast
  // -------------------------------------------------------------------------

  var toastTimer = null;
  function toast(text, ms) {
    var t = byId('toast');
    if (!t) return;
    t.textContent = text;
    t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, ms || 2800);
  }

  // -------------------------------------------------------------------------
  // Luna / core API bridge
  // -------------------------------------------------------------------------

  function luna(method, params, timeoutMs, cb) {
    var finished = false;
    var timer = setTimeout(function () {
      finish({ returnValue: false, errorText: 'no answer from the VPN service', timeout: true });
    }, timeoutMs || 25000);
    function finish(res) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cb(res || { returnValue: false, errorText: 'empty reply from the VPN service' });
    }
    try {
      if (!window.webOS || !webOS.service || !webOS.service.request) {
        return finish({ returnValue: false, errorText: 'The webOS service bridge is not available.' });
      }
      webOS.service.request(SERVICE_URI, {
        method: method,
        parameters: params || {},
        onSuccess: function (res) { finish(res); },
        onFailure: function (err) { finish(err || { returnValue: false, errorText: 'service call failed' }); }
      });
    } catch (e) {
      finish({ returnValue: false, errorText: String((e && e.message) || e) });
    }
  }

  function api(method, apiPath, body, cb, timeoutMs) {
    var params = { method: method, path: apiPath };
    if (body !== undefined && body !== null) params.body = body;
    luna('api', params, timeoutMs || 25000, function (res) {
      if (res && res.returnValue) return cb(null, res.data, res);
      var msg = (res && res.errorText) || 'request failed';
      if (res && res.status) msg += ' (HTTP ' + res.status + ')';
      cb(msg, res && res.data, res);
    });
  }

  // -------------------------------------------------------------------------
  // Focus engine (spatial navigation for the TV remote)
  // -------------------------------------------------------------------------

  var Focus = {
    el: null,
    key: '',
    set: function (el) {
      if (!el) { this.clear(); return; }
      if (this.el === el) { this.ensureVisible(el); return; }
      if (this.el) { try { this.el.classList.remove('focused'); } catch (e) { /* ignore */ } }
      this.el = el;
      el.classList.add('focused');
      this.key = el.getAttribute('data-fk') || '';
      this.ensureVisible(el);
    },
    clear: function () {
      if (this.el) { try { this.el.classList.remove('focused'); } catch (e) { /* ignore */ } }
      this.el = null;
      this.key = '';
    },
    ensureVisible: function (el) {
      try {
        var p = el.parentNode;
        while (p && p !== document.body) {
          if (p.classList && p.classList.contains('scroll') && p.scrollHeight > p.clientHeight + 8) {
            var er = el.getBoundingClientRect();
            var sr = p.getBoundingClientRect();
            var pad = 18;
            if (er.top < sr.top + pad) p.scrollTop -= (sr.top + pad - er.top);
            else if (er.bottom > sr.bottom - pad) p.scrollTop += (er.bottom - (sr.bottom - pad));
            break;
          }
          p = p.parentNode;
        }
      } catch (e) { /* ignore */ }
    }
  };

  function isFocusable(el) {
    if (!el || !document.body.contains(el)) return false;
    if (el.getAttribute('data-disabled') === '1') return false;
    try {
      var cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    } catch (e) { /* ignore */ }
    var r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  }

  function collectFocusables(scope) {
    var all = scope.querySelectorAll('.f');
    var out = [];
    for (var i = 0; i < all.length; i++) {
      if (isFocusable(all[i])) out.push(all[i]);
    }
    return out;
  }

  function findFk(scope, key) {
    if (!key || !scope) return null;
    var all = scope.querySelectorAll('[data-fk]');
    for (var i = 0; i < all.length; i++) {
      if (all[i].getAttribute('data-fk') === key) return all[i];
    }
    return null;
  }

  function focusFirstIn(scope) {
    var au = scope.querySelector('[data-autofocus]');
    if (au && isFocusable(au)) { Focus.set(au); return true; }
    var all = collectFocusables(scope);
    if (all.length) { Focus.set(all[0]); return true; }
    return false;
  }

  function moveFocus(dir) {
    var cur = Focus.el;
    var top = Dialogs.top();
    var scope = top ? top.el : byId('app');
    if (!cur || !document.body.contains(cur) || !(cur === scope || scope.contains(cur))) {
      focusFirstIn(scope);
      return;
    }
    var list = collectFocusables(scope);
    if (!list.length) return;
    var cr = cur.getBoundingClientRect();
    var cx = cr.left + cr.width / 2;
    var cy = cr.top + cr.height / 2;
    var best = null;
    var bestScore = Infinity;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === cur) continue;
      var r = el.getBoundingClientRect();
      var x = r.left + r.width / 2;
      var y = r.top + r.height / 2;
      var dx = x - cx;
      var dy = y - cy;
      var primary, secondary;
      if (dir === 'left' || dir === 'right') {
        var hx = dir === 'left' ? -dx : dx;
        if (hx < 4) continue;
        primary = hx;
        secondary = Math.abs(dy);
        var vOverlap = Math.min(cr.bottom, r.bottom) - Math.max(cr.top, r.top);
        if (secondary > 0 && vOverlap < Math.min(cr.height, r.height) * 0.2) secondary *= 6;
      } else {
        var vy = dir === 'up' ? -dy : dy;
        if (vy < 4) continue;
        primary = vy;
        secondary = Math.abs(dx);
      }
      var score = primary + secondary * 2.4;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) Focus.set(best);
  }

  function activate(el) {
    if (!el) return;
    if (el.getAttribute('data-disabled') === '1') {
      toast(el.getAttribute('data-why') || 'Not available right now');
      return;
    }
    if (el._activate) {
      try { el._activate(); } catch (e) { logErr(e); toast('Something went wrong: ' + ((e && e.message) || e), 4000); }
      return;
    }
    try { el.click(); } catch (e2) { /* ignore */ }
  }

  function btn(label, cls, onClick) {
    var b = h('button', 'f btn ' + (cls || ''), label);
    b.type = 'button';
    b._activate = function () {
      if (b.getAttribute('data-disabled') === '1') {
        toast(b.getAttribute('data-why') || 'Not available right now');
        return;
      }
      onClick(b);
    };
    return b;
  }

  function setDisabled(el, dis, why) {
    if (!el) return;
    el.setAttribute('data-disabled', dis ? '1' : '0');
    if (why !== undefined) el.setAttribute('data-why', why || '');
    toggleClass(el, 'dim', !!dis);
  }

  // -------------------------------------------------------------------------
  // Dialog stack
  // -------------------------------------------------------------------------

  var Dialogs = {
    stack: [],
    top: function () { return this.stack.length ? this.stack[this.stack.length - 1] : null; }
  };

  function openDialog(el, opts) {
    opts = opts || {};
    var entry = {
      el: el,
      cleanup: opts.cleanup || null,
      modal: !!opts.modal,
      prevEl: Focus.el,
      prevKey: Focus.key
    };
    Dialogs.stack.push(entry);
    var overlay = byId('overlay');
    var root = byId('dialogRoot');
    overlay.classList.remove('hidden');
    clear(root);
    root.appendChild(el);
    if (!focusFirstIn(el)) Focus.clear();
    return entry;
  }

  function closeDialog(force) {
    var entry = Dialogs.top();
    if (!entry) return;
    if (!force && entry.modal) return;
    Dialogs.stack.pop();
    if (entry.cleanup) {
      try { entry.cleanup(); } catch (e) { logErr(e); }
    }
    var root = byId('dialogRoot');
    var overlay = byId('overlay');
    var prev = Dialogs.top();
    if (prev) {
      clear(root);
      root.appendChild(prev.el);
      if (!focusFirstIn(prev.el)) Focus.clear();
    } else {
      clear(root);
      overlay.classList.add('hidden');
      restoreFocus(entry.prevEl, entry.prevKey);
    }
  }

  function restoreFocus(prevEl, prevKey) {
    if (prevEl && document.body.contains(prevEl) && isFocusable(prevEl) && prevEl.className.indexOf('f') >= 0) {
      Focus.set(prevEl);
      return;
    }
    if (prevKey) {
      var el = findFk(byId('app'), prevKey);
      if (el && isFocusable(el)) { Focus.set(el); return; }
    }
    var scr = byId('screen');
    var list = scr ? collectFocusables(scr) : [];
    if (list.length) { Focus.set(list[0]); return; }
    Focus.set(activeTabEl());
  }

  function infoDialog(title, text, opts) {
    opts = opts || {};
    var el = h('div', 'dialog');
    el.appendChild(h('div', 'dlgTitle', title || ''));
    if (text) {
      var b = h('div', 'dlgBody');
      b.appendChild(h('div', 'dlgText', text));
      el.appendChild(b);
    }
    var btns = h('div', 'dlgBtns');
    var ok = btn(opts.ok || 'OK', 'primary', function () {
      closeDialog(true);
      if (opts.onOk) opts.onOk();
    });
    ok.setAttribute('data-fk', 'dlg:ok');
    ok.setAttribute('data-autofocus', '1');
    btns.appendChild(ok);
    el.appendChild(btns);
    return openDialog(el, opts);
  }

  function confirmDialog(title, text, o) {
    o = o || {};
    var el = h('div', 'dialog');
    el.appendChild(h('div', 'dlgTitle', title || ''));
    var b = h('div', 'dlgBody');
    b.appendChild(h('div', 'dlgText', text || ''));
    el.appendChild(b);
    var btns = h('div', 'dlgBtns');
    var no = btn(o.no || 'Cancel', '', function () {
      closeDialog(true);
      if (o.onNo) o.onNo();
    });
    no.setAttribute('data-fk', 'dlg:no');
    var yes = btn(o.yes || 'OK', o.danger ? 'danger' : 'primary', function () {
      closeDialog(true);
      if (o.onYes) o.onYes();
    });
    yes.setAttribute('data-fk', 'dlg:yes');
    if (o.danger) no.setAttribute('data-autofocus', '1'); else yes.setAttribute('data-autofocus', '1');
    btns.appendChild(no);
    btns.appendChild(yes);
    el.appendChild(btns);
    return openDialog(el, o);
  }

  function openBusyDialog(title, text) {
    var el = h('div', 'dialog');
    el.appendChild(h('div', 'dlgTitle', title || 'Please wait…'));
    var b = h('div', 'dlgBody');
    var t = h('div', 'dlgText');
    t.appendChild(h('span', 'spinner'));
    t.appendChild(document.createTextNode(text || ''));
    b.appendChild(t);
    el.appendChild(b);
    return openDialog(el, { modal: true });
  }

  // -------------------------------------------------------------------------
  // On-screen keyboard (D-pad text entry)
  // -------------------------------------------------------------------------

  function openKeyboard(opts) {
    opts = opts || {};
    var value = opts.value || '';
    var upper = false;
    var finished = false;
    var el = h('div', 'dialog wide');
    el.appendChild(h('div', 'dlgTitle', opts.title || 'Enter text'));
    if (opts.hint) el.appendChild(h('div', 'dlgHint', opts.hint));
    var disp = h('div', 'kbDisplay');
    el.appendChild(disp);
    var grid = h('div', 'kbGrid');
    el.appendChild(grid);

    function renderDisplay() {
      clear(disp);
      if (!value) {
        if (opts.mask) disp.appendChild(h('span', 'ph', 'Use the keys below, then press Done'));
        return;
      }
      if (opts.mask) {
        var dots = '';
        for (var i = 0; i < value.length; i++) dots += '\u2022';
        disp.appendChild(document.createTextNode(dots + '  (' + value.length + ')'));
      } else {
        disp.appendChild(document.createTextNode(value));
      }
    }

    function press(ch) {
      if (value.length >= 200) return;
      value += ch;
      renderDisplay();
    }

    function backspace() {
      value = value.slice(0, value.length - 1);
      renderDisplay();
    }

    function done() {
      finished = true;
      var v = value;
      var cb = opts.done;
      closeDialog(true);
      if (cb) cb(v);
    }

    function key(label, fk, cls, fn) {
      var k = h('div', 'f kbKey ' + (cls || ''), label);
      k.setAttribute('data-fk', fk);
      k._activate = fn;
      return k;
    }

    function addRow(keys) {
      var row = h('div', 'kbRow');
      for (var i = 0; i < keys.length; i++) {
        (function (ch) {
          row.appendChild(key(ch, 'kb:' + ch, '', function () { press(ch); }));
        })(keys[i]);
      }
      grid.appendChild(row);
    }

    function letters(s) {
      var a = s.split('');
      var out = [];
      for (var i = 0; i < a.length; i++) out.push(upper ? a[i].toUpperCase() : a[i]);
      return out;
    }

    function layout() {
      clear(grid);
      if (opts.digits) {
        addRow(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
        var r = h('div', 'kbRow');
        r.appendChild(key('Del', 'kb:back', 'wide dark', backspace));
        r.appendChild(key('Cancel', 'kb:cancel', 'accent', function () { closeDialog(true); }));
        r.appendChild(key('Done', 'kb:done', 'wide accent', done));
        grid.appendChild(r);
        return;
      }
      addRow(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
      addRow(letters('qwertyuiop'));
      addRow(letters('asdfghjkl').concat(['@']));
      addRow(letters('zxcvbnm').concat(['.', '_', '-']));
      var f = h('div', 'kbRow');
      f.appendChild(key(upper ? 'abc' : 'ABC', 'kb:shift', 'dark', function () {
        upper = !upper;
        var prevKey = Focus.key;
        layout();
        var again = findFk(el, prevKey);
        if (again) Focus.set(again);
      }));
      f.appendChild(key('Del', 'kb:back', 'dark', backspace));
      f.appendChild(key('Space', 'kb:space', 'wider dark', function () { press(' '); }));
      f.appendChild(key('Cancel', 'kb:cancel', '', function () { closeDialog(true); }));
      f.appendChild(key('Done', 'kb:done', 'wider accent', done));
      grid.appendChild(f);
    }

    renderDisplay();
    layout();
    openDialog(el, {
      cleanup: function () {
        if (!finished) { /* cancelled: nothing to clean */ }
      }
    });
  }

  // -------------------------------------------------------------------------
  // App state
  // -------------------------------------------------------------------------

  var S = {
    state: null,
    stateErr: '',
    stateAt: 0,
    busy: false,
    tab: '',
    mod: null
  };

  var TABS = [];
  var MODS = {};

  function refreshState() {
    if (S.busy) return;
    S.busy = true;
    luna('getState', {}, 8000, function (res) {
      S.busy = false;
      if (res && res.returnValue) {
        S.state = res;
        S.stateErr = '';
        S.stateAt = Date.now();
      } else {
        S.stateErr = (res && (res.errorText || res.errorCode)) || 'no answer from the VPN service';
      }
      onStateUpdate();
    });
  }

  function onStateUpdate() {
    renderChrome();
    if (S.mod && S.mod.onState) {
      try { S.mod.onState(S.state); } catch (e) { logErr(e); }
    }
  }

  function statusInfo(st, localOp) {
    var svc = (st && st.service) || {};
    var sysp = (st && st.systemProxy) || {};
    var stt = st && st.status;
    var sttState = (stt && stt.state) || {};
    var phase = sttState.phase || '';
    var code = sttState.code || '';
    var message = sttState.message || '';
    var failure = (stt && stt.connect_failure) || '';
    var op = localOp || svc.op || '';
    var info = {
      tone: 'off', title: 'Disconnected', chip: 'Disconnected',
      detail: 'The VPN is off. Your TV uses its normal internet connection.',
      phase: phase, code: code, op: op, busy: !!op
    };

    if (svc.initError && !op) {
      info.tone = 'error'; info.title = 'Service problem'; info.chip = 'Service error';
      info.detail = svc.initError;
      return info;
    }
    if (op === 'connect' || op === 'autoConnect') {
      info.tone = 'busy'; info.title = 'Connecting\u2026'; info.chip = 'Connecting\u2026';
      info.detail = 'Starting the VPN core and checking your account.';
      return info;
    }
    if (op === 'disconnect') {
      info.tone = 'busy'; info.title = 'Disconnecting\u2026'; info.chip = 'Disconnecting\u2026';
      info.detail = 'Turning the VPN off and restoring the TV proxy.';
      return info;
    }
    if (op === 'repair') {
      info.tone = 'busy'; info.title = 'Repairing\u2026'; info.chip = 'Repairing\u2026';
      info.detail = 'Resetting the TV system proxy.';
      return info;
    }
    if (!st) {
      info.tone = 'off'; info.title = 'Connecting to the VPN service\u2026'; info.chip = 'Starting\u2026';
      info.detail = 'Waiting for the Arman VPN service on this TV.';
      return info;
    }
    if (!svc.coreRunning) {
      if (sysp.restorePending) {
        info.detail = 'The VPN is off. The old TV proxy setting will be restored when the original network is back (Settings \u2192 Repair internet).';
      }
      return info;
    }
    if (!stt) {
      info.tone = st.coreError ? 'error' : 'busy';
      info.title = st.coreError ? 'Core not responding' : 'Starting\u2026';
      info.chip = st.coreError ? 'Core problem' : 'Starting\u2026';
      info.detail = st.coreError || 'The VPN core is running but does not answer yet.';
      return info;
    }
    if (phase === 'running') {
      info.tone = 'on'; info.title = 'Connected'; info.chip = 'Connected';
      var loc = (stt.proxy && (stt.proxy.country_name || stt.proxy.country_code)) || stt.selection_name || '';
      info.detail = 'Your TV traffic is going through the VPN' + (loc ? ' (' + loc + ').' : '.');
      return info;
    }
    if (phase === 'starting' || stt.connect_pending) {
      info.tone = 'busy'; info.title = 'Connecting\u2026'; info.chip = 'Connecting\u2026';
      info.detail = message || 'Opening the secure tunnel. This can take up to half a minute.';
      return info;
    }
    if (phase === 'waiting') {
      if (code === 'no_accounts') {
        info.tone = 'warn'; info.title = 'No account yet'; info.chip = 'Add an account';
        info.detail = 'Open the Accounts tab, add your Firefox account, then connect.';
        return info;
      }
      if (code === 'no_usable_account') {
        info.tone = 'warn'; info.title = 'No usable account'; info.chip = 'Account problem';
        info.detail = message || 'None of your accounts can be used right now. Check the Accounts tab.';
        return info;
      }
      info.tone = 'busy'; info.title = 'Waiting for network'; info.chip = 'Waiting for network';
      info.detail = message || 'The TV has no internet connection. The VPN starts when the network is back.';
      return info;
    }
    if (phase === 'error') {
      info.tone = 'error'; info.title = 'Could not connect'; info.chip = 'Connection failed';
      info.detail = failure || message || code || 'The VPN proxy could not start.';
      return info;
    }
    if (phase === 'off') {
      info.detail = failure ? ('The VPN is off. Last problem: ' + failure) : 'The VPN is off. Your TV uses its normal internet connection.';
      return info;
    }
    return info;
  }

  function renderChrome() {
    var chip = byId('statusChip');
    var text = byId('chipText');
    if (!chip || !text) return;
    var cls = 'st-off';
    var label = 'Starting\u2026';
    if (S.stateErr && (!S.state || Date.now() - S.stateAt > 6000)) {
      cls = 'st-error';
      label = S.state ? 'Service unavailable' : 'Starting\u2026';
    } else if (S.state) {
      var info = statusInfo(S.state, null);
      label = info.chip;
      cls = 'st-' + (info.tone === 'on' ? 'on' : info.tone === 'busy' ? 'busy' : info.tone === 'warn' ? 'warn' : info.tone === 'error' ? 'error' : 'off');
    }
    chip.className = cls;
    setText(text, label);
  }

  // -------------------------------------------------------------------------
  // Tabs
  // -------------------------------------------------------------------------

  function initTabs() {
    var btns = document.querySelectorAll('#tabs .tab');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        var id = b.getAttribute('data-tab');
        b.setAttribute('data-fk', 'tab:' + id);
        b._activate = function () { switchTab(id); };
        TABS.push({ id: id, btn: b });
      })(btns[i]);
    }
  }

  function activeTabEl() {
    for (var i = 0; i < TABS.length; i++) {
      if (TABS[i].id === S.tab) return TABS[i].btn;
    }
    return TABS.length ? TABS[0].btn : null;
  }

  function switchTab(id) {
    var mod = MODS[id];
    if (!mod) return;
    if (S.mod && S.mod.deactivate) {
      try { S.mod.deactivate(); } catch (e) { logErr(e); }
    }
    S.tab = id;
    for (var i = 0; i < TABS.length; i++) toggleClass(TABS[i].btn, 'active', TABS[i].id === id);
    var scr = byId('screen');
    clear(scr);
    S.mod = mod;
    mod.mount(scr);
    if (mod.activate) {
      try { mod.activate(); } catch (e2) { logErr(e2); }
    }
    if (!Focus.el || !document.body.contains(Focus.el)) {
      var list = collectFocusables(scr);
      if (list.length) Focus.set(list[0]);
      else Focus.set(activeTabEl());
    } else {
      Focus.set(Focus.el);
    }
    renderChrome();
    if (mod.onState) {
      try { mod.onState(S.state); } catch (e3) { logErr(e3); }
    }
  }

  // -------------------------------------------------------------------------
  // Home tab
  // -------------------------------------------------------------------------

  var HomeMod = (function () {
    var mounted = false;
    var hero, hStatus, hDetail, powerBtn, testBtn, banner;
    var hIp, hIpSub, hLoc, hLocSub, hTraffic, hTrafficSub;
    var hAccount, hAccountSub, hUsageBar, hUsageText, hProxy, hProxySub;
    var localOp = '';
    var testing = false;
    var hadState = false;

    function mount(root) {
      mounted = true;
      var page = h('div', 'page');

      hero = h('div', 'card hero h-off');
      var ring = h('div', 'heroRing');
      ring.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z"/><path d="M9 12l2 2 4-4"/></svg>';
      hero.appendChild(ring);
      var txt = h('div', 'heroText');
      hStatus = h('div', 'heroStatus', 'Connecting to the VPN service\u2026');
      hDetail = h('div', 'heroDetail', '');
      txt.appendChild(hStatus);
      txt.appendChild(hDetail);
      hero.appendChild(txt);
      var btns = h('div', 'heroBtns');
      powerBtn = btn('Please wait\u2026', 'big primary', onPower);
      powerBtn.setAttribute('data-fk', 'home:power');
      testBtn = btn('Test connection', 'big', onTest);
      testBtn.setAttribute('data-fk', 'home:test');
      btns.appendChild(powerBtn);
      btns.appendChild(testBtn);
      hero.appendChild(btns);
      page.appendChild(hero);

      banner = h('div', 'banner hidden');
      page.appendChild(banner);

      var grid = h('div', 'grid3');
      function stat(label) {
        var c = h('div', 'card stat');
        c.appendChild(h('div', 'statLabel', label));
        var v = h('div', 'statValue', '\u2014');
        var s = h('div', 'statSub', '');
        c.appendChild(v);
        c.appendChild(s);
        grid.appendChild(c);
        return { v: v, s: s };
      }
      var sIp = stat('Exit IP'); hIp = sIp.v; hIpSub = sIp.s;
      var sLoc = stat('Location'); hLoc = sLoc.v; hLocSub = sLoc.s;
      var sTr = stat('Traffic'); hTraffic = sTr.v; hTrafficSub = sTr.s;
      page.appendChild(grid);

      var rowAcc = h('div', 'card rowCard');
      var main = h('div', 'rowMain');
      main.appendChild(h('div', 'statLabel', 'Active account'));
      hAccount = h('div', 'rowValue', '\u2014');
      hAccountSub = h('div', 'rowSub', '');
      main.appendChild(hAccount);
      main.appendChild(hAccountSub);
      rowAcc.appendChild(main);
      var uw = h('div', 'usageWrap');
      var ub = h('div', 'usageBar');
      hUsageBar = h('div', 'usageFill');
      ub.appendChild(hUsageBar);
      uw.appendChild(ub);
      hUsageText = h('div', 'usageText', '');
      uw.appendChild(hUsageText);
      rowAcc.appendChild(uw);
      page.appendChild(rowAcc);

      var rowPx = h('div', 'card rowCard');
      var main2 = h('div', 'rowMain');
      main2.appendChild(h('div', 'statLabel', 'TV system proxy'));
      hProxy = h('div', 'rowValue', '\u2014');
      hProxySub = h('div', 'rowSub', '');
      main2.appendChild(hProxy);
      main2.appendChild(hProxySub);
      rowPx.appendChild(main2);
      page.appendChild(rowPx);

      root.appendChild(page);
      render(S.state);
    }

    function activate() { /* state poll is global */ }

    function deactivate() { mounted = false; }

    function onState(st) { if (mounted) render(st); }

    function render(st) {
      if (!hero) return;
      var info = statusInfo(st, localOp);
      var busy = !!localOp || info.busy;
      hero.className = 'card hero h-' + (st ? info.tone : 'off');
      setText(hStatus, info.title);
      setText(hDetail, info.detail);

      if (busy || !st) {
        setText(powerBtn, 'Please wait\u2026');
        setClass(powerBtn, 'f btn big primary');
        setDisabled(powerBtn, true, 'Please wait, the VPN is busy');
      } else if (st.service.coreRunning && (info.tone === 'on' || info.phase === 'starting' || info.phase === 'waiting')) {
        setText(powerBtn, 'Disconnect');
        setClass(powerBtn, 'f btn big' + (info.tone === 'on' ? ' danger' : ''));
        setDisabled(powerBtn, false);
      } else {
        setText(powerBtn, 'Connect');
        setClass(powerBtn, 'f btn big primary');
        setDisabled(powerBtn, false);
      }

      if (busy || !st || info.phase !== 'running') {
        setText(testBtn, 'Test connection');
        setDisabled(testBtn, true, info.phase !== 'running' ? 'Connect to the VPN first' : 'Not available right now');
      } else {
        setText(testBtn, testing ? 'Testing\u2026' : 'Test connection');
        setDisabled(testBtn, testing, 'A connection test is already running');
      }

      var bMsg = '';
      var bBad = false;
      if (st) {
        if (st.service && st.service.initError) {
          bMsg = st.service.initError; bBad = true;
        } else if (st.coreError && st.service && st.service.coreRunning) {
          bMsg = 'The VPN core is not answering: ' + st.coreError; bBad = true;
        } else if (st.systemProxy && st.systemProxy.restorePending) {
          bMsg = 'The TV proxy could not be restored yet: ' + (st.systemProxy.restoreMessage || 'the network changed') +
            '. It is restored automatically when the original network is back, or use Settings \u2192 Repair internet.';
        }
      }
      if (bMsg) { setText(banner, bMsg); banner.className = 'banner' + (bBad ? ' bad' : ''); }
      else banner.className = 'banner hidden';

      var stt = st && st.status;
      if (stt) {
        renderStats(stt, info);
      } else {
        setText(hIp, '\u2014'); setText(hIpSub, st ? 'The VPN is off' : '');
        setText(hLoc, '\u2014'); setText(hLocSub, '');
        setText(hTraffic, '\u2014'); setText(hTrafficSub, '');
      }

      if (stt && stt.active_account) {
        var acc = stt.active_account;
        setText(hAccount, acc.name || acc.email || 'Account');
        var bits = [];
        if (acc.name && acc.email) bits.push(acc.email);
        if (acc.status) bits.push(String(acc.status).replace(/_/g, ' '));
        if (acc.reason) bits.push(acc.reason);
        setText(hAccountSub, bits.join(' \u00b7 '));
        var pct = Math.max(0, Math.min(100, Number(acc.used_percent) || 0));
        hUsageBar.style.width = pct + '%';
        toggleClass(hUsageBar, 'high', pct >= 80);
        setText(hUsageText, accountUsageLine(acc));
      } else {
        setText(hAccount, '\u2014');
        setText(hAccountSub, stt ? (countsText(stt.accounts) || 'No active account') : (st ? 'The VPN is off' : ''));
        hUsageBar.style.width = '0%';
        toggleClass(hUsageBar, 'high', false);
        setText(hUsageText, '');
      }

      var sp = (st && st.systemProxy) || {};
      var pTitle = 'Not set';
      var pSub = '';
      if (sp.state === 'applied') {
        pTitle = 'Active' + (sp.network ? ' on ' + describeNetwork(sp.network) : '');
        pSub = 'TV HTTP proxy \u2192 ' + (sp.target || '127.0.0.1:10810');
      } else if (sp.state === 'prepared' || sp.state === 'applying') {
        pTitle = 'Applying\u2026';
        pSub = 'TV HTTP proxy \u2192 ' + (sp.target || '127.0.0.1:10810');
      } else if (st) {
        pTitle = 'Not set';
        pSub = 'The TV uses its direct connection';
      } else {
        pTitle = '\u2014';
      }
      if (sp.restorePending) pTitle = 'Restore pending';
      if (sp.restorePending && sp.restoreMessage) pSub = sp.restoreMessage;
      setText(hProxy, pTitle);
      setText(hProxySub, pSub);

      // First state arriving (or opening the tab from the Home tab button):
      // move focus from the tab bar onto the primary action.
      if (!hadState && st) {
        hadState = true;
        if (Focus.key === 'tab:home' && powerBtn.getAttribute('data-disabled') !== '1') Focus.set(powerBtn);
      }
    }

    function renderStats(stt, info) {
      var px = stt.proxy || {};

      // Exit IP: fresh test result > last stored test > live exit probe.
      var ip = '';
      var ipSub = '';
      if (testing) {
        ip = 'Testing\u2026';
        ipSub = 'Checking the exit through the VPN';
      } else {
        var lt = stt.last_test || null;
        if (lt && lt.ok) {
          ip = lt.exit_ipv4 || lt.exit_ipv6 || '\u2014';
          ipSub = [lt.exit_country, lt.exit_city].filter(Boolean).join(', ');
          if (lt.total_ms) ipSub += (ipSub ? ' \u00b7 ' : '') + lt.total_ms + ' ms';
        } else if (lt && lt.error) {
          ip = 'Test failed';
          ipSub = lt.error;
        }
        if (!ip && stt.exit) {
          var ex = stt.exit;
          ip = ex.ipv4 || ex.ipv6 || '';
          ipSub = [ex.country_name || ex.country_code, ex.city].filter(Boolean).join(', ');
        }
        if (!ip) {
          ip = '\u2014';
          ipSub = info.phase === 'running' ? 'Press Test connection' : 'Not connected';
        }
      }
      setText(hIp, ip);
      setText(hIpSub, ipSub);

      // Location.
      var locName = '';
      var locSub = '';
      if (info.phase === 'running' || px.country_name || px.country_code) {
        locName = px.country_name || px.country_code || '';
        locSub = [px.city_name, px.transport ? String(px.transport).toUpperCase() + ' transport' : ''].filter(Boolean).join(' \u00b7 ');
      } else {
        var sel = String(stt.selection || '').trim().toLowerCase();
        if (stt.warp && (stt.warp.chosen || stt.warp.only)) locName = 'WARP';
        else if (sel === 'fastest') locName = 'Fastest';
        else if (sel && sel !== 'rec') locName = stt.selection_name || sel.toUpperCase();
        else locName = 'Recommended';
        locSub = 'Chosen location (VPN off)';
      }
      setText(hLoc, locName || '\u2014');
      setText(hLocSub, locSub);

      // Traffic.
      var tr = stt.traffic;
      if (tr) {
        var up = ('up' in tr) ? Number(tr.up) || 0 : Number(tr.bytes_out) || 0;
        var down = ('down' in tr) ? Number(tr.down) || 0 : Number(tr.bytes_in) || 0;
        setText(hTraffic, fmtBytes(up + down));
        var sub = '\u2193 ' + fmtRate(Number(tr.down_rate) || 0) + '   \u2191 ' + fmtRate(Number(tr.up_rate) || 0);
        var direct = (Number(tr.direct_up) || 0) + (Number(tr.direct_down) || 0);
        if (direct > 0) sub += '   (direct ' + fmtBytes(direct) + ')';
        setText(hTrafficSub, sub);
      } else {
        setText(hTraffic, '\u2014');
        setText(hTrafficSub, '');
      }
    }

    function onPower() {
      var st = S.state;
      if (!st) { toast('Waiting for the VPN service\u2026'); return; }
      if (localOp) return;
      if (st.service && st.service.op) { toast('Please wait: ' + st.service.op + ' is already in progress'); return; }
      var info = statusInfo(st, '');
      var running = st.service && st.service.coreRunning;
      if (running && (info.tone === 'on' || info.phase === 'starting' || info.phase === 'waiting')) {
        if (info.tone === 'on') {
          confirmDialog('Disconnect the VPN?', 'The VPN turns off and the TV goes back to its normal internet connection.', {
            yes: 'Disconnect', no: 'Keep connected', danger: true,
            onYes: function () { onDisconnect(); }
          });
        } else {
          onDisconnect();
        }
        return;
      }
      onConnect();
    }

    function onConnect() {
      localOp = 'connect';
      render(S.state);
      luna('connect', {}, 75000, function (res) {
        localOp = '';
        if (res && res.returnValue) {
          if (res.pending) toast('Still connecting\u2026 this can take a little longer.', 4000);
          else toast('Connected. The TV now uses the VPN.');
        } else {
          var msg = (res && (res.errorText || res.errorCode)) || 'unknown error';
          infoDialog('Could not connect', msg);
        }
        refreshState();
        render(S.state);
      });
    }

    function onDisconnect() {
      localOp = 'disconnect';
      render(S.state);
      luna('disconnect', {}, 45000, function (res) {
        localOp = '';
        if (res && res.returnValue) {
          if (res.restorePending) {
            infoDialog('Disconnected', 'The VPN is off, but the TV proxy was set on another network and could not be restored yet.\n\nIt is restored automatically when that network is back, or open Settings \u2192 Repair internet to reset the current network.');
          } else {
            toast('Disconnected. The TV proxy was restored.');
          }
        } else {
          infoDialog('Disconnect problem', (res && res.errorText) || 'unknown error');
        }
        refreshState();
        render(S.state);
      });
    }

    function onTest() {
      if (testing) return;
      testing = true;
      render(S.state);
      toast('Testing the VPN connection\u2026', 2500);
      api('POST', '/api/test', {}, function (err, data) {
        testing = false;
        if (err) {
          infoDialog('Connection test failed', err);
        } else {
          var d = data || {};
          if (d.ok) {
            var lines = ['The VPN connection works.'];
            if (d.exit_ipv4 || d.exit_ipv6) lines.push('Exit IP: ' + [d.exit_ipv4, d.exit_ipv6].filter(Boolean).join(' / '));
            if (d.exit_country || d.exit_city) lines.push('Exit location: ' + [d.exit_country, d.exit_city].filter(Boolean).join(', '));
            if (d.exit_network) lines.push('Network: ' + d.exit_network);
            if (d.total_ms) lines.push('Response time: ' + d.total_ms + ' ms');
            infoDialog('Connection test', lines.join('\n'));
          } else {
            infoDialog('Connection test failed', d.error || 'The test did not succeed.');
          }
        }
        refreshState();
        render(S.state);
      }, 65000);
    }

    return {
      mount: mount, activate: activate, deactivate: deactivate, onState: onState
    };
  })();

  // -------------------------------------------------------------------------
  // Accounts tab and sign-in wizard
  // -------------------------------------------------------------------------

  var AccountsMod = (function () {
    var mounted = false;
    var rootEl, listEl, addBtn, refreshBtn, timer = null;
    var A = { accounts: null, err: '', loading: false };
    var choosing = false;

    function mount(root) {
      mounted = true;
      rootEl = root;
      var page = h('div', 'page');
      var head = h('div', 'pageHead');
      var txt = h('div', 'pageHeadText');
      txt.appendChild(h('div', 'pageTitle', 'Accounts'));
      txt.appendChild(h('div', 'pageSub', 'Firefox accounts the VPN can use'));
      head.appendChild(txt);
      var btns = h('div', 'headBtns');
      addBtn = btn('+ Add account', 'primary', function () { openAddAccount(); });
      addBtn.setAttribute('data-fk', 'acc:add');
      refreshBtn = btn('Refresh', '', function () { load(true); });
      refreshBtn.setAttribute('data-fk', 'acc:refresh');
      btns.appendChild(addBtn);
      btns.appendChild(refreshBtn);
      head.appendChild(btns);
      page.appendChild(head);
      var scroll = h('div', 'scroll');
      scroll.style.flex = '1';
      scroll.style.minHeight = '0';
      listEl = h('div', 'list');
      scroll.appendChild(listEl);
      page.appendChild(scroll);
      root.appendChild(page);
      renderList();
    }

    function activate() {
      load(false);
      startTimer();
    }

    function deactivate() {
      mounted = false;
      stopTimer();
    }

    function startTimer() {
      stopTimer();
      timer = setInterval(function () {
        if (S.tab === 'accounts' && !Dialogs.top()) load(false);
      }, 6000);
    }

    function stopTimer() {
      if (timer) { clearInterval(timer); timer = null; }
    }

    function load(showBusy) {
      if (A.loading) return;
      A.loading = true;
      if (showBusy && refreshBtn) refreshBtn.textContent = 'Loading\u2026';
      api('GET', '/api/accounts', null, function (err, data) {
        A.loading = false;
        if (refreshBtn) refreshBtn.textContent = 'Refresh';
        if (err) {
          A.err = err;
        } else {
          A.err = '';
          A.accounts = (data && data.accounts) || [];
        }
        renderList();
      });
    }

    function restoreListFocus(fk) {
      if (!mounted) return;
      var el = fk ? findFk(rootEl, fk) : null;
      if (el && isFocusable(el)) { Focus.set(el); return; }
      if (fk && fk.indexOf('acct:') === 0) {
        var first = listEl.querySelector('.f');
        if (first && isFocusable(first)) { Focus.set(first); return; }
        if (addBtn && isFocusable(addBtn)) Focus.set(addBtn);
      }
    }

    function renderList() {
      if (!listEl) return;
      var fk = Focus.key;
      clear(listEl);
      if (A.err && !A.accounts) {
        listEl.appendChild(h('div', 'card empty', 'Could not load accounts: ' + A.err));
        restoreListFocus(fk);
        return;
      }
      if (!A.accounts) {
        listEl.appendChild(h('div', 'card empty', 'Loading accounts\u2026'));
        restoreListFocus(fk);
        return;
      }
      if (!A.accounts.length) {
        var empty = h('div', 'card empty');
        empty.appendChild(h('div', '', 'No accounts yet.'));
        var note = h('div', 'muted', 'Choose "+ Add account" above and sign in with your Firefox account (the same account you use in the Arman VPN desktop app).');
        note.style.marginTop = '0.6rem';
        note.style.fontSize = '1.12rem';
        empty.appendChild(note);
        listEl.appendChild(empty);
        restoreListFocus(fk);
        return;
      }
      for (var i = 0; i < A.accounts.length; i++) listEl.appendChild(accountCard(A.accounts[i]));
      restoreListFocus(fk);
    }

    function accountCard(a) {
      var c = h('div', 'card f acctCard');
      c.setAttribute('data-fk', 'acct:' + a.id);

      var main = h('div', 'acctMain');
      main.appendChild(h('div', 'acctName', a.name || a.email || 'Account'));
      if (a.email && a.name) main.appendChild(h('div', 'acctEmail', a.email));
      var badges = h('div', 'badges');
      if (a.active) badges.appendChild(h('span', 'badge indigo', 'Active'));
      if (!a.enabled) badges.appendChild(h('span', 'badge', 'Disabled'));
      var sb = statusBadge(a.status);
      if (sb) badges.appendChild(sb);
      main.appendChild(badges);
      if (a.reason) main.appendChild(h('div', 'acctEmail', a.reason));
      c.appendChild(main);

      var right = h('div', 'acctRight');
      var pct = Math.max(0, Math.min(100, Number(a.used_percent) || 0));
      var bar = h('div', 'usageBar');
      var fill = h('div', 'usageFill' + (pct >= 80 ? ' high' : ''));
      fill.style.width = pct + '%';
      bar.appendChild(fill);
      right.appendChild(bar);
      right.appendChild(h('div', 'usageText', accountUsageLine(a) || 'Usage not checked yet'));
      c.appendChild(right);

      c.appendChild(h('div', 'acctChevron', '\u203a'));
      c._activate = function () { openAccountDialog(a); };
      return c;
    }

    function doAction(a, method, apiPath, body, okMsg, errTitle) {
      closeDialog(true);
      toast('Working\u2026', 1200);
      api(method, apiPath, body, function (err) {
        if (err) infoDialog(errTitle || 'Account action failed', err);
        else if (okMsg) toast(okMsg);
        load(true);
        refreshState();
      });
    }

    function openAccountDialog(a) {
      var title = a.name || a.email || 'Account';
      var el = h('div', 'dialog');
      el.appendChild(h('div', 'dlgTitle', title));
      var body = h('div', 'dlgBody');

      var info = h('div', 'dlgText');
      var lines = [];
      if (a.email && a.name) lines.push(a.email);
      var statParts = [];
      if (a.active) statParts.push('Active account');
      statParts.push(a.enabled ? 'Enabled' : 'Disabled');
      if (a.status) statParts.push(String(a.status).replace(/_/g, ' '));
      lines.push(statParts.join(' \u00b7 '));
      if (a.reason) lines.push(a.reason);
      var ul = accountUsageLine(a);
      if (ul) lines.push(ul);
      if (a.usage && a.usage.reset_at) lines.push('Usage resets: ' + new Date(a.usage.reset_at).toLocaleDateString());
      info.textContent = lines.join('\n');
      body.appendChild(info);

      var idLine = h('div', 'dlgHint', 'Account ID: ' + a.id);
      idLine.style.marginTop = '0.7rem';
      idLine.style.marginBottom = '0';
      body.appendChild(idLine);
      el.appendChild(body);

      var btns = h('div', 'dlgBtns stack');

      if (!a.active) {
        var act = btn('Make this the active account', 'primary', function () {
          doAction(a, 'POST', '/api/accounts/' + encodeURIComponent(a.id) + '/activate', {}, 'Active account changed.', 'Could not activate the account');
        });
        act.setAttribute('data-fk', 'acctdlg:activate');
        act.setAttribute('data-autofocus', '1');
        btns.appendChild(act);
      }
      var tog = btn(a.enabled ? 'Disable this account' : 'Enable this account', '', function () {
        doAction(a, 'POST', '/api/accounts/' + encodeURIComponent(a.id) + '/enabled', { enabled: !a.enabled }, a.enabled ? 'Account disabled.' : 'Account enabled.', 'Could not change the account');
      });
      tog.setAttribute('data-fk', 'acctdlg:toggle');
      if (a.active) tog.setAttribute('data-autofocus', '1');
      btns.appendChild(tog);

      var ref = btn('Refresh usage', '', function () {
        doAction(a, 'POST', '/api/accounts/' + encodeURIComponent(a.id) + '/refresh', {}, 'Usage updated.', 'Could not refresh usage');
      });
      ref.setAttribute('data-fk', 'acctdlg:refresh');
      btns.appendChild(ref);

      if (a.has_password) {
        var again = btn('Sign in again', '', function () {
          closeDialog(true);
          beginSignIn({ account_id: a.id });
        });
        again.setAttribute('data-fk', 'acctdlg:signin');
        btns.appendChild(again);
      }

      var rem = btn('Remove account', 'danger', function () {
        confirmDialog('Remove account?', 'Remove ' + (a.email || a.name || 'this account') + ' from the VPN?\n\nYou can add it again later by signing in.', {
          yes: 'Remove', danger: true,
          onYes: function () {
            doAction(a, 'DELETE', '/api/accounts/' + encodeURIComponent(a.id), null, 'Account removed.', 'Could not remove the account');
          }
        });
      });
      rem.setAttribute('data-fk', 'acctdlg:remove');
      btns.appendChild(rem);

      var close = btn('Close', '', function () { closeDialog(true); });
      close.setAttribute('data-fk', 'acctdlg:close');
      btns.appendChild(close);

      el.appendChild(btns);
      openDialog(el, {});
    }

    // ----- sign in -----

    function openAddAccount() {
      if (choosing) return;
      openKeyboard({
        title: 'Add account',
        hint: 'Enter your Firefox account email (the account you use with Arman VPN).',
        value: '',
        done: function (email) {
          email = trim(email);
          if (!email || email.indexOf('@') < 1) {
            toast('That does not look like an email address', 3500);
            return;
          }
          openKeyboard({
            title: 'Password',
            hint: 'Enter the Firefox account password for ' + email + '.',
            mask: true,
            done: function (pw) {
              if (!pw) { toast('The password is empty', 3000); return; }
              beginSignIn({ email: email, password: pw });
            }
          });
        }
      });
    }

    function beginSignIn(payload) {
      if (choosing) return;
      choosing = true;
      openBusyDialog('Signing in\u2026', 'Contacting Firefox Accounts. This can take a few seconds.');
      api('POST', '/api/signin', payload, function (err, data) {
        choosing = false;
        closeDialog(true);
        if (err) {
          confirmDialog('Sign in failed', err, {
            yes: 'Try again', no: 'Close',
            onYes: function () {
              if (payload && payload.account_id) beginSignIn(payload);
              else openAddAccount();
            }
          });
        } else if (data && data.id) {
          openSignInSession(data);
        } else {
          infoDialog('Sign in failed', 'The VPN core gave an unexpected answer.');
        }
      }, 65000);
    }

    function isTerminal(step) { return step === 'done' || step === 'failed' || step === 'cancelled'; }
    function stepNeedsInput(step) {
      return step === 'need_email_code' || step === 'need_totp' || step === 'need_unblock_code' || step === 'need_captcha';
    }
    function stepLabel(step) {
      if (step === 'need_email_code') return 'Enter email code';
      if (step === 'need_totp') return 'Enter authenticator code';
      if (step === 'need_unblock_code') return 'Enter unblock code';
      if (step === 'need_captcha') return 'Enter CAPTCHA text';
      return 'Continue';
    }
    function stepMessage(v) {
      switch (v.step) {
        case 'working': return 'Working\u2026';
        case 'need_email_code': return 'Firefox sent a confirmation code to ' + (v.email || 'your email') + '.';
        case 'need_totp': return 'Enter the code from your authenticator app.';
        case 'need_unblock_code': return 'Firefox sent an unblock code to ' + (v.email || 'your email') + '.';
        case 'need_captcha': return 'Type the characters shown in the image.';
        case 'need_email_link': return 'Open the confirmation link Firefox sent to ' + (v.email || 'your email') + '. Waiting for the confirmation\u2026';
        case 'done': return 'Signed in. The account was added.';
        case 'failed': return 'Sign-in failed.';
        case 'cancelled': return 'Sign-in cancelled.';
      }
      return '';
    }

    function openSignInSession(view) {
      var id = view.id;
      var current = view;
      var closed = false;
      var pollStopped = false;
      var pollTimer = null;

      var el = h('div', 'dialog');
      el.appendChild(h('div', 'dlgTitle', 'Sign in'));
      var emailEl = h('div', 'dlgText', view.email || '');
      emailEl.style.color = '#eef0ff';
      emailEl.style.fontWeight = '600';
      emailEl.style.marginBottom = '0.7rem';
      el.appendChild(emailEl);
      var body = h('div', 'dlgBody');
      body.style.overflowY = 'auto';
      var statusRow = h('div', 'dlgText');
      body.appendChild(statusRow);
      var errEl = h('div', 'dlgErr hidden');
      body.appendChild(errEl);
      var capWrap = h('div', 'hidden');
      var capImg = h('img', 'captchaImg');
      capImg.alt = 'CAPTCHA';
      capWrap.appendChild(capImg);
      body.appendChild(capWrap);
      el.appendChild(body);
      var btns = h('div', 'dlgBtns');
      el.appendChild(btns);

      function stopPoll() {
        pollStopped = true;
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      }

      function render() {
        var v = current || {};
        var step = v.step || 'working';
        var msg = v.message || stepMessage(v);
        clear(statusRow);
        if (step === 'working') {
          statusRow.className = 'dlgText';
          statusRow.appendChild(h('span', 'spinner'));
          statusRow.appendChild(document.createTextNode(msg || 'Working\u2026'));
        } else {
          statusRow.className = 'dlgText' + (step === 'done' ? ' good' : step === 'failed' ? ' bad' : '');
          statusRow.appendChild(document.createTextNode(msg + (v.step === 'need_email_link' ? '' : '')));
        }
        if (step === 'failed') {
          setText(errEl, v.error || v.message || 'Sign-in failed.');
          errEl.classList.remove('hidden');
        } else if (v.error && step !== 'cancelled' && step !== 'done') {
          setText(errEl, v.error);
          errEl.classList.remove('hidden');
        } else {
          setText(errEl, '');
          errEl.classList.add('hidden');
        }
        if (step === 'need_captcha' && v.captcha) {
          capImg.src = v.captcha;
          capWrap.classList.remove('hidden');
        } else {
          capWrap.classList.add('hidden');
        }

        var prevKey = (Dialogs.top() && Dialogs.top().el === el) ? Focus.key : '';
        clear(btns);
        if (step === 'done') {
          var doneBtn = btn('Done', 'primary', function () { closeDialog(true); load(true); });
          doneBtn.setAttribute('data-fk', 'sgn:done');
          doneBtn.setAttribute('data-autofocus', '1');
          btns.appendChild(doneBtn);
        } else if (step === 'failed' || step === 'cancelled') {
          var closeBtn = btn('Close', step === 'failed' ? 'primary' : '', function () { closeDialog(true); });
          closeBtn.setAttribute('data-fk', 'sgn:close');
          closeBtn.setAttribute('data-autofocus', '1');
          btns.appendChild(closeBtn);
        } else {
          var cancelBtn = btn('Cancel sign-in', '', function () { closeDialog(true); });
          cancelBtn.setAttribute('data-fk', 'sgn:cancel');
          btns.appendChild(cancelBtn);
          if (stepNeedsInput(step)) {
            var actBtn = btn(stepLabel(step), 'primary', function () { askAnswer(step); });
            actBtn.setAttribute('data-fk', 'sgn:answer');
            actBtn.setAttribute('data-autofocus', '1');
            btns.appendChild(actBtn);
          }
        }
        if (Dialogs.top() && Dialogs.top().el === el) {
          var prefer = findFk(el, prevKey);
          if (prefer && isFocusable(prefer)) Focus.set(prefer);
          else if (!focusFirstIn(btns)) Focus.clear();
        }
      }

      function poll() {
        if (pollStopped || closed) return;
        api('GET', '/api/signin/' + encodeURIComponent(id), null, function (err, data) {
          if (pollStopped || closed) return;
          if (!err && data && data.step) {
            current = data;
            render();
            if (isTerminal(data.step)) {
              stopPoll();
              if (data.step === 'done') load(true);
              return;
            }
          }
          schedule();
        }, 20000);
      }

      function schedule() {
        if (pollStopped || closed) return;
        pollTimer = setTimeout(poll, 1200);
      }

      function askAnswer(step) {
        var numeric = step === 'need_totp' || step === 'need_email_code' || step === 'need_unblock_code';
        var hints = {
          need_email_code: 'Enter the code from the Firefox email.',
          need_totp: 'Enter the code from your authenticator app.',
          need_unblock_code: 'Enter the unblock code from the Firefox email.',
          need_captcha: 'Type the characters shown in the image.'
        };
        openKeyboard({
          title: stepLabel(step),
          hint: hints[step] || '',
          digits: numeric,
          done: function (value) {
            value = trim(value);
            if (!value) return;
            api('POST', '/api/signin/' + encodeURIComponent(id), { value: value }, function (err, data) {
              if (closed) return;
              if (err) { toast('Not accepted: ' + err, 4500); return; }
              if (data && data.step) {
                current = data;
                render();
                if (isTerminal(data.step)) {
                  stopPoll();
                  if (data.step === 'done') load(true);
                }
              }
            }, 30000);
          }
        });
      }

      function cleanup() {
        if (closed) return;
        closed = true;
        stopPoll();
        var step = current && current.step;
        if (!isTerminal(step)) {
          api('DELETE', '/api/signin/' + encodeURIComponent(id), null, function () {}, 15000);
        }
      }

      render();
      openDialog(el, { cleanup: cleanup });
      if (isTerminal(current.step)) {
        if (current.step === 'done') load(true);
      } else {
        schedule();
      }
    }

    return { mount: mount, activate: activate, deactivate: deactivate };
  })();

  // -------------------------------------------------------------------------
  // Locations tab
  // -------------------------------------------------------------------------

  var LocationsMod = (function () {
    var mounted = false;
    var rootEl, gridEl, infoText, pingBtn, refreshBtn;
    var L = { list: null, err: '', loading: false, pinging: false, pings: {}, pingedAt: '', pingThroughWarp: false, choosing: false, optKey: '', optAt: 0 };
    var renderedCur = null;
    var lastInfo = '';

    function mount(root) {
      mounted = true;
      rootEl = root;
      renderedCur = null;
      lastInfo = '';
      var page = h('div', 'page');
      var head = h('div', 'pageHead');
      var txt = h('div', 'pageHeadText');
      txt.appendChild(h('div', 'pageTitle', 'Locations'));
      txt.appendChild(h('div', 'pageSub', 'Where the VPN appears to connect from'));
      head.appendChild(txt);
      var btns = h('div', 'headBtns');
      pingBtn = btn('Ping locations', 'primary', function () { doPing(); });
      pingBtn.setAttribute('data-fk', 'loc:ping');
      refreshBtn = btn('Refresh', '', function () { load(true); });
      refreshBtn.setAttribute('data-fk', 'loc:refresh');
      btns.appendChild(pingBtn);
      btns.appendChild(refreshBtn);
      head.appendChild(btns);
      page.appendChild(head);

      var info = h('div', 'card locInfo');
      infoText = h('div', 'grow muted', 'Loading locations\u2026');
      info.appendChild(infoText);
      page.appendChild(info);

      var scroll = h('div', 'scroll');
      scroll.style.flex = '1';
      scroll.style.minHeight = '0';
      gridEl = h('div', 'locGrid');
      scroll.appendChild(gridEl);
      page.appendChild(scroll);
      root.appendChild(page);
      renderGrid();
    }

    function activate() { load(false); }
    function deactivate() { mounted = false; }

    function onState(st) {
      if (!mounted) return;
      var cur = currentKey(st);
      if (cur !== renderedCur && !L.loading) renderGrid();
      renderInfo(st);
    }

    function currentKey(st) {
      if (L.optKey && Date.now() - L.optAt < 6000) return L.optKey;
      if (!st || !st.status) return '';
      var stt = st.status;
      if (stt.warp && (stt.warp.chosen || stt.warp.only)) return 'warp';
      var sel = String(stt.selection || '').trim().toLowerCase();
      if (!sel || sel === 'rec') return 'recommended';
      return sel;
    }

    function load(showBusy) {
      if (L.loading) return;
      L.loading = true;
      if (showBusy && refreshBtn) refreshBtn.textContent = 'Loading\u2026';
      api('GET', '/api/locations', null, function (err, data) {
        L.loading = false;
        if (refreshBtn) refreshBtn.textContent = 'Refresh';
        if (err) {
          L.err = err;
        } else {
          L.err = '';
          // GET /api/locations answers with the bare array; accept a wrapper too.
          var arr = [];
          if (data && Object.prototype.toString.call(data) === '[object Array]') arr = data;
          else if (data && data.locations) arr = data.locations;
          for (var i = 0; i < arr.length; i++) {
            var c = (arr[i].code || '').toUpperCase();
            if (L.pings[c]) {
              if (!(arr[i].ping_ms > 0) && L.pings[c].ping_ms) arr[i].ping_ms = L.pings[c].ping_ms;
              if (!arr[i].ping_error && L.pings[c].ping_error) arr[i].ping_error = L.pings[c].ping_error;
            }
          }
          L.list = arr;
        }
        if (mounted) {
          renderGrid();
          renderInfo(S.state);
        }
      }, 45000);
    }

    function entries() {
      var out = [
        { key: 'recommended', country: '', name: 'Recommended', sub: 'Automatic: best available location', code: '' },
        { key: 'fastest', country: 'fastest', name: 'Fastest', sub: 'Lowest latency at every start', code: '' },
        { key: 'warp', country: 'warp', name: 'WARP', sub: 'Cloudflare WARP only', code: 'WARP' }
      ];
      var list = L.list || [];
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        var code = String(c.code || '').toUpperCase();
        if (!code || code === 'REC' || code === 'AUTO') continue;
        out.push({
          key: code.toLowerCase(),
          country: code,
          name: c.name || code,
          sub: c.city || '',
          code: code,
          ping_ms: Number(c.ping_ms) || 0,
          ping_error: c.ping_error || '',
          recommended: !!c.recommended
        });
      }
      return out;
    }

    function restoreGridFocus(fk) {
      if (!mounted) return;
      var el = fk ? findFk(rootEl, fk) : null;
      if (el && isFocusable(el)) { Focus.set(el); return; }
      if (fk && fk.indexOf('loc:') === 0 && fk !== 'loc:ping' && fk !== 'loc:refresh') {
        var first = gridEl.querySelector('.f');
        if (first && isFocusable(first)) { Focus.set(first); return; }
        if (pingBtn && isFocusable(pingBtn)) Focus.set(pingBtn);
      }
    }

    function renderGrid() {
      if (!gridEl) return;
      var fk = Focus.key;
      var cur = currentKey(S.state);
      renderedCur = cur;
      clear(gridEl);
      if (L.err && !L.list) {
        gridEl.appendChild(h('div', 'card empty', 'Could not load locations: ' + L.err));
        restoreGridFocus(fk);
        return;
      }
      if (!L.list) {
        gridEl.appendChild(h('div', 'card empty', 'Loading locations\u2026'));
        restoreGridFocus(fk);
        return;
      }
      if (!L.list.length) {
        gridEl.appendChild(h('div', 'card empty', 'The VPN core sent no locations. Add an account and turn the VPN on once, then refresh.'));
        restoreGridFocus(fk);
        return;
      }
      var es = entries();
      for (var i = 0; i < es.length; i++) gridEl.appendChild(locCard(es[i], cur));
      restoreGridFocus(fk);
    }

    function locCard(e, cur) {
      var c = h('div', 'card f locCard' + (e.key === cur ? ' current' : ''));
      c.setAttribute('data-fk', 'loc:' + e.key);
      var top = h('div', 'locTop');
      top.appendChild(h('div', 'locName', e.name));
      if (e.code) top.appendChild(h('div', 'locCode', e.code));
      c.appendChild(top);
      if (e.sub) c.appendChild(h('div', 'locSub', e.sub));
      var bottom = h('div', 'locBottom');
      if (e.ping_ms > 0) bottom.appendChild(h('span', 'locPing', Math.round(e.ping_ms) + ' ms'));
      else if (e.ping_error) bottom.appendChild(h('span', 'locPing bad', 'Ping failed'));
      if (e.key === cur) bottom.appendChild(h('span', 'locCur', 'Current'));
      c.appendChild(bottom);
      c._activate = function () { choose(e); };
      return c;
    }

    function choose(e) {
      if (L.choosing) return;
      L.choosing = true;
      toast('Saving location: ' + e.name + '\u2026', 1500);
      api('POST', '/api/location', { country: e.country }, function (err) {
        L.choosing = false;
        if (err) { infoDialog('Could not set the location', err); return; }
        L.optKey = e.key;
        L.optAt = Date.now();
        toast('Location set to ' + e.name + '. If the VPN is on, it reconnects.');
        refreshState();
        if (mounted) renderGrid();
      });
    }

    function renderInfo(st) {
      if (!infoText) return;
      var txt = '';
      if (L.pinging) {
        txt = 'Pinging locations' + (L.pingThroughWarp ? ' through WARP' : '') + '\u2026 this can take a minute.';
      } else {
        if (L.pingedAt) {
          txt += 'Last ping ' + fmtClock(L.pingedAt) + (L.pingThroughWarp ? ' (through WARP)' : '') + '. ';
        }
        var stt = st && st.status;
        if (stt && stt.proxy && (stt.proxy.country_name || stt.proxy.country_code)) {
          txt += 'Connected via ' + (stt.proxy.country_name || stt.proxy.country_code) +
            (stt.proxy.city_name ? ', ' + stt.proxy.city_name : '') +
            (stt.proxy.transport ? ' (' + String(stt.proxy.transport).toUpperCase() + ')' : '') + '.';
        } else {
          var cur = currentKey(st);
          var label = 'Recommended';
          if (cur === 'fastest') label = 'Fastest';
          else if (cur === 'warp') label = 'WARP';
          else if (cur && cur !== 'recommended') {
            var found = null;
            var es = entries();
            for (var i = 0; i < es.length; i++) if (es[i].key === cur) { found = es[i]; break; }
            label = found ? found.name : cur.toUpperCase();
          }
          txt += 'Selected: ' + label + '. Press Enter on a location to choose it.';
        }
      }
      if (txt !== lastInfo) { lastInfo = txt; setText(infoText, txt); }
    }

    function doPing() {
      if (L.pinging) return;
      L.pinging = true;
      if (pingBtn) { setText(pingBtn, 'Pinging\u2026'); setDisabled(pingBtn, true, 'A ping is already running'); }
      renderInfo(S.state);
      api('POST', '/api/locations/ping', { fresh: true }, function (err, data) {
        L.pinging = false;
        if (pingBtn) { setText(pingBtn, 'Ping locations'); setDisabled(pingBtn, false); }
        if (err) {
          toast('Ping failed: ' + err, 5000);
          if (mounted) renderInfo(S.state);
          return;
        }
        var d = data || {};
        L.pingedAt = d.pinged_at || new Date().toISOString();
        L.pingThroughWarp = !!d.pinged_through_warp;
        var list = d.locations || [];
        var map = {};
        for (var i = 0; i < list.length; i++) {
          var c = String(list[i].code || '').toUpperCase();
          if (!c) continue;
          map[c] = { ping_ms: Number(list[i].ping_ms) || 0, ping_error: list[i].ping_error || '' };
        }
        L.pings = map;
        if (L.list) {
          for (var j = 0; j < L.list.length; j++) {
            var code = String(L.list[j].code || '').toUpperCase();
            if (map[code]) {
              L.list[j].ping_ms = map[code].ping_ms;
              L.list[j].ping_error = map[code].ping_error;
            }
          }
        }
        if (mounted) {
          renderGrid();
          renderInfo(S.state);
        }
        if (!list.length) toast('The ping returned no results', 3500);
      }, 190000);
    }

    return { mount: mount, activate: activate, deactivate: deactivate, onState: onState };
  })();

  // -------------------------------------------------------------------------
  // Logs tab
  // -------------------------------------------------------------------------

  var LogsMod = (function () {
    var mounted = false;
    var rootEl, contentEl, refreshBtn, launchBtn;
    var G = { entries: [], lastId: 0, loading: false, err: '', launch: false, launchText: '', launchErr: '', loadedOnce: false };
    var timer = null;

    function mount(root) {
      mounted = true;
      rootEl = root;
      var page = h('div', 'page');
      var head = h('div', 'pageHead');
      var txt = h('div', 'pageHeadText');
      txt.appendChild(h('div', 'pageTitle', 'Logs'));
      txt.appendChild(h('div', 'pageSub', 'Recent activity from the VPN core'));
      head.appendChild(txt);
      var btns = h('div', 'headBtns');
      refreshBtn = btn('Refresh', '', function () { refresh(); });
      refreshBtn.setAttribute('data-fk', 'log:refresh');
      launchBtn = btn(G.launch ? 'Activity log' : 'Launch log', 'primary', function () { toggleLaunch(); });
      launchBtn.setAttribute('data-fk', 'log:launch');
      btns.appendChild(refreshBtn);
      btns.appendChild(launchBtn);
      head.appendChild(btns);
      page.appendChild(head);

      contentEl = h('div', 'card scroll logBox f');
      contentEl.setAttribute('data-fk', 'log:box');
      contentEl._activate = function () {};
      contentEl._onKey = function (k) {
        if (k === 38) { contentEl.scrollTop -= 100; return true; }
        if (k === 40) { contentEl.scrollTop += 100; return true; }
        return false;
      };
      page.appendChild(contentEl);
      root.appendChild(page);
      render();
    }

    function activate() {
      if (!G.loadedOnce) load(true);
      else if (!G.launch) load(true);
      startTimer();
    }

    function deactivate() {
      mounted = false;
      stopTimer();
    }

    function startTimer() {
      stopTimer();
      timer = setInterval(function () {
        if (S.tab === 'logs' && !Dialogs.top() && !G.launch) load(false);
      }, 2500);
    }

    function stopTimer() {
      if (timer) { clearInterval(timer); timer = null; }
    }

    function render() {
      if (!contentEl) return;
      clear(contentEl);
      if (G.launch) {
        if (G.launchErr) { contentEl.appendChild(h('div', 'empty', G.launchErr)); return; }
        if (!G.launchText) { contentEl.appendChild(h('div', 'empty', 'Loading the launch log\u2026')); return; }
        contentEl.appendChild(document.createTextNode(G.launchText));
        contentEl.scrollTop = 0;
        return;
      }
      if (G.err && !G.entries.length) {
        contentEl.appendChild(h('div', 'empty', 'Could not load logs: ' + G.err));
        return;
      }
      if (!G.entries.length) {
        contentEl.appendChild(h('div', 'empty', G.loading ? 'Loading logs\u2026' : 'No log entries yet.'));
        return;
      }
      for (var i = G.entries.length - 1; i >= 0; i--) {
        var e = G.entries[i];
        var lv = String(e.level || 'info').toLowerCase();
        var line = h('div', 'logLine lv-' + lv);
        line.appendChild(h('span', 'logTime', fmtClock(e.time)));
        line.appendChild(h('span', 'logLv', lv));
        line.appendChild(h('span', 'logMsg', e.message || ''));
        contentEl.appendChild(line);
      }
    }

    function load(reset) {
      if (G.loading || G.launch) return;
      G.loading = true;
      var after = reset ? 0 : G.lastId;
      api('GET', '/api/logs?after=' + after, null, function (err, data) {
        G.loading = false;
        G.loadedOnce = true;
        if (G.launch) return;
        if (err) {
          G.err = err;
          if (mounted) render();
          return;
        }
        G.err = '';
        if (reset) { G.entries = []; G.lastId = 0; }
        var list = (data && data.entries) || [];
        for (var i = 0; i < list.length; i++) {
          var e = list[i];
          if (Number(e.id) > G.lastId) G.lastId = Number(e.id);
          G.entries.push(e);
        }
        if (G.entries.length > 400) G.entries = G.entries.slice(G.entries.length - 400);
        if (mounted) render();
      });
    }

    function refresh() {
      if (G.launch) { fetchLaunch(); return; }
      load(true);
    }

    function fetchLaunch() {
      G.launchErr = '';
      G.launchText = '';
      if (mounted) render();
      luna('launchLog', {}, 15000, function (res) {
        if (res && res.returnValue) {
          G.launchText = res.log || '';
        } else {
          G.launchErr = 'Could not read the launch log: ' + ((res && res.errorText) || 'no answer');
        }
        if (mounted && G.launch) render();
      });
    }

    function toggleLaunch() {
      if (G.launch) {
        G.launch = false;
        if (launchBtn) setText(launchBtn, 'Launch log');
        load(true);
        return;
      }
      G.launch = true;
      if (launchBtn) setText(launchBtn, 'Activity log');
      fetchLaunch();
    }

    return { mount: mount, activate: activate, deactivate: deactivate };
  })();

  // -------------------------------------------------------------------------
  // Settings tab
  // -------------------------------------------------------------------------

  var SettingsMod = (function () {
    var mounted = false;
    var rootEl;
    var autoBtn, autoDesc, proxyDesc, repairBtn, dashBtn;
    var kv = {};
    var localBusy = false;

    function kvRow(label) {
      var row = h('div', 'kv');
      row.appendChild(h('div', 'kvKey', label));
      var v = h('div', 'kvVal', '\u2014');
      row.appendChild(v);
      return { row: row, v: v };
    }

    function mount(root) {
      mounted = true;
      rootEl = root;
      var page = h('div', 'page');
      var head = h('div', 'pageHead');
      var txt = h('div', 'pageHeadText');
      txt.appendChild(h('div', 'pageTitle', 'Settings'));
      txt.appendChild(h('div', 'pageSub', 'TV and app preferences'));
      head.appendChild(txt);
      page.appendChild(head);

      var scroll = h('div', 'scroll');
      scroll.style.flex = '1';
      scroll.style.minHeight = '0';
      scroll.style.padding = '0.4rem 0.7rem 1rem 0.4rem';

      // Auto-connect
      var row1 = h('div', 'card setRow');
      var m1 = h('div', 'rowMain');
      m1.appendChild(h('div', 'setTitle', 'Auto-connect'));
      autoDesc = h('div', 'setDesc', 'Connect the VPN automatically when Arman VPN opens.');
      m1.appendChild(autoDesc);
      row1.appendChild(m1);
      autoBtn = btn('Off', '', function () { toggleAuto(); });
      autoBtn.setAttribute('data-fk', 'set:auto');
      row1.appendChild(autoBtn);
      scroll.appendChild(row1);

      // System proxy
      var row2 = h('div', 'card setRow');
      var m2 = h('div', 'rowMain');
      m2.appendChild(h('div', 'setTitle', 'TV system proxy'));
      proxyDesc = h('div', 'setDesc', 'The VPN points the TV HTTP proxy at itself while connected.');
      m2.appendChild(proxyDesc);
      row2.appendChild(m2);
      repairBtn = btn('Repair internet', '', function () { askRepair(); });
      repairBtn.setAttribute('data-fk', 'set:repair');
      row2.appendChild(repairBtn);
      scroll.appendChild(row2);

      // Dashboard
      var row3 = h('div', 'card setRow');
      var m3 = h('div', 'rowMain');
      m3.appendChild(h('div', 'setTitle', 'Web dashboard'));
      m3.appendChild(h('div', 'setDesc', 'Advanced management (routing, detailed settings) in the VPN core\'s own dashboard. It opens in this window; press Back to leave the app when done.'));
      row3.appendChild(m3);
      dashBtn = btn('Open dashboard', '', function () { askDashboard(); });
      dashBtn.setAttribute('data-fk', 'set:dash');
      row3.appendChild(dashBtn);
      scroll.appendChild(row3);

      // About
      var about = h('div', 'card setRow');
      about.style.display = 'block';
      about.appendChild(h('div', 'setTitle', 'About'));
      var aboutBody = h('div', '');
      aboutBody.style.marginTop = '0.6rem';
      var fields = [
        ['app', 'App'], ['core', 'VPN core'], ['tv', 'TV'], ['webos', 'webOS'],
        ['node', 'Node.js'], ['service', 'Service'], ['target', 'VPN proxy'], ['data', 'Data folder']
      ];
      for (var i = 0; i < fields.length; i++) {
        var r = kvRow(fields[i][1]);
        kv[fields[i][0]] = r.v;
        aboutBody.appendChild(r.row);
      }
      about.appendChild(aboutBody);
      scroll.appendChild(about);

      // Help
      var help = h('div', 'card helpCard');
      help.appendChild(h('div', 'setTitle', 'Good to know'));
      var hp = h('div', '');
      hp.style.marginTop = '0.6rem';
      hp.innerHTML =
        '<p><b>Proxy mode.</b> The app points the TV system proxy at the VPN. Most apps (browsers, YouTube, IPTV) follow it, but some apps and games ignore the TV proxy and keep using the normal connection.</p>' +
        '<p><b>No internet?</b> If the connection drops after a crash or a network change, open <b>Settings \u2192 Repair internet</b>. It stops the VPN and resets the TV proxy.</p>' +
        '<p><b>Remove the app safely.</b> Turn the VPN off before uninstalling Arman VPN, so the TV keeps its own proxy settings.</p>' +
        '<p><b>Remote.</b> Arrows move, OK selects, Back closes a dialog or returns to the Home tab; Back on Home exits the app.</p>';
      help.appendChild(hp);
      scroll.appendChild(help);

      page.appendChild(scroll);
      root.appendChild(page);
      apply(S.state);
    }

    function activate() { apply(S.state); }
    function deactivate() { mounted = false; }
    function onState(st) { if (mounted) apply(st); }

    function apply(st) {
      if (!autoBtn) return;
      var prefs = (st && st.prefs) || {};
      var on = !!prefs.autoConnect;
      setText(autoBtn, on ? 'On' : 'Off');
      toggleClass(autoBtn, 'primary', on);

      var sp = (st && st.systemProxy) || {};
      var desc;
      if (sp.state === 'applied') {
        desc = 'Active' + (sp.network ? ' on ' + describeNetwork(sp.network) : '') + ': the TV sends HTTP traffic through the VPN at ' + (sp.target || '127.0.0.1:10810') + '.';
      } else if (sp.state === 'prepared' || sp.state === 'applying') {
        desc = 'Applying the TV proxy\u2026';
      } else {
        desc = 'Not set. The TV uses its normal direct connection.';
      }
      if (sp.restorePending) desc += ' Restore pending: ' + (sp.restoreMessage || 'the network changed') + '.';
      setText(proxyDesc, desc);

      var svc = (st && st.service) || {};
      var dev = (st && st.device) || {};
      setText(kv.app, 'Arman VPN ' + (svc.version || '1.0.24') + ' for webOS');
      if (svc.coreRunning) setText(kv.core, svc.coreBinVersion ? 'running (v' + svc.coreBinVersion + ')' : 'running');
      else setText(kv.core, svc.installed ? 'stopped' : 'not installed');
      setText(kv.tv, [dev.model, dev.productId].filter(Boolean).join(' \u00b7 ') || '\u2014');
      setText(kv.webos, [dev.webosRelease, dev.webosVersion].filter(Boolean).join(' \u00b7 ') || '\u2014');
      setText(kv.node, svc.node || dev.nodeVersion || '\u2014');
      setText(kv.service, svc.id || '\u2014');
      setText(kv.target, sp.target || '127.0.0.1:10810');
      setText(kv.data, svc.dataDir || '\u2014');
    }

    function toggleAuto() {
      if (localBusy) return;
      var cur = !!(S.state && S.state.prefs && S.state.prefs.autoConnect);
      var val = !cur;
      setDisabled(autoBtn, true, 'Saving\u2026');
      luna('setAutoConnect', { value: val }, 10000, function (res) {
        setDisabled(autoBtn, false);
        if (res && res.returnValue) {
          if (S.state) S.state.prefs = { autoConnect: !!res.autoConnect };
          apply(S.state);
          toast(val ? 'Auto-connect is on. The VPN connects when the app opens.' : 'Auto-connect is off.');
          refreshState();
        } else {
          toast('Could not save the preference: ' + ((res && res.errorText) || 'unknown error'), 4000);
        }
      });
    }

    function askRepair() {
      confirmDialog('Repair internet?', 'This turns the VPN off, stops the core and resets the TV system proxy to a direct connection.\n\nUse it if the TV has no internet after a crash or a network change.', {
        yes: 'Repair', danger: true,
        onYes: function () { doRepair(); }
      });
    }

    function doRepair() {
      if (localBusy) return;
      localBusy = true;
      openBusyDialog('Repairing internet\u2026', 'Stopping the VPN and resetting the TV proxy.');
      luna('repairProxy', {}, 45000, function (res) {
        closeDialog(true);
        localBusy = false;
        if (res && res.returnValue) {
          if (res.pending) {
            infoDialog('Internet repaired', res.message || 'The current network is clean now. Connect the VPN again on this network.');
          } else if (res.restored) {
            toast('Internet repaired: the TV proxy was reset.');
          } else {
            toast('Internet is clean: the TV proxy was already direct.');
          }
        } else {
          infoDialog('Repair failed', (res && res.errorText) || 'unknown error');
        }
        refreshState();
      });
    }

    function askDashboard() {
      confirmDialog('Open the web dashboard?', 'The Arman VPN dashboard opens in this app window. Use it for advanced tasks such as routing and detailed settings.\n\nPress Back to leave the app when you are done; the VPN stays off unless you turn it on in the dashboard.', {
        yes: 'Open',
        onYes: function () { doOpenDashboard(); }
      });
    }

    function doOpenDashboard() {
      if (localBusy) return;
      localBusy = true;
      openBusyDialog('Opening the dashboard\u2026', 'Starting the VPN core. The VPN itself stays off.');
      luna('ensureCore', {}, 45000, function (res) {
        closeDialog(true);
        localBusy = false;
        if (res && res.returnValue && res.dashboardUrl) {
          window.location.href = res.dashboardUrl;
        } else {
          infoDialog('Could not open the dashboard', (res && res.errorText) || 'The VPN core did not answer.');
        }
      });
    }

    return { mount: mount, activate: activate, deactivate: deactivate, onState: onState };
  })();

  MODS.home = HomeMod;
  MODS.accounts = AccountsMod;
  MODS.locations = LocationsMod;
  MODS.logs = LogsMod;
  MODS.settings = SettingsMod;

  // -------------------------------------------------------------------------
  // Remote keys and boot
  // -------------------------------------------------------------------------

  function onBack() {
    var top = Dialogs.top();
    if (top) {
      if (!top.modal) closeDialog(false);
      return;
    }
    if (S.tab !== 'home') {
      switchTab('home');
      Focus.set(activeTabEl());
      return;
    }
    if (window.webOS && webOS.platformBack) {
      try { webOS.platformBack(); } catch (e) { logErr(e); }
    }
  }

  function onKeyDown(e) {
    var k = e.keyCode;
    if (k !== 37 && k !== 38 && k !== 39 && k !== 40 && k !== 13 && k !== 461 && k !== 27) return false;
    try {
      if (window.webOS && webOS.keyboard && webOS.keyboard.isShowing && webOS.keyboard.isShowing()) return true;
    } catch (e) { /* ignore */ }
    var cur = Focus.el;
    if (cur && cur._onKey) {
      try {
        if (cur._onKey(k)) {
          if (e.preventDefault) e.preventDefault();
          return false;
        }
      } catch (e2) { logErr(e2); }
    }
    if (e.repeat) return false;
    if (e.preventDefault) e.preventDefault();
    if (k === 37) moveFocus('left');
    else if (k === 38) moveFocus('up');
    else if (k === 39) moveFocus('right');
    else if (k === 40) moveFocus('down');
    else if (k === 13) { if (Focus.el) activate(Focus.el); }
    else onBack();
    return false;
  }

  function boot() {
    initTabs();
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshState();
    });
    switchTab('home');
    refreshState();
    setInterval(refreshState, STATE_POLL_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
