import { getSaved, saveCamera, removeCamera } from '/common.js';
import { createViewer, esc } from '/viewer.js';

const tilesEl = document.getElementById('tiles');
const savedEl = document.getElementById('saved');
const open = new Map(); // room -> tile controller

function createTile(cam) {
  if (open.has(cam.room)) return;
  const viewer = createViewer(tilesEl, cam, { onClose: () => open.delete(cam.room) });
  open.set(cam.room, {
    close() {
      viewer.close();
      open.delete(cam.room);
    },
  });
}

function parseInput(text, keyText) {
  text = text.trim();
  const hashIdx = text.indexOf('#');
  if (hashIdx >= 0) {
    const p = new URLSearchParams(text.slice(hashIdx + 1));
    if (p.get('room')) return { room: p.get('room'), key: p.get('key') || keyText };
  }
  return { room: text, key: keyText };
}

function renderSaved() {
  const list = getSaved();
  if (!list.length) {
    savedEl.innerHTML = '<li class="muted">No saved cameras yet. Cameras you start or watch appear here.</li>';
    return;
  }
  savedEl.innerHTML = '';
  for (const cam of list) {
    const li = document.createElement('li');
    li.innerHTML = `<span>${esc(cam.name || cam.room)}</span>`;
    const actions = document.createElement('span');
    actions.className = 'row';
    actions.style.margin = '0';
    const watch = document.createElement('button');
    watch.textContent = 'Watch';
    watch.onclick = () => createTile(cam);
    const del = document.createElement('button');
    del.textContent = 'Forget';
    del.onclick = () => { removeCamera(cam.room); open.get(cam.room)?.close(); renderSaved(); };
    actions.append(watch, del);
    li.appendChild(actions);
    savedEl.appendChild(li);
  }
}

document.getElementById('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const { room, key } = parseInput(e.target.link.value, e.target.key.value);
  if (!room || !key) return alert('Enter a share link, or a camera ID and access key.');
  const name = e.target.name.value.trim();
  saveCamera({ room, key, name });
  createTile({ room, key, name });
  renderSaved();
  e.target.reset();
});

document.getElementById('watchAll').onclick = () => getSaved().forEach(createTile);

// Opened from a share link: watch it, remember it, then strip the key from the URL bar.
const fromHash = new URLSearchParams(location.hash.slice(1));
if (fromHash.get('room') && fromHash.get('key')) {
  const cam = { room: fromHash.get('room'), key: fromHash.get('key'), name: '' };
  const prev = getSaved().find((c) => c.room === cam.room);
  if (prev) cam.name = prev.name;
  saveCamera(cam);
  createTile(cam);
  history.replaceState(null, '', location.pathname);
}
renderSaved();
