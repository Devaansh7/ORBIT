const camsEl = document.getElementById('cams');
const STORE = 'echo.publicCams';

import { esc } from '/viewer.js';
import { mediaFor, youtubeEmbed, isHttpUrl } from '/media.js';

function getMine() {
  try { return JSON.parse(localStorage.getItem(STORE)) || []; } catch { return []; }
}
function setMine(list) {
  try { localStorage.setItem(STORE, JSON.stringify(list)); } catch {}
}

function card(cam, removable) {
  const el = document.createElement('div');
  el.appendChild(mediaFor(cam));
  const title = document.createElement('div');
  title.className = 'cam-title';
  title.innerHTML = `<strong title="${esc(cam.note || '')}">${esc(cam.name)}</strong>`;
  if (removable) {
    const btn = document.createElement('button');
    btn.textContent = 'Remove';
    btn.onclick = () => { setMine(getMine().filter((c) => c.id !== cam.id)); render(); };
    title.appendChild(btn);
  }
  el.appendChild(title);
  return el;
}

let defaults = [];
function render() {
  camsEl.innerHTML = '';
  const valid = (c) => c && c.name && c.url && (c.type !== 'youtube' ? isHttpUrl(c.url) : true);
  defaults.filter(valid).forEach((c) => camsEl.appendChild(card(c, false)));
  getMine().filter(valid).forEach((c) => camsEl.appendChild(card(c, true)));
  if (!camsEl.children.length) camsEl.innerHTML = '<p class="muted">No cameras yet. Add one below.</p>';
}

document.getElementById('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const cam = { id: crypto.randomUUID(), name: f.name.value.trim(), type: f.type.value, url: f.url.value.trim() };
  const lat = parseFloat(f.lat.value);
  const lng = parseFloat(f.lng.value);
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) Object.assign(cam, { lat, lng });
  if (cam.type === 'youtube' ? !youtubeEmbed(cam.url) : !isHttpUrl(cam.url)) {
    return alert(cam.type === 'youtube' ? 'Enter a YouTube video/live link or a channel ID (starts with UC).' : 'Enter a full http(s) link.');
  }
  setMine([...getMine(), cam]);
  f.reset();
  render();
});

fetch('/public-cams.json')
  .then((r) => r.json())
  .then((list) => { defaults = Array.isArray(list) ? list : []; })
  .catch(() => {})
  .finally(render);

// Opened from the map ("Add a public camera here"): prefill the location.
const fromMap = new URLSearchParams(location.hash.slice(1));
if (fromMap.get('lat') && fromMap.get('lng')) {
  const f = document.getElementById('addForm');
  f.lat.value = fromMap.get('lat');
  f.lng.value = fromMap.get('lng');
  f.name.focus();
}
