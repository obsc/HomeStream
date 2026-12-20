'use strict';
const $ = id => document.getElementById(id);
const size = bytes => bytes == null ? 'Unavailable' : (bytes / 1073741824).toFixed(1) + ' GiB';
const percent = n => n == null ? '—' : n + '%';
const date = ms => new Date(ms).toLocaleString();
const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
function row(title, detail, action, id) {
  const el = document.createElement('div');
  el.className = 'row';
  el.append(node('div', title), node('span', detail));
  if (action) {
    const btn = node('button', action === 'signout' ? 'Sign out' : 'Revoke');
    Object.assign(btn.dataset, { action, id });
    el.append(btn);
  }
  return el;
}
function show(id, rows, empty) {
  const target = $(id);
  const next = document.createElement('div');
  next.append(...(rows.length ? rows : [node('p', empty)]));
  if (target.innerHTML !== next.innerHTML) target.replaceChildren(...next.childNodes);
}
function render(s) {
  $('status').textContent = 'Up ' + Math.floor(s.uptime / 3600) + 'h ' + Math.floor(s.uptime / 60 % 60) +
    'm · Updated ' + new Date().toLocaleTimeString() + ' · Refreshes every 5 seconds';
  $('metrics').replaceChildren(...[['CPU', percent(s.cpu)], ['NVIDIA GPU', percent(s.gpu)],
    ['Memory used', size(s.ram)], ['Media sent', s.mbps == null ? '—' : s.mbps.toFixed(1) + ' Mbps']].map(([label, value]) => {
    const tile = document.createElement('div');
    tile.append(node('span', label), node('strong', value));
    return tile;
  }));
  show('viewers', [
    ...s.viewers.map(v => row(v.title, v.user + ' · ' + v.mode, v.signedIn ? 'signout' : '', v.id)),
    ...s.shares.filter(l => l.streams).map(l => row(l.name, l.streams + ' clip streams')),
    ...(s.party ? [row('Watch Party', 'Active')] : [])
  ], 'No recent playback');
  const j = s.jobs;
  show('jobs', [
    row(s.paused ? 'Paused' : 'Media preparation', j.queued + ' queued'),
    ...j.running.map(r => row(r.file, r.kind + ' · ' + r.progress + '%')),
    ...(j.reading ? [row(j.reading.file, 'Reading subtitles')] : []),
    ...(s.converting ? [row(s.converting, 'Converting clip')] : []),
    ...s.failed.map(file => row(file, 'Failed')),
    ...(s.failedClips ? [row('Failed clips', s.failedClips + ' · Retry in Studio')] : []),
    row('Encoder', j.encoder)
  ]);
  $('pause').dataset.action = s.paused ? 'resume' : 'pause';
  $('pause').textContent = s.paused ? 'Resume preparation' : 'Pause preparation';
  show('storage', [row(s.files + ' library videos', size(s.media)), row('Game Clips', size(s.recordings)),
    row(j.prepared + ' prepared copies', size(s.cache) + (s.limit ? ' / ' + s.limit + ' GiB' : '')),
    row('Free on cache drive', size(s.free)), row('Reserved space', (s.reserve || 0) + ' GiB')]);
  show('links', s.shares.map(l => row(l.name, 'Expires ' + date(l.expires), 'revoke', l.id)), 'No active links');
  show('sharing', [row('HTTPS', s.phase), row('Certificate expiry', s.certificate ? date(s.certificate) : 'Unavailable'),
    ...(s.error ? [row('Error', s.error)] : [])]);
  show('activity', s.activity.map(e => row(e.text, date(e.at))), 'No recent account events');
}
let timer, generation = 0;
async function refresh(action, id) {
  clearTimeout(timer);
  const current = ++generation;
  try {
    if (action) {
      const r = await fetch('/control/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id }) });
      if (!r.ok) throw new Error('Action failed. Refresh to check the server.');
    }
    const r = await fetch('/control/status', { cache: 'no-store' });
    if (!r.ok) throw new Error('Server unavailable');
    const data = await r.json();
    if (generation === current) render(data);
  } catch (e) { $('status').textContent = e.message + ' · Retrying…'; }
  finally { if (generation === current) timer = setTimeout(() => refresh(), 5000); }
}
document.addEventListener('click', e => {
  const { action, id } = e.target.dataset;
  if (!action) return;
  const message = { cache: 'Clear idle prepared copies?', revoke: 'Stop this clip link immediately?', signout: 'Disconnect and sign out this device?' }[action];
  if (!message || confirm(message)) refresh(action, id);
});
refresh();
