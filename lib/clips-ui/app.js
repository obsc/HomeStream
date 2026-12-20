'use strict';
const $ = selector => document.querySelector(selector);
let clips, current, sharing, expiry;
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
  const active = current.expires > Date.now();
  $('#live').hidden = !active;
  $('#revoke').hidden = !active;
  $('#share').textContent = active ? 'Replace link' : 'Create link';
  $('#share').disabled = !sharing || !current.compatible;
  $('#url').value = active ? current.url || '' : '';
  $('#copy').disabled = !$('#url').value;
  if (active) {
    $('#expiry').textContent = 'Expires ' + new Date(current.expires).toLocaleString();
    expiry = setTimeout(link, current.expires - Date.now() + 1);
  }
}

function play() {
  $('#playError').hidden = true;
  $('#title').disabled = $('#description').disabled = $('.primary').disabled = !current.compatible && !current.failed;
  $('#convert').hidden = !current.failed;
  $('#prep').textContent = current.compatible ? 'Ready to share' :
    current.failed ? 'Conversion failed. Original kept.' : 'Preparing streaming MP4…';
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
    Object.assign(clip, result);
    if (current !== clip) return;
    if (action === 'edit') list();
    if (action === 'convert') return await load(clip.name);
    link();
    $('#result').textContent = message;
  } catch (error) {
    if (current === clip) $('#result').textContent = error.message;
  } finally { button.disabled = false; }
}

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
  const pending = data.clips.some(c => !c.compatible);
  if (pending || !data.clips.length || dirty()) {
    refresh = setTimeout(() => load(current?.name).catch(showError), 6000);
  }
  if (dirty()) return;
  ({ clips, sharing } = data);
  if (!clips.length) {
    $('#workspace').hidden = true;
    $('#notice').textContent = 'Add recordings to Media / Game Clips, then refresh this page.';
    return;
  }
  $('#notice').textContent = clips.length + (clips.length === 1 ? ' recording' : ' recordings') +
    (sharing ? ' · Newest first' : ' · Turn on outside sharing from Home Stream to create links.');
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
