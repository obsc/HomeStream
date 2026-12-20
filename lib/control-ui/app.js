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
function meter(label, value, max) {
  const el = document.createElement('progress');
  el.setAttribute('aria-label', label);
  if (max && Number.isFinite(value)) { el.max = max; el.value = value; }
  return el;
}
function batch(label, data, unit) {
  const { done, total } = data;
  const pct = total ? 100 * done / total : 0;
  return [row(done.toLocaleString() + ' / ' + total.toLocaleString() + ' ' + unit,
    pct > 0 && pct < 0.1 ? '<0.1%' : (Math.floor(pct * 10) / 10) + '%'),
    meter(label, done, total)];
}
function title(text) { return Object.assign(node('p', text), { className: 'title' }); }
function estimate(ms) {
  if (!ms) return node('p', 'Estimating time remaining…');
  const mins = Math.max(1, Math.round(ms / 60000));
  return title('About ' + (mins < 60 ? mins + ' min' : Math.floor(mins / 60) + ' h ' + mins % 60 + ' min') + ' left');
}
function historyChart(samples, field, label, format) {
  const values = samples.filter(p => Number.isFinite(p[field]));
  if (values.length < 2) return node('small', values.length ? 'Collecting history…' : 'No samples');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  const data = values.map(p => p[field]);
  const percent = field === 'cpu' || field === 'gpu';
  const floor = field === 'ram' || field === 'free' ? 1073741824 : 0;
  const min = percent ? 0 : Math.min(...data);
  const max = percent ? 100 : Math.max(...data, min + floor);
  const start = samples[0].time, span = samples.at(-1).time - start;
  svg.setAttribute('viewBox', '0 0 220 52');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  const low = format(Math.min(...data)), high = format(Math.max(...data));
  const range = low === high ? low : low + ' – ' + high;
  svg.setAttribute('aria-label', label + ' range ' + range);
  path.setAttribute('d', values.map((p, i) => {
    const x = 2 + 216 * (p.time - start) / span;
    const y = max === min ? 26 : 48 - 44 * (p[field] - min) / (max - min);
    return (i && p.time - values[i - 1].time < 30000 ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
  }).join(' '));
  svg.append(path);
  const graph = node('figure', '');
  graph.append(svg, node('figcaption', range));
  svg.onpointermove = e => {
    const bounds = svg.getBoundingClientRect();
    const t = start + span * (e.clientX - bounds.left) / bounds.width;
    const p = values.reduce((a, b) => Math.abs(a.time - t) < Math.abs(b.time - t) ? a : b);
    graph.lastChild.textContent = new Date(p.time).toLocaleTimeString() + '  ' + format(p[field]);
  };
  svg.onpointerleave = () => { graph.lastChild.textContent = range; };
  return graph;
}
function work(s) {
  const t = s.timing, tr = s.translation, j = s.jobs;
  const scanning = t.phase === 'Scanning library' || t.phase === 'Starting';
  const timing = [title(t.phase)];
  if (scanning) timing.push(meter('Scanning library'));
  else if (t.total) timing.push(...batch('Timing pass', t, 'videos'));
  if (t.total > t.done && !scanning && !/Waiting|Disabled|Error|Interrupted/.test(t.phase)) timing.push(estimate(t.eta));
  if (t.current) timing.push(node('p', t.current));
  timing.push(node('p', t.checked.toLocaleString() + ' tracks checked · ' + t.moved.toLocaleString() + ' corrected since restart'));
  if (t.failed || t.deferred) timing.push(node('p', t.failed + ' failed · ' + t.deferred + ' deferred'));
  show('timing', timing);
  const translations = [];
  if (tr?.total) {
    translations.push(title(tr.done === tr.total ? 'Batch complete' : tr.recent ? 'Local model active' : 'No recent model activity'),
      ...batch('Translation batch', tr, 'requests'));
    if (tr.recent && tr.done < tr.total) translations.push(estimate(tr.eta));
    if (tr.next.length) translations.push(node('p', 'First pending · ' + tr.next[0]));
    translations.push(node('p', tr.translated + ' translated · ' + tr.review + ' need review'),
      node('p', 'Last result · ' + date(tr.last)));
  }
  show('translation', translations, 'No translation batch');
  const media = [title(s.paused ? 'Paused' : j.running.length ? 'Running' : j.queued ? 'Waiting' : 'Idle')];
  for (const r of j.running) media.push(row(r.kind, percent(r.progress)), meter(r.kind, r.progress, 100), estimate(r.eta), node('p', r.file));
  media.push(node('p', j.queued + ' queued · ' + j.prepared + ' prepared copies'));
  show('jobs', media);
  const lists = [
    ['Timing', scanning ? null : Math.max(0, t.total - t.done - (t.failed || 0) - Number(!!t.current)), [t.next]],
    ['Translation', tr ? tr.total - tr.done : 0, tr?.next || []],
    ['Preparation', j.queued, s.upcoming],
    ['Subtitle OCR', j.readingQueued || 0, []], ['Clips', s.clipsQueued.length, s.clipsQueued]
  ];
  $('queueTitle').textContent = 'Pending · ' + lists.filter(([, n]) => n !== 0).map(([label, n]) =>
    label + ' ' + (n == null ? '…' : n.toLocaleString())).join(' · ');
  const pending = [];
  for (const [label, count, items] of lists) {
    if (!count) continue;
    pending.push(row(label, count.toLocaleString() + ' pending'));
    for (const item of items.filter(Boolean).slice(0, 3)) pending.push(node('p', item));
  }
  if (!pending.length && !scanning) $('queueTitle').textContent = 'No pending work';
  show('pending', pending, scanning ? 'Scanning library…' : 'Queues empty');
}
function render(s) {
  $('status').textContent = 'Up ' + Math.floor(s.uptime / 3600) + 'h ' + Math.floor(s.uptime / 60 % 60) +
    'm · Updated ' + new Date().toLocaleTimeString() + ' · Refreshes every 5 seconds';
  const samples = s.history || [];
  const span = samples.length > 1 ? Math.ceil((samples.at(-1).time - samples[0].time) / 60000) : 0;
  $('period').textContent = span ? 'Last ' + span + ' min • Hover for sample values' : 'History starts with the server. Sampling every 10 seconds.';
  $('metrics').replaceChildren(...[['CPU', 'cpu', percent], ['NVIDIA GPU', 'gpu', percent],
    ['Memory used', 'ram', size], ['Media sent', 'mbps', n => n == null ? '—' : n.toFixed(1) + ' Mbps'],
    ['Free space', 'free', size]].map(([label, field, format]) => {
    const tile = document.createElement('div');
    tile.append(node('span', label), node('strong', format(s[field])), historyChart(samples, field, label, format));
    return tile;
  }));
  show('viewers', [
    ...s.viewers.map(v => row(v.title, v.user + ' · ' + v.mode, v.signedIn ? 'signout' : '', v.id)),
    ...s.shares.filter(l => l.streams).map(l => row(l.name, l.streams + ' clip streams')),
    ...(s.party ? [row('Watch Party', 'Active')] : [])
  ], 'No recent playback');
  const j = s.jobs;
  work(s);
  show('other', [
    ...(j.checkingFile ? [row(j.checkingFile, 'Checking video')] : []),
    ...(s.searching ? [row(s.searching, 'Searching subtitles')] : []),
    ...(j.reading ? [row(j.reading.file, 'Reading subtitles')] : []),
    ...(s.converting ? [row(s.converting, 'Converting clip'), meter('Clip conversion')] : []),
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
  } catch (e) { if ($('metrics').querySelector('.loading')) $('metrics').replaceChildren(); $('status').textContent = e.message + ' · Retrying…'; }
  finally { if (generation === current) timer = setTimeout(() => refresh(), 5000); }
}
document.addEventListener('click', e => {
  const { action, id } = e.target.dataset;
  if (!action) return;
  const message = { cache: 'Clear idle prepared copies?', revoke: 'Stop this clip link immediately?', signout: 'Disconnect and sign out this device?' }[action];
  if (!message || confirm(message)) refresh(action, id);
});
refresh();
