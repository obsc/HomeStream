'use strict';
// The top bar's Sharing and profile buttons and the Sharing dialog, for the home page (app.js) and the host pages
// (host-bar.js).
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const portrait = p => '<img src="/' + esc(p.avatar || 'fox') + '.svg" alt="">';
  const ICON_CLOSE = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>';
  const ICON_SHARE = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M4.9 19.1a10 10 0 0 1 0-14.2M19.1 4.9a10 10 0 0 1 0 14.2M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4"/><circle cx="12" cy="12" r="2" fill="currentColor"/></svg>';

  function sharingButton(on, open) {
    const btn = document.createElement('button');
    btn.className = 'top-btn' + (on ? ' on' : '');
    btn.id = 'sharing-btn';
    btn.title = 'Share outside my home';
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = `${ICON_SHARE}<span class="lbl">${on ? 'Sharing on' : 'Sharing'}</span>`;
    btn.onclick = open;
    return btn;
  }
  function profileButton(person, onclick) {
    const btn = document.createElement('button');
    btn.className = 'top-btn profile-btn';
    btn.title = 'Switch profile · ' + (person.name || 'Home');
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = portrait(person);
    btn.onclick = onclick;
    return btn;
  }

  // The profile to open without asking. A tab keeps its own; a new tab starts with the last one picked in this browser.
  // Accounts from outside the home are kept apart. The Home profile's id is '', so nothing saved is null.
  function savedProfile(user) {
    const key = 'hs.profile' + (user ? '.' + user : '');
    return {
      get() { try { return sessionStorage.getItem(key) ?? localStorage.getItem(key); } catch { return null; } },
      set(id, picked) {
        try {
          sessionStorage.setItem(key, id);
          if (picked) localStorage.setItem(key, id);
        } catch { /* storage disabled: ask every time */ }
      },
      forget() { try { sessionStorage.removeItem(key); localStorage.removeItem(key); } catch { /* storage disabled */ } },
    };
  }

  // The dialog draws in the page's #modal and #sheet. onChange runs after sharing is switched on or off.
  function createSharing({ api, post, toast, openModal, onChange }) {
    const SH = { view: null, timer: null, shown: null };
    const STEP_NAMES = { address: 'Web address', cert: 'Certificate', listen: 'Connection', router: 'Router', firewall: 'Windows Firewall', network: 'Network' };
    const STEP_ICON = { ok: '✓', warn: '!', error: '✕', manual: '!', fix: '!', working: '…' };
    function ago(t) {
      if (!t) return '';
      const s = Math.max(0, (Date.now() - t) / 1000);
      if (s < 90) return 'just now';
      if (s < 5400) return `${Math.round(s / 60)} min ago`;
      if (s < 129600) return `${Math.round(s / 3600)} h ago`;
      return `${Math.round(s / 86400)} days ago`;
    }
    const shApi = (what, data) => post(`/api/admin/sharing/${what}`, data || {});

    async function open() {
      SH.shown = null;
      const sheet = $('#sheet');
      sheet.innerHTML = `<button class="sheet-close" data-close aria-label="Close">${ICON_CLOSE}</button><div class="sheet-body share"><p>Loading…</p></div>`;
      openModal('Sharing');
      try { SH.view = await api('/api/admin/sharing'); } catch (e) { $('.share', sheet).textContent = e.message; return; }
      renderSharing();
      clearInterval(SH.timer);
      SH.timer = setInterval(async () => {
        if ($('#modal').hidden || !$('#sheet .share')) { clearInterval(SH.timer); return; }
        if (document.activeElement && document.activeElement.matches('#sheet input, #sheet select, #sheet textarea')) return; // not while typing
        const cur = SH.view && SH.view.settings;
        if (cur && (($('#sh-domain') && $('#sh-domain').value !== (cur.domain || '')) || ($('#sh-token') && $('#sh-token').value) || ($('#sh-name') && $('#sh-name').value))) return;
        try {
          const next = await api('/api/admin/sharing');
          if (JSON.stringify(next) !== JSON.stringify(SH.view)) { SH.view = next; renderSharing(); }
        } catch { /* try again */ }
      }, 3000);
    }

    function sharingSteps(v) {
      const order = ['address', 'cert', 'listen', 'router', 'firewall', 'network'];
      const items = order.filter((k) => v.steps && v.steps[k]).map((k) => {
        const st = v.steps[k];
        return `<li class="${esc(st.state)}"><i>${STEP_ICON[st.state] || '•'}</i><span><b>${STEP_NAMES[k]}</b> ${esc(st.text)}${k === 'firewall' && st.state === 'fix' ? ' <button class="btn btn-ghost small" id="sh-fw">Allow</button>' : ''}</span></li>`;
      });
      return items.length ? `<ul class="share-steps">${items.join('')}</ul>` : '';
    }

    function renderSharing() {
      const box = $('#sheet .share');
      const v = SH.view;
      if (!box || !v) return;
      const s = v.settings;
      const status = v.phase === 'on' ? `On. Signed-in people can open <a href="${esc(v.link)}" target="_blank" rel="noopener">${esc(v.link)}</a>`
        : v.phase === 'starting' ? 'Turning on… (the first time takes a minute or two)'
          : v.phase === 'error' ? `Not working yet: ${esc(v.error)}` : 'Off. Nobody outside your home can reach Home Stream.';
      const invite = SH.shown && !SH.shown.note ? `Watch on Home Stream: ${v.link || ''}\nName: ${SH.shown.name}\nPassword: ${SH.shown.password}` : '';
      box.innerHTML = `
        <div class="share-head">
          <div><h2>Share outside my home</h2><p class="share-status ${esc(v.phase)}">${status}</p></div>
          <button class="switch${v.on ? ' on' : ''}" id="sh-toggle" role="switch" aria-checked="${v.on}" aria-label="Share outside my home"><span></span></button>
        </div>
        ${v.on ? sharingSteps(v) : ''}
        ${v.pausedUntil ? `<p class="share-alert">Signing in is paused until ${new Date(v.pausedUntil).toLocaleTimeString()} after many wrong passwords. People already signed in can keep watching.</p>` : ''}
        ${SH.shown && SH.shown.note ? `<div class="share-new"><p>${esc(SH.shown.note)}</p><button class="linkish" id="sh-hide">OK</button></div>` : ''}
        ${SH.shown && !SH.shown.note ? `<div class="share-new"><p><b>${esc(SH.shown.name)}</b>'s password is <code>${esc(SH.shown.password)}</code>. Send it privately. You can see it again here any time with View password.</p>
          <textarea id="sh-invite" readonly rows="4">${esc(invite)}</textarea><button class="btn btn-ghost small" id="sh-copy">Copy invite</button> <button class="linkish" id="sh-hide">Hide</button></div>` : ''}

        <h3>1. Your web address</h3>
        <p class="hint">A free name that always points to your home, even when your internet address changes. Sign in at <a href="https://www.duckdns.org" target="_blank" rel="noopener">duckdns.org</a>, type a name and press "add domain", then copy the token shown at the top.</p>
        <div class="share-row">
          <label>Name <span class="suffix-in"><input id="sh-domain" value="${esc(s.domain)}" placeholder="yourname" autocapitalize="none" autocorrect="off" spellcheck="false"><span>.duckdns.org</span></span></label>
          <label>Token <input id="sh-token" type="password" autocomplete="off" placeholder="${s.hasToken ? 'saved (paste a new one to change it)' : 'paste the token'}"></label>
          <button class="btn btn-ghost small" id="sh-save">Save</button>
        </div>

        <h3>2. Who can sign in</h3>
        <div class="share-users">${v.users.map((u) => `<div class="share-user">
          <div><b>${esc(u.name)}</b>${u.role === 'owner' ? ' <span class="tag">you</span>' : ''}<small>${u.lastLogin ? `signed in ${ago(u.lastLogin)} from ${esc(u.lastIp)}` : 'not signed in yet'}${u.devices ? ` · ${u.devices} device${u.devices > 1 ? 's' : ''}` : ''}</small></div>
          <button class="linkish" data-sh-view="${esc(u.name)}">View password</button><button class="linkish" data-sh-pass="${esc(u.name)}">New password</button><button class="linkish" data-sh-remove="${esc(u.name)}">Remove</button></div>`).join('') || '<p class="hint">No accounts yet.</p>'}</div>
        <div class="share-row">
          <input id="sh-name" placeholder="Name, e.g. alex" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="32">
          <label class="check"><input type="checkbox" id="sh-owner" ${v.users.some((u) => u.role === 'owner') ? '' : 'checked'}> This is me (my watch progress)</label>
          <button class="btn btn-ghost small" id="sh-add">Add</button>
        </div>
        <p class="hint">Friends get their own watch progress and can only browse and play. Nobody can change anything from outside.</p>

        <h3>3. Limits</h3>
        <div class="share-row">
          <label>Watching from outside at once (not counting you) <select id="sh-max">${[1, 2, 3, 4, 5].map((n) => `<option ${n === s.maxStreams ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
          <label>Quality from outside <select id="sh-mbps" ${v.gpu ? '' : 'disabled'}>${[[0, 'Original'], [40, 'Up to 40 Mbps'], [20, 'Up to 20 Mbps'], [10, 'Up to 10 Mbps'], [5, 'Up to 5 Mbps']].map(([n, l]) => `<option value="${n}" ${n === s.maxMbps ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="check"><input type="checkbox" id="sh-awake" ${s.keepAwake ? 'checked' : ''}> Keep this PC awake while sharing is on</label>
        </div>
        <p class="hint">Original quality depends on your home's upload speed: 4K films often need 40 to 80 Mbps, HD 8 to 15. A limit converts bigger files down on the graphics card while someone outside is watching.</p>

        ${v.watching.length ? `<h3>Watching now</h3><ul class="share-log">${v.watching.map((w) => `<li><span>${ago(w.since)}</span><b>${esc(w.user)}</b> ${esc(w.title || '')}</li>`).join('')}</ul>` : ''}
        ${v.activity.length ? `<h3>Recent activity</h3><ul class="share-log">${v.activity.slice(0, 15).map((a) => `<li class="${esc(a.kind)}"><span>${ago(a.at)}</span>${esc(a.text)}</li>`).join('')}</ul>` : ''}
        <p><button class="linkish" id="sh-signout">Sign everyone out</button></p>`;

      const act = async (fn, okMsg) => { try { const r = await fn(); if (r && r.view) SH.view = r.view; else if (r && r.settings) SH.view = r; renderSharing(); if (okMsg) toast(okMsg); return r; } catch (e) { toast(e.message); return null; } };
      $('#sh-toggle').onclick = () => act(() => shApi('toggle', { on: !v.on })).then(onChange);
      $('#sh-save').onclick = () => act(() => shApi('settings', { domain: $('#sh-domain').value, token: $('#sh-token').value }), 'Saved');
      $('#sh-add').onclick = async () => {
        const r = await act(() => shApi('users', { name: $('#sh-name').value, role: $('#sh-owner').checked ? 'owner' : 'guest' }));
        if (r && r.password) { SH.shown = { name: r.name, password: r.password }; renderSharing(); }
      };
      $$('[data-sh-pass]', box).forEach((b) => { b.onclick = async () => {
        if (!confirm(`Make a new password for ${b.dataset.shPass}? Their devices will be signed out.`)) return;
        const r = await act(() => post(`/api/admin/sharing/users/${encodeURIComponent(b.dataset.shPass)}/password`, {}));
        if (r && r.password) { SH.shown = { name: r.name, password: r.password }; renderSharing(); }
      }; });
      $$('[data-sh-view]', box).forEach((b) => { b.onclick = async () => {
        let r = null;
        try { r = await post(`/api/admin/sharing/users/${encodeURIComponent(b.dataset.shView)}/view`, {}); } catch (e) {
          SH.shown = { name: b.dataset.shView, note: e.message };
        }
        if (r && r.view) SH.view = r.view;
        if (r && r.password) SH.shown = { name: r.name, password: r.password };
        renderSharing();
        const n = $('#sheet .share-new'); if (n) n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }; });
      if ($('#sh-hide')) $('#sh-hide').onclick = () => { SH.shown = null; renderSharing(); };
      $$('[data-sh-remove]', box).forEach((b) => { b.onclick = () => {
        if (confirm(`Remove ${b.dataset.shRemove}? They're signed out right away.`)) act(() => post(`/api/admin/sharing/users/${encodeURIComponent(b.dataset.shRemove)}/remove`, {}), 'Removed');
      }; });
      $('#sh-max').onchange = () => act(() => shApi('settings', { maxStreams: Number($('#sh-max').value) }), 'Saved');
      $('#sh-mbps').onchange = () => act(() => shApi('settings', { maxMbps: Number($('#sh-mbps').value) }), 'Saved');
      $('#sh-awake').onchange = () => act(() => shApi('settings', { keepAwake: $('#sh-awake').checked }), 'Saved');
      $('#sh-signout').onclick = () => { if (confirm('Sign out every device that is signed in from outside?')) act(() => shApi('signout-all'), 'Everyone was signed out'); };
      if ($('#sh-fw')) $('#sh-fw').onclick = () => act(() => shApi('firewall'), 'Confirm on the PC: Windows asks for permission');
      if ($('#sh-copy')) $('#sh-copy').onclick = async () => {
        const t = $('#sh-invite');
        try { if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(t.value); else { t.select(); document.execCommand('copy'); } toast('Invite copied'); } catch { t.select(); }
      };
    }
    return { open, stop: () => clearInterval(SH.timer) };
  }

  window.HSTopActions = { esc, portrait, ICON_CLOSE, sharingButton, profileButton, savedProfile, createSharing };
})();
