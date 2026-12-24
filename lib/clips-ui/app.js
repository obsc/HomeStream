'use strict';
const $ = selector => document.querySelector(selector);
let clips, current, phase, expiry; // phase: whether sharing is on, from host-bar.js; unset until it answers
const title = clip => clip.title || clip.name.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
const details = clip => new Date(clip.time).toLocaleDateString() + ' · ' + (clip.size / 1048576).toFixed(1) + ' MB';

function list() {
  const query = $('#filter').value.trim().toLowerCase();
  const items = clips.filter(c => [c.title, c.name, c.description].join(' ').toLowerCase().includes(query));
  $('nav').replaceChildren(...items.map(clip => {
    const button = document.createElement('button');
    button.textContent = title(clip);
    button.title = clip.name;
    const sub = document.createElement('small');
    sub.textContent = details(clip);
    button.append(sub);
    if (current === clip) button.setAttribute('aria-current', 'true');
    button.onclick = () => {
      if (current === clip) return;
      if (dirty() && !confirm('Discard unsaved changes?')) return;
      select(clip);
    };
    return button;
  }));
  if (!items.length) $('nav').textContent = 'No matches';
}

function link() {
  clearTimeout(expiry);
  $('#shareTarget').textContent = 'Shares the entire clip · ' + title(current);
  const active = current.expires > Date.now();
  const on = phase === 'on';
  const starting = phase === 'starting';
  if ($('#shareOff').contains(document.activeElement) && (on || starting)) $('#sharing-btn').focus({ preventScroll: true });
  $('#shareOff').hidden = !phase || on || starting;
  $('#shareStarting').hidden = !starting;
  $('#shareInfo').hidden = $('select').hidden = $('#share').hidden = !on;
  $('#paused').hidden = !phase || on || !active;
  $('#live').hidden = !on || !active;
  $('#revoke').hidden = !active;
  $('#share').textContent = active ? 'Replace link' : 'Create link';
  $('#share').disabled = !current.compatible;
  $('#url').value = active ? current.url || '' : '';
  $('#copy').disabled = !$('#url').value;
  if (active) {
    const until = new Date(current.expires).toLocaleString();
    $('#expiry').textContent = 'Expires ' + until;
    $('#paused').textContent = 'This clip has a link that is unavailable while sharing is off. It works again once sharing is on, until ' + until + '.';
    expiry = setTimeout(link, current.expires - Date.now() + 1);
  }
}

function play() {
  $('#playError').hidden = true;
  $('#title').disabled = $('#description').disabled = $('.primary').disabled = !current.compatible && !current.failed;
  $('#convert').hidden = !current.failed;
  $('#prep').textContent = current.compatible ? 'Ready to share' :
    current.failed ? 'Conversion failed. Original kept.' : 'Preparing streaming MP4…';
  stopPreview();
  $('#trim').open = false;
  $('#trim').hidden = true;
  $('#exportStatus').textContent = '';
  $('#mute').checked = false;
  $('video').src = '/clips/' + current.id + '/video';
}

function select(clip) {
  current = clip;
  $('#result').textContent = '';
  $('#file').textContent = clip.name + ' · ' + details(clip);
  $('#title').value = clip.title || '';
  $('#title').placeholder = title(clip);
  $('#description').value = clip.description || '';
  play();
  link();
  list();
}

function dirty() {
  return current && ($('#title').value.trim() !== (current.title || '') ||
    $('#description').value.trim() !== (current.description || ''));
}

