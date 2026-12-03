import { connectSignaling, randomId, shareLink, setStatus, saveCamera } from '/common.js';

const $ = (id) => document.getElementById(id);
const preview = $('preview');
const statusEl = $('status');

// This device keeps the same camera ID + key between visits, so links stay valid.
const ID_STORE = 'echo.thisCamera';
let identity;
try { identity = JSON.parse(localStorage.getItem(ID_STORE)); } catch {}
if (!identity?.room) identity = { room: randomId(10), key: randomId(16), name: '' };
const persist = () => { try { localStorage.setItem(ID_STORE, JSON.stringify(identity)); } catch {} };
persist();
$('camName').value = identity.name || '';
$('mapChk').checked = !!identity.showOnMap;

let stream = null;
let ws = null;
let iceServers = [];
let broadcasting = false;
let facing = 'environment';
const peers = new Map(); // viewerId -> RTCPeerConnection
let wakeLock = null;
let location_ = null; // {lat, lng} when "Show on map" is on

function getLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 300000 },
    );
  });
}

async function listCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const sel = $('camSelect');
    const current = sel.value;
    sel.innerHTML = '<option value="">Default camera</option>' +
      cams.map((c, i) => `<option value="${c.deviceId}">${(c.label || `Camera ${i + 1}`).replace(/</g, '&lt;')}</option>`).join('');
    sel.value = current;
    $('flipBtn').classList.toggle('hidden', cams.length < 2 || !broadcasting);
  } catch {}
}

async function getStream() {
  const deviceId = $('camSelect').value;
  const video = deviceId
    ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
    : { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } };
  return navigator.mediaDevices.getUserMedia({ video, audio: $('audioChk').checked });
}

async function replaceStream() {
  const next = await getStream();
  stream?.getTracks().forEach((t) => t.stop());
  stream = next;
  preview.srcObject = stream;
  for (const pc of peers.values()) {
    for (const sender of pc.getSenders()) {
      const track = stream.getTracks().find((t) => t.kind === sender.track?.kind);
      if (track) sender.replaceTrack(track);
    }
  }
}

function renderShare() {
  const link = shareLink(identity.room, identity.key);
  $('shareLink').textContent = link;
  $('shareBox').classList.remove('hidden');
}

function renderViewers() {
  $('viewerCount').textContent = peers.size;
  const list = $('viewerList');
  if (!peers.size) {
    list.innerHTML = '<li class="muted">Nobody is watching.</li>';
    return;
  }
  list.innerHTML = '';
  let n = 1;
  for (const [id, pc] of peers) {
    const li = document.createElement('li');
    li.innerHTML = `<span>Viewer ${n++} <span class="muted">· ${pc.connectionState}</span></span>`;
    const kick = document.createElement('button');
    kick.textContent = 'Remove';
    kick.onclick = () => ws.sendJson({ type: 'kick', id });
    li.appendChild(kick);
    list.appendChild(li);
  }
}

async function addViewer(id) {
  const pc = new RTCPeerConnection({ iceServers });
  peers.set(id, pc);
  stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  pc.onicecandidate = (e) => e.candidate && ws.sendJson({ type: 'signal', to: id, data: { candidate: e.candidate } });
  pc.onconnectionstatechange = renderViewers;
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  ws.sendJson({ type: 'signal', to: id, data: { sdp: pc.localDescription } });
  renderViewers();
}

function removeViewer(id) {
  peers.get(id)?.close();
  peers.delete(id);
  renderViewers();
}

async function onMessage(msg) {
  switch (msg.type) {
    case 'config':
      iceServers = msg.iceServers;
      ws.sendJson({
        type: 'host', room: identity.room, key: identity.key, name: identity.name || 'Camera',
        location: identity.showOnMap ? location_ : null,
      });
      break;
    case 'hosting':
      setStatus(statusEl, 'Live. Share the link to let someone watch.', 'ok');
      $('liveBadge').classList.remove('hidden');
      $('liveBadge').classList.add('live');
      document.title = '● LIVE · Orbit';
      renderShare();
      break;
    case 'viewer-joined':
      addViewer(msg.id).catch((e) => console.error(e));
      break;
    case 'viewer-left':
      removeViewer(msg.id);
      break;
    case 'signal': {
      const pc = peers.get(msg.from);
      if (!pc) return;
      if (msg.data.sdp) await pc.setRemoteDescription(msg.data.sdp);
      else if (msg.data.candidate) await pc.addIceCandidate(msg.data.candidate).catch(() => {});
      break;
    }
    case 'replaced':
      stop('This camera was started on another tab or device.');
      break;
    case 'error':
      setStatus(statusEl, msg.message, 'error');
      break;
  }
}

