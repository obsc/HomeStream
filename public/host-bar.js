'use strict';
// Control Center and Game Clips: the same Sharing and profile buttons as the home page.
(() => {
  const { sharingButton, profileButton, savedProfile, createSharing } = window.HSTopActions; // public/top-actions.js
  const make = (className, html = '') => Object.assign(document.createElement('div'), { className, innerHTML: html });
  let viewer = {};
  try { viewer = JSON.parse(localStorage.getItem('hs.viewer')) || {}; } catch { /* nothing saved: the default portrait */ }

  const actions = make('top-actions');
  const modal = make('modal', '<div class="modal-backdrop" data-close></div><div class="sheet" id="sheet" role="dialog" aria-modal="true"></div>');
  modal.id = 'modal';
  const note = make('toast');
  note.setAttribute('role', 'status');
  modal.hidden = note.hidden = true;
  document.querySelector('.host-nav').append(actions);
  document.body.append(modal, note);

  let noteTimer;
  function toast(text) {
    note.textContent = text;
    note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { note.hidden = true; }, 3500);
  }
  async function api(url, options) {
    const r = await fetch(url, options);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || r.statusText);
    return body;
  }
  const post = (url, data) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

  function openModal(label) {
    modal.lastChild.setAttribute('aria-label', label);
    modal.hidden = false;
    modal.scrollTop = 0;
    modal.querySelector('.sheet-close').focus({ preventScroll: true });
  }
  function closeModal() {
    sharing.stop();
    modal.hidden = true;
    const shown = opener.isConnected && opener.getClientRects().length; // it may be gone now that sharing has changed
    (shown ? opener : actions.firstChild).focus({ preventScroll: true });
    refresh();
  }
  // Any other [data-open-sharing] button on the page opens the same dialog.
  let opener;
  function openSharing(e) {
    opener = e.currentTarget;
    sharing.open();
  }
  document.querySelectorAll('[data-open-sharing]').forEach((button) => { button.onclick = openSharing; });
  modal.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) closeModal(); });

  const sharing = createSharing({ api, post, toast, openModal, onChange: refresh });
  const draw = (on) => {
    const focused = actions.firstChild === document.activeElement;
    const button = sharingButton(on, openSharing);
    if (actions.firstChild) actions.firstChild.replaceWith(button);
    else actions.append(button);
    if (focused) button.focus({ preventScroll: true });
  };
  draw(false);
  // With no saved profile, the home page asks who's watching.
  actions.append(profileButton(viewer, () => { savedProfile().forget(); location.href = '/'; }));

  let on = false, phase, timer;
  async function refresh() {
    clearTimeout(timer);
    const view = await api('/api/admin/sharing').catch(() => null);
    if (view) {
      if (view.on !== on) draw(on = view.on);
      if (phase !== view.phase) window.dispatchEvent(new CustomEvent('hs-sharing', { detail: phase = view.phase }));
    }
    clearTimeout(timer);
    // Not settled: starting, turning off, or due to try again after an error.
    if (!view || on !== (phase === 'on')) timer = setTimeout(refresh, 3000);
  }
  refresh();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); }); // changed in another tab
})();