async function update(action, data, message, button) {
  const clip = current;
  button.disabled = true;
  $('#result').textContent = action === 'convert' ? 'Making an MP4 copy…' : '';
  try {
    const response = await fetch('/clips/' + clip.id + '/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    });
    if (response.status === 404) throw new Error('Clip changed. Refresh this page.');
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (action === 'trim') {
      if (current?.id !== clip.id || dirty()) { $('#exportStatus').textContent = 'Highlight saved. Refresh to view.'; return; }
      current = null;
      $('#filter').value = '';
      await load(result.name);
      $('#result').textContent = 'Highlight saved. Review it before creating a link.';
      return;
    }
    Object.assign(clip, result);
    if (current !== clip) return;
    if (action === 'edit') list();
    if (action === 'convert') return await load(clip.name);
    link();
    $('#result').textContent = message;
  } catch (error) {
    if (action === 'trim') $('#exportStatus').textContent = error.message;
    else if (current === clip) $('#result').textContent = error.message;
  } finally {
    button.disabled = false;
    if (button.id === 'share') link();
  }
}

const player = $('video');
let previewing = false, wasMuted;
function stopPreview() {
  if (!previewing) return;
  previewing = false;
  player.pause();
  player.muted = wasMuted;
  $('#preview').textContent = 'Preview';
}
const cut = point => $('#' + point + 'Time').valueAsNumber;
function setPoint(point, value, seek = true) {
  stopPreview();
  const v = Math.min(player.duration, Math.max(0, value));
  if (!Number.isFinite(v)) return;
  for (const suffix of ['Range', 'Time']) {
    const input = $('#' + point + suffix);
    input.max = player.duration.toFixed(2);
    input.value = v.toFixed(2);
  }
  if (seek) player.currentTime = v;
  const length = cut('end') - cut('start');
  $('#length').textContent = length >= .25 ? length.toFixed(2) + ' s selected' : 'Select at least 0.25 s';
  $('#preview').disabled = !(length >= .25);
}
player.onloadedmetadata = () => {
  if (!current?.compatible || !Number.isFinite(player.duration)) return;
  $('#trim').hidden = false;
  $('#highlight').value = title(current).slice(0, 145) + ' · Highlight';
  setPoint('start', 0, false);
  setPoint('end', player.duration, false);
};
for (const point of ['start', 'end']) {
  $('#' + point + 'Range').oninput = e => setPoint(point, e.target.valueAsNumber);
  $('#' + point + 'Time').onchange = e => setPoint(point, e.target.valueAsNumber || 0);
}
$('#markIn').onclick = () => setPoint('start', player.currentTime);
$('#markOut').onclick = () => setPoint('end', player.currentTime);
$('#preview').onclick = () => {
  if (previewing) return stopPreview();
  previewing = true;
  wasMuted = player.muted;
  player.muted = wasMuted || $('#mute').checked;
  player.currentTime = cut('start');
  $('#preview').textContent = 'Stop';
  player.play().catch(stopPreview);
};
player.ontimeupdate = () => { if (previewing && player.currentTime >= cut('end')) stopPreview(); };
player.onended = stopPreview;
$('#export').onclick = e => {
  stopPreview();
  const start = cut('start'), end = cut('end'), title = $('#highlight').value.trim();
  if (dirty()) { $('#exportStatus').textContent = 'Save your title or description changes first.'; return; }
  if (!title || !(end - start >= .25)) { $('#exportStatus').textContent = 'Check title and selection.'; return; }
  $('#exportStatus').textContent = 'Exporting highlight…';
  update('trim', { start, end, title, mute: $('#mute').checked }, '', e.currentTarget);
};
$('#filter').oninput = list;
$('video').onerror = () => { $('#playError').hidden = false; };
$('form').onsubmit = event => {
  event.preventDefault();
  update('edit', { title: $('#title').value, description: $('#description').value }, 'Saved', $('.primary'));
};
$('#convert').onclick = event => update('convert', {}, 'MP4 ready', event.currentTarget);
$('#share').onclick = event => update('share', { hours: Number($('select').value) }, 'Link ready', event.currentTarget);
$('#revoke').onclick = event => update('revoke', {}, 'Link revoked', event.currentTarget);
$('#copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('#url').value);
    $('#result').textContent = 'Copied';
  } catch {
    $('#url').select();
    $('#result').textContent = document.execCommand('copy') ? 'Copied' : 'Copy the selected link.';
  }
};
window.addEventListener('beforeunload', event => {
  if (dirty()) { event.preventDefault(); event.returnValue = ''; }
});

let refresh;
async function load(previous) {
  clearTimeout(refresh);
  const response = await fetch('/clips/list');
  if (!response.ok) throw new Error('Cannot read Game Clips. Check the folder and refresh.');
  const data = await response.json();
  const pending = data.clips.some(c => !c.compatible && !c.failed);
  if (pending || !data.clips.length || dirty()) {
    refresh = setTimeout(() => load(current?.name).catch(showError), 6000);
  }
  if (dirty()) { // keep the edits, but not outdated links
    for (const clip of clips) {
      const { expires, url } = data.clips.find(c => c.id === clip.id) || {};
      Object.assign(clip, { expires, url });
    }
    link();
    return;
  }
  clips = data.clips;
  if (!clips.length) {
    $('#workspace').hidden = true;
    $('#notice').textContent = 'Add recordings to Media / Game Clips, then refresh this page.';
    return;
  }
  $('#notice').textContent = clips.length + (clips.length === 1 ? ' recording' : ' recordings') + ' · Newest first';
  $('#workspace').hidden = false;
  const selected = clips.find(c => c.id === current?.id) || clips.find(c => c.name === previous) ||
    clips.find(c => c.name === previous?.replace(/\.[^.]+$/, '.mp4')) || clips[0];
  if (selected.id === current?.id && selected.failed === current.failed) {
    current = selected;
    link();
    list();
  } else select(selected);
}
function showError(error) { $('#notice').textContent = error.message; }
load().catch(showError);
window.addEventListener('hs-sharing', event => {
  phase = event.detail;
  if (current) link();
  if (phase === 'on') load(current?.name).catch(showError); // the list has link addresses only while sharing is on
});