function openSignaling() {
  ws = connectSignaling(onMessage);
  ws.addEventListener('close', () => {
    for (const id of [...peers.keys()]) removeViewer(id);
    if (broadcasting) {
      setStatus(statusEl, 'Connection lost — reconnecting…', 'error');
      setTimeout(() => broadcasting && openSignaling(), 3000);
    }
  });
}

async function start() {
  identity.name = $('camName').value.trim();
  persist();
  $('startBtn').disabled = true;
  setStatus(statusEl, 'Asking for camera permission…');
  try {
    stream = await getStream();
  } catch (e) {
    $('startBtn').disabled = false;
    return setStatus(statusEl, `Couldn't open the camera: ${e.message}. Check browser permissions (and use HTTPS when not on localhost).`, 'error');
  }
  preview.srcObject = stream;
  broadcasting = true;
  $('startBtn').classList.add('hidden');
  $('startBtn').disabled = false;
  $('stopBtn').classList.remove('hidden');
  listCameras();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  if (identity.showOnMap) {
    setStatus(statusEl, 'Getting location for the map…');
    location_ = await getLocation();
    if (!location_) setStatus(statusEl, "Couldn't get location, so this camera won't appear on the map.", 'error');
  }
  saveCamera({ room: identity.room, key: identity.key, name: identity.name || 'My camera' });
  setStatus(statusEl, 'Connecting…');
  openSignaling();
}

function stop(reason = 'Stopped. Viewers have been disconnected.') {
  broadcasting = false;
  for (const id of [...peers.keys()]) removeViewer(id);
  ws?.close();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  preview.srcObject = null;
  wakeLock?.release().catch(() => {});
  $('liveBadge').classList.add('hidden');
  $('stopBtn').classList.add('hidden');
  $('flipBtn').classList.add('hidden');
  $('startBtn').classList.remove('hidden');
  document.title = 'Orbit · Camera';
  setStatus(statusEl, reason);
}

$('startBtn').onclick = start;
$('stopBtn').onclick = () => stop();
$('flipBtn').onclick = async () => {
  facing = facing === 'environment' ? 'user' : 'environment';
  $('camSelect').value = '';
  await replaceStream().catch((e) => setStatus(statusEl, e.message, 'error'));
};
$('camSelect').onchange = () => broadcasting && replaceStream().catch((e) => setStatus(statusEl, e.message, 'error'));
$('copyBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText(shareLink(identity.room, identity.key));
    $('copyBtn').textContent = 'Copied!';
    setTimeout(() => ($('copyBtn').textContent = 'Copy link'), 1500);
  } catch {
    setStatus(statusEl, 'Copy failed — select the link and copy it manually.', 'error');
  }
};
$('newKeyBtn').onclick = () => {
  if (!confirm('Generate a new access key? Everyone using the old link will lose access.')) return;
  identity.key = randomId(16);
  persist();
  renderShare();
  if (broadcasting) {
    ws.close(); // reconnects with the new key; current viewers are dropped
  }
};
$('mapChk').onchange = () => {
  identity.showOnMap = $('mapChk').checked;
  persist();
  if (broadcasting) setStatus(statusEl, 'Map setting changes apply next time you start broadcasting.');
};
$('camName').onchange = () => { identity.name = $('camName').value.trim(); persist(); };
navigator.mediaDevices?.addEventListener?.('devicechange', listCameras);
document.addEventListener('visibilitychange', async () => {
  if (broadcasting && document.visibilityState === 'visible') {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  }
});

if (!navigator.mediaDevices?.getUserMedia) {
  setStatus(statusEl, 'Camera access needs HTTPS (or localhost) and a modern browser.', 'error');
  $('startBtn').disabled = true;
}
listCameras();
