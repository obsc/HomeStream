/* Home Stream TV app, installed part. It loads the real screens (tv.css, tv.js) from Home Stream each time it opens,
   so updates on the PC reach the TV without reinstalling. Written for the TV's older web engine (plain ES5).

   Where it connects (Kong, Dec 13 2026: the app should also work on TVs outside the home):
   1. At home: the PC's home address (no sign-in), when it answers within a couple of seconds.
   2. Anywhere else: the outside address, https://your-name.duckdns.org:8443. The first time, the app asks for a
      name and password (an account from Home Stream's "Share outside my home" screen) and keeps the sign-in on this TV
      until that account's password is changed or the account is removed.
   "Change address" sets one fixed address instead (an https address is treated as an outside one).
   Home Stream can move this app to new addresses without a reinstall: the screens it sends (tv.js) keep the PC's
   current addresses in hs.homes / hs.outsides on the TV, and they are tried first, before the built-in ones. */
(function () {
  'use strict';
  var HOME = 'http://192.168.1.100:8420';
  var OUTSIDE = 'https://your-name.duckdns.org:8443';
  // Addresses Home Stream told this TV about (newest first), then the built-in one. Only plain http(s)://host[:port].
  function known(key, builtIn) {
    var list = []; var saved = [];
    try { saved = JSON.parse(localStorage.getItem(key) || '[]'); } catch (e) { saved = []; }
    if (!(saved instanceof Array)) saved = [];
    saved.push(builtIn);
    for (var i = 0; i < saved.length && list.length < 4; i++) {
      var a = String(saved[i] || '').replace(/\/+$/, '');
      if (/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(a) && list.indexOf(a) < 0) list.push(a);
    }
    return list;
  }
  var HOMES = known('hs.homes', HOME); var OUTSIDES = known('hs.outsides', OUTSIDE);
  var fixed = localStorage.getItem('hs.server') || '';
  var el = function (id) { return document.getElementById(id); };
  var msg = el('boot-msg'); var actions = el('boot-actions'); var addr = el('addr'); var spin = el('boot-spin');
  var form = el('signin'); var uName = el('si-name'); var uPass = el('si-pass'); var siBtn = el('si-go'); var siOther = el('si-other');
  var siMsg = el('si-msg'); var siWhere = el('si-where');
  var buttons = []; var sel = 0; var retryTimer = null; var busy = false; var signingIn = false; var mode = 'boot'; // boot | edit | signin
  var formItems = [uName, uPass, siBtn, siOther]; var formSel = 0;
  var t0 = Date.now(); var tries = 0; var server = fixed || HOMES[0];
  window.HS_BOOT = 4;

  // Each step is reported to Home Stream's play.log (app "tv-boot"), so a stuck start can be read on the PC.
  function report(event, extra) {
    try {
      if (isOutside(server) && server.indexOf('/t/') < 0) return;
      var body = { event: event, app: 'tv-boot', boot: 4, ms: Date.now() - t0, tries: tries, via: server.indexOf('https:') === 0 ? 'outside' : 'home' };
      if (extra) for (var k in extra) body[k] = extra[k];
      var x = new XMLHttpRequest();
      x.open('POST', server + '/api/clientlog', true);
      x.setRequestHeader('Content-Type', 'text/plain');
      x.timeout = 8000;
      x.send(JSON.stringify(body));
    } catch (e) { /* not reachable */ }
  }
  window.HS_BOOT_REPORT = report;

  function request(method, url, body, timeout, done) {
    var x = new XMLHttpRequest(); var finished = false;
    function end(code, text) { if (finished) return; finished = true; done(code, text); }
    try {
      x.open(method, url, true);
      x.timeout = timeout;
      if (body != null) x.setRequestHeader('Content-Type', 'text/plain');
      x.onload = function () { end(x.status, x.responseText); };
      x.onerror = function () { end(0, ''); };
      x.ontimeout = function () { end(0, ''); };
      x.send(body == null ? null : body);
    } catch (e) { end(0, ''); }
  }
  var parse = function (t) { try { return JSON.parse(t); } catch (e) { return null; } };
  var isOutside = function (base) { return /^https:/i.test(base); };
  // The sign-in belongs to the address it was made at, or to any of Home Stream's own outside addresses (it moved).
  var tokenFor = function (origin) {
    var at = localStorage.getItem('hs.tokenFor');
    return at === origin || (OUTSIDES.indexOf(at) >= 0 && OUTSIDES.indexOf(origin) >= 0) ? localStorage.getItem('hs.token') : null;
  };
  var bare = function (u) { return u.replace(/^https?:\/\//i, ''); };

  function exit() { try { tizen.application.getCurrentApplication().exit(); } catch (e) { /* not a TV */ } }
  function setButtons(list) {
    buttons = list; sel = 0; actions.innerHTML = '';
    for (var i = 0; i < list.length; i++) {
      var b = document.createElement('div');
      b.className = 'b' + (i === sel ? ' on' : '');
      b.textContent = list[i].label;
      actions.appendChild(b);
    }
  }
  function highlight() { var els = actions.children; for (var i = 0; i < els.length; i++) els[i].className = 'b' + (i === sel ? ' on' : ''); }
  function show(which) {
    mode = which;
    el('boot').style.display = which === 'signin' ? 'none' : '';
    form.style.display = which === 'signin' ? '' : 'none';
  }
  function status(text, spinning) { msg.textContent = text; spin.className = spinning ? 'spin' : 'spin off'; }

  // ---------------------------------------------------------------- finding Home Stream
  function start() {
    if (busy) return;
    busy = true; tries++;
    clearTimeout(retryTimer);
    show('boot'); setButtons([]);
    status('Connecting to Home Stream…', true);
    if (fixed) { useAddress(fixed); return; }
    // At home the PC answers at once; elsewhere these addresses lead nowhere (or to another device), so go outside.
    // All home addresses are asked at the same time; the first real Home Stream answer wins.
    var left = HOMES.length; var found = false;
    for (var i = 0; i < HOMES.length; i++) (function (h) {
      request('GET', h + '/api/status', null, 2500, function (code, text) {
        var j = code === 200 && parse(text);
        if (found) return;
        if (j && typeof j === 'object' && 'tmdb' in j) { found = true; server = h; load(h, ''); return; }
        if (--left === 0) outside(0);
      });
    }(HOMES[i]));
  }
  // Outside addresses in turn: the first one that answers is used (or asks for a sign-in).
  function outside(n) {
    useAddress(OUTSIDES[n], n < OUTSIDES.length - 1 ? function () { outside(n + 1); } : null);
  }
  function useAddress(origin, next) {
    server = origin;
    if (!isOutside(origin)) {
      request('GET', origin + '/api/status', null, 8000, function (code) {
        if (code === 200) load(origin, '');
        else failed('Can’t reach Home Stream at ' + bare(origin) + '. Check that the PC is on.');
      });
      return;
    }
    var token = tokenFor(origin);
    // With no sign-in yet, a made-up one only checks that this is Home Stream (it answers 401 "sign in").
    var base = origin + '/t/' + (token || 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    request('GET', base + '/api/status', null, 10000, function (code, text) {
      var j = parse(text) || {};
      if (code === 0 && next) { next(); return; }
      if (code === 200 && token) { server = base; localStorage.setItem('hs.tokenFor', origin); load(base, origin); return; }
      if (code === 401 && j.login) {
        if (token) forget();
        busy = false; signIn(token ? 'Please sign in again.' : ''); return;
      }
      failed(code === 429 ? 'Home Stream is busy. Trying again shortly.'
        : 'Can’t reach Home Stream at ' + bare(origin) + '. Check this TV’s internet connection, and that the PC at home is on with sharing switched on.');
    });
  }
  function forget() { localStorage.removeItem('hs.token'); localStorage.removeItem('hs.tokenFor'); }

  function load(base, origin) {
    window.HS_SERVER = base;
    window.HS_ORIGIN = origin || base;
    status('Connecting to Home Stream…', true);
    report('boot-load');
    var old = document.querySelectorAll('[data-hs-tv="1"]');
    for (var i = 0; i < old.length; i++) if (old[i].parentNode) old[i].parentNode.removeChild(old[i]);
    var css = document.createElement('link');
    css.rel = 'stylesheet';
    css.setAttribute('data-hs-tv', '1');
    css.onload = function () { report('boot-css-ok'); };
    css.onerror = function () { report('boot-css-failed'); };
    css.href = base + '/tv/tv.css?v=' + Date.now();
    document.head.appendChild(css);
    var s = document.createElement('script');
    s.setAttribute('data-hs-tv', '1');
    var finished = false;
    var giveUp = setTimeout(function () { if (!finished) { finished = true; failed(); } }, 20000);
    s.onload = function () {
      if (finished) return;
      finished = true; clearTimeout(giveUp);
      report('boot-js-ok', { started: !!window.HS_TV_LOADED });
      if (!window.HS_TV_LOADED) failed('Home Stream answered, but it doesn’t have the TV screens yet. Update Home Stream on the PC.');
    };
    s.onerror = function () { if (finished) return; finished = true; clearTimeout(giveUp); failed(); };
    s.src = base + '/tv/tv.js?v=' + Date.now();
    document.body.appendChild(s);
  }
  function failed(text) {
    busy = false;
    show('boot');
    report('boot-failed', { why: text ? 'message' : 'script' });
    status('', false);
    msg.innerHTML = '';
    msg.appendChild(document.createTextNode(text || 'Can’t reach Home Stream.'));
    msg.appendChild(document.createElement('br'));
    msg.appendChild(document.createTextNode('Trying again every 15 seconds.'));
    setButtons([{ label: 'Try again', run: start }, { label: 'Change address', run: editAddress }, { label: 'Exit', run: exit }]);
    retryTimer = setTimeout(start, 15000);
  }

  // ---------------------------------------------------------------- sign-in (outside the home)
  function signIn(note) {
    clearTimeout(retryTimer);
    show('signin');
    siWhere.textContent = bare(server.replace(/\/t\/.*$/, ''));
    siMsg.textContent = note || '';
    siMsg.className = note ? 'si-msg on' : 'si-msg';
    uPass.value = '';
    formSel = uName.value ? 1 : 0;
    formFocus();
  }
  function formFocus() {
    for (var i = 0; i < formItems.length; i++) formItems[i].className = formItems[i].className.replace(/\s*\bon\b/g, '') + (i === formSel ? ' on' : '');
  }
  function formEnter() {
    var it = formItems[formSel];
    if (it === siBtn) submit();
    else if (it === siOther) editAddress();
    else { it.focus(); } // opens the TV's keyboard
  }
  function submit() {
    if (signingIn) return;
    var name = String(uName.value || '').trim(); var pass = String(uPass.value || '');
    if (!name || !pass) { siMsg.textContent = 'Type the name and password from Home Stream’s owner.'; siMsg.className = 'si-msg on'; formSel = name ? 1 : 0; formFocus(); return; }
    var origin = server.replace(/\/t\/.*$/, '');
    signingIn = true;
    siMsg.textContent = 'Signing in…'; siMsg.className = 'si-msg on';
    request('POST', origin + '/tvlogin', JSON.stringify({ username: name, password: pass }), 20000, function (code, text) {
      signingIn = false;
      var j = parse(text) || {};
      if (code === 200 && j.token) {
        localStorage.setItem('hs.token', j.token); localStorage.setItem('hs.tokenFor', origin);
        uPass.value = '';
        tries = 0; busy = false; start();
        return;
      }
      siMsg.textContent = code === 0 ? 'Can’t reach Home Stream at ' + bare(origin) + '. Check this TV’s internet connection.' : (j.error || 'Couldn’t sign in.');
      siMsg.className = 'si-msg on';
      if (code === 401) uPass.value = '';
      formSel = code === 401 ? 1 : 2; formFocus();
    });
  }

  // ---------------------------------------------------------------- a fixed address
  function editAddress() {
    clearTimeout(retryTimer);
    show('edit');
    addr.value = bare(fixed || '');
    addr.className = 'show';
    status('Type Home Stream’s address (like 192.168.1.100:8420, or https://name.duckdns.org:8443), then press Done. Leave it empty to find it by itself.', false);
    setButtons([]);
    addr.focus();
  }
  function saveAddress() {
    var v = String(addr.value || '').trim().replace(/\/+$/, '');
    if (v) {
      if (!/^https?:\/\//i.test(v)) v = (/duckdns\.org/i.test(v) ? 'https://' : 'http://') + v;
      if (!/:\d+$/.test(bare(v))) v += /^https:/i.test(v) ? ':8443' : ':8420';
      fixed = v; localStorage.setItem('hs.server', v);
    } else { fixed = ''; localStorage.removeItem('hs.server'); }
    addr.className = ''; addr.blur();
    busy = false; start();
  }

  // ---------------------------------------------------------------- remote keys
  document.addEventListener('keydown', function (e) {
    if (window.HS_TV_LOADED) return; // the app has taken over
    var k = e.keyCode;
    var DONE = k === 13 || k === 65376; var CANCEL = k === 65385 || k === 10009 || k === 27;
    if (mode === 'edit') {
      if (DONE) { e.preventDefault(); saveAddress(); }
      else if (CANCEL) { e.preventDefault(); addr.className = ''; addr.blur(); busy = false; start(); }
      return;
    }
    if (mode === 'signin') {
      var typing = document.activeElement === uName || document.activeElement === uPass;
      if (typing) {
        if (DONE || CANCEL) { e.preventDefault(); var was = document.activeElement; was.blur(); if (DONE) { formSel = was === uName ? 1 : 2; formFocus(); } }
        return; // other keys belong to the TV's keyboard
      }
      if (k === 38 && formSel > 0) { formSel--; formFocus(); }
      else if (k === 40 && formSel < formItems.length - 1) { formSel++; formFocus(); }
      else if (k === 13) formEnter();
      else if (k === 10009) exit();
      else return;
      e.preventDefault();
      return;
    }
    if (k === 37 && sel > 0) { sel--; highlight(); }
    else if (k === 39 && sel < buttons.length - 1) { sel++; highlight(); }
    else if (k === 13 && buttons[sel]) buttons[sel].run();
    else if (k === 10009) exit();
    else return;
    e.preventDefault();
  });
  // Pointer (the TV's pointer remote, or a PC when testing)
  for (var i = 0; i < formItems.length; i++) (function (n) {
    formItems[n].addEventListener('click', function () { formSel = n; formFocus(); formEnter(); });
  }(i));
  // The screens fetched from Home Stream ask for this when the sign-in has ended (the password was changed).
  window.HS_SIGN_IN_AGAIN = function () { forget(); location.reload(); };

  // Start only after the page itself has finished loading: the TV shows its own loading bar until then.
  if (document.readyState === 'complete') setTimeout(start, 0);
  else window.addEventListener('load', function () { setTimeout(start, 0); });
}());
