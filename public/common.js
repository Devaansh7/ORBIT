// Shared helpers for all pages.

export function connectSignaling(onMessage) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.addEventListener('message', (e) => {
    try { onMessage(JSON.parse(e.data)); } catch (err) { console.error(err); }
  });
  ws.sendJson = (obj) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(obj));
  return ws;
}

export function randomId(len = 10) {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

// Saved cameras live only in this browser (localStorage), never on the server.
const STORE = 'echo.savedCameras';
export function getSaved() {
  try { return JSON.parse(localStorage.getItem(STORE)) || []; } catch { return []; }
}
export function saveCamera(cam) {
  const list = getSaved().filter((c) => c.room !== cam.room);
  list.unshift(cam);
  try { localStorage.setItem(STORE, JSON.stringify(list.slice(0, 50))); } catch {}
}
export function removeCamera(room) {
  try { localStorage.setItem(STORE, JSON.stringify(getSaved().filter((c) => c.room !== room))); } catch {}
}

// Link format puts secrets in the #fragment, which browsers never send to servers.
export function shareLink(room, key) {
  return `${location.origin}/watch#room=${encodeURIComponent(room)}&key=${encodeURIComponent(key)}`;
}

export function setStatus(el, text, kind = '') {
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
}

export function updateCamera(room, patch) {
  const list = getSaved().map((c) => (c.room === room ? { ...c, ...patch } : c));
  try { localStorage.setItem(STORE, JSON.stringify(list)); } catch {}
}
