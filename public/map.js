// The camera map: a satellite globe showing public cameras and your own/shared cameras.
import { connectSignaling, getSaved, updateCamera, setStatus } from '/common.js';
import { createViewer, esc, safeUrl, IFRAME_SANDBOX } from '/viewer.js';
import { mapCamPlayer, mediaFor, viaOrbit } from '/media.js';

const $ = (id) => document.getElementById(id);
// Phones and slower computers get lighter effects (#10).
const LITE = matchMedia('(max-width: 720px)').matches || (navigator.hardwareConcurrency || 8) <= 4;
const statusEl = $('mapStatus');

// ---------------------------------------------------------------------------
// Map setup: Esri satellite imagery + place-name labels on a 3D globe.
// ---------------------------------------------------------------------------
const map = new maplibregl.Map({
  container: 'map',
  center: [-100, 32],
  zoom: 1.6,
  attributionControl: { compact: true },
  style: {
    version: 8,
    projection: { type: 'globe' },
    sources: {
      satellite: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        maxzoom: 19,
        attribution: 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
      },
      labels: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        maxzoom: 19,
        attribution: 'Labels © Esri',
      },
    },
    layers: [
      { id: 'satellite', type: 'raster', source: 'satellite' },
      { id: 'labels', type: 'raster', source: 'labels' },
    ],
    sky: { 'sky-color': '#0a1530', 'horizon-color': '#3b6cff', 'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0] },
  },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), 'bottom-right');
map.addControl(new maplibregl.FullscreenControl(), 'bottom-right');

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
let publicCams = []; // [{id, name, lat, lng, image?, stream?, type?, url?}]
const publicById = new Map();
let myStatus = new Map(); // room -> {online, name, location, viewers}

const toFeature = (props, lng, lat) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties: props });

function userPublicCams() {
  try {
    return (JSON.parse(localStorage.getItem('echo.publicCams')) || [])
      .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng))
      .map((c) => ({ ...c, id: `mine-${c.id}`, source: 'Added by you' }));
  } catch {
    return [];
  }
}

// Camera status → colour: live video green, snapshot yellow, offline red.
const STATUS = {
  live: { color: '#2ed573', label: 'Live video' },
  snap: { color: '#ffd32a', label: 'Snapshot' },
  off: { color: '#ff4757', label: 'Offline' },
};
// A short recorded clip (e.g. London's .mp4) is not live, so it counts as a snapshot.
const isLiveStream = (c) => (c.stream && !/\.mp4(\?|$)/i.test(c.stream)) || c.type === 'hls' || c.type === 'youtube' || !!c.liveEmbed;
const statusOf = (c) => (c.inactive ? 'off' : isLiveStream(c) ? 'live' : 'snap');

function setPublicData() {
  const all = [...publicCams, ...userPublicCams()];
  publicById.clear();
  all.forEach((c) => publicById.set(c.id, c));
  const show = { live: $('fLive').checked, snap: $('fSnap').checked, off: $('fOff').checked };
  const counts = { live: 0, snap: 0, off: 0 };
  const features = [];
  const monuments = [];
  for (const c of all) {
    const st = statusOf(c);
    counts[st]++;
    if (c.monument) {
      if (show[st]) monuments.push(toFeature({ id: c.id, st, famous: c.famous ? 1 : 0 }, c.lng, c.lat));
      continue; // monuments get their own always-visible icons
    }
    if (c.cinematic && !$('showCinematic').checked) continue;
    if (show[st]) features.push(toFeature({ id: c.id, st, cin: c.cinematic ? 1 : 0, live: st === 'live' ? 1 : 0, snap: st === 'snap' ? 1 : 0, off: st === 'off' ? 1 : 0 }, c.lng, c.lat));
  }
  map.getSource('public')?.setData({ type: 'FeatureCollection', features });
  map.getSource('monuments')?.setData({ type: 'FeatureCollection', features: monuments });
  $('cinematicCount').textContent = `(${all.filter((c) => c.cinematic && !c.monument).length.toLocaleString()})`;
  $('monumentCount').textContent = `(${all.filter((c) => c.monument).length.toLocaleString()})`;
  $('nLive').textContent = counts.live.toLocaleString();
  $('nSnap').textContent = counts.snap.toLocaleString();
  $('nOff').textContent = counts.off.toLocaleString();
}

function setMineData() {
  const saved = getSaved();
  const features = [];
  for (const cam of saved) {
    const st = myStatus.get(cam.room);
    if (st?.online && st.location) {
      features.push(toFeature({ room: cam.room, name: cam.name || st.name || 'Camera', online: 1 }, st.location.lng, st.location.lat));
    }
  }
  map.getSource('mine')?.setData({ type: 'FeatureCollection', features });
  const live = saved.filter((c) => myStatus.get(c.room)?.online).length;
  $('mineCount').textContent = saved.length ? `(${live} live of ${saved.length})` : '';

  // Cameras we can't place on the map: offline, or live without a location.
  const off = saved.filter((c) => !(myStatus.get(c.room)?.online && myStatus.get(c.room)?.location));
  const box = $('mineOffMap');
  box.innerHTML = '';
  if (!saved.length) {
    box.innerHTML = 'No cameras yet. <a href="/camera">Turn a phone into a camera</a> and tick “Show on map”.';
    return;
  }
  for (const cam of off.slice(0, 6)) {
    const st = myStatus.get(cam.room);
    const why = cam.badKey ? 'link no longer valid' : st?.online ? 'live · no location' : 'offline';
    const row = document.createElement('div');
    row.className = 'offmap';
    row.innerHTML = `<span>${esc(cam.name || 'Camera')} <span class="muted">· ${why}</span></span>`;
    if (st?.online) {
      const b = document.createElement('button');
      b.textContent = 'Watch';
      b.onclick = () => openMine(cam);
      row.appendChild(b);
    }
    box.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------
map.on('load', () => {
  map.addSource('public', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
    cluster: true,
    clusterMaxZoom: 11,
    clusterRadius: 45,
    clusterProperties: { live: ['+', ['get', 'live']], snap: ['+', ['get', 'snap']], off: ['+', ['get', 'off']] },
  });
  // A cluster takes the colour of whichever status most of its cameras have.
  const clusterColor = ['case',
    ['all', ['>=', ['get', 'live'], ['get', 'snap']], ['>=', ['get', 'live'], ['get', 'off']]], STATUS.live.color,
    ['>=', ['get', 'snap'], ['get', 'off']], STATUS.snap.color,
    STATUS.off.color];
  const pointColor = ['match', ['get', 'st'], 'live', STATUS.live.color, 'snap', STATUS.snap.color, STATUS.off.color];
  map.addLayer({
    id: 'public-glow',
    type: 'circle',
    source: 'public',
    layout: { visibility: LITE ? 'none' : 'visible' },
    paint: {
      'circle-color': ['case', ['has', 'point_count'], clusterColor, pointColor],
      'circle-blur': 1,
      'circle-opacity': 0.5,
      'circle-radius': ['case', ['has', 'point_count'], ['step', ['get', 'point_count'], 20, 50, 28, 200, 36, 1000, 46], 14],
    },
  });
  map.addLayer({
    id: 'public-clusters',
    type: 'circle',
    source: 'public',
    filter: ['has', 'point_count'],
    paint: {
      'circle-color': clusterColor,
      'circle-opacity': 0.9,
      'circle-stroke-color': '#fff',
      'circle-stroke-width': 2,
      'circle-radius': ['step', ['get', 'point_count'], 9, 10, 13, 50, 17, 200, 22, 1000, 28],
    },
  });
  map.addLayer({
    id: 'public-points',
    type: 'circle',
    source: 'public',
    filter: ['all', ['!', ['has', 'point_count']], ['!=', ['get', 'cin'], 1]],
    paint: {
      'circle-color': pointColor,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 4, 14, 8],
      'circle-stroke-color': '#0b1020',
      'circle-stroke-width': 1.5,
    },
  });

  addCinematicLayer(STATUS);
  addMonumentLayer(STATUS);
  map.addSource('mine', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'mine-halo',
    type: 'circle',
    source: 'mine',
    paint: { 'circle-color': '#2ed573', 'circle-opacity': 0.35, 'circle-radius': 18, 'circle-blur': 0.6 },
  });
  map.addLayer({
    id: 'mine-points',
    type: 'circle',
    source: 'mine',
    paint: { 'circle-color': '#2ed573', 'circle-radius': 9, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 4 },
  });

  addSatelliteLayers();
  setPublicData();
  setMineData();
  loadPublicCams();
  loadSatellites();
  pulse();
  spin();
  startStatusPolling();
});

// ---------------------------------------------------------------------------
// Clicking
// ---------------------------------------------------------------------------
const clickable = ['mine-points', 'quake-dot', 'planes', 'monument-icons', 'cinematic-icons', 'sats-points', 'public-points', 'public-clusters'];
for (const id of clickable) {
  map.on('mouseenter', id, () => (map.getCanvas().style.cursor = 'pointer'));
  map.on('mouseleave', id, () => (map.getCanvas().style.cursor = ''));
}

let popup = null;
map.on('click', async (e) => {
  popup?.remove();
  const hits = map.queryRenderedFeatures(e.point, { layers: clickable.filter((l) => map.getLayer(l)) });
  const f = hits[0];
  if (!f) {
    // Empty spot: offer to add a public camera here.
    const { lat, lng } = e.lngLat.wrap();
    const href = `/public#lat=${lat.toFixed(5)}&lng=${lng.toFixed(5)}`;
    popup = new maplibregl.Popup({ closeButton: true, className: 'add-popup' })
      .setLngLat(e.lngLat)
      .setHTML(`<div class="small">${lat.toFixed(4)}, ${lng.toFixed(4)}</div><a href="${href}">+ Add a public camera here</a>`)
      .addTo(map);
    return;
  }
  if (f.layer.id === 'planes') return openPlane(f.properties.i);
  if (f.layer.id === 'quake-dot') return openQuake(f.properties.i);
  if (f.layer.id === 'public-clusters') {
    const zoom = await map.getSource('public').getClusterExpansionZoom(f.properties.cluster_id);
    map.easeTo({ center: f.geometry.coordinates, zoom: Math.min(zoom + 0.5, 16) });
  } else if (f.layer.id === 'public-points' || f.layer.id === 'monument-icons' || f.layer.id === 'cinematic-icons') {
    const cam = publicById.get(f.properties.id);
    if (cam) openPublic(cam);
  } else if (f.layer.id === 'sats-points') {
    openSat(f.properties.id);
  } else if (f.layer.id === 'mine-points') {
    const cam = getSaved().find((c) => c.room === f.properties.room);
    if (cam) openMine(cam);
  }
});

// ---------------------------------------------------------------------------
// Side panel
// ---------------------------------------------------------------------------
let activeViewer = null;
function openPanel(title, sub) {
  closePanel();
  $('panelTitle').textContent = title;
  $('panelSub').textContent = sub || '';
  $('panel').classList.remove('hidden');
  return $('panelBody');
}
function closePanel() {
  $('panel').classList.remove('wide');
  try { if (location.hash) history.replaceState(null, '', location.pathname); } catch {}
  stopSatPanel();
  activeViewer?.close();
  activeViewer = null;
  $('panelBody').innerHTML = '';
  $('panel').classList.add('hidden');
}
$('panelClose').onclick = closePanel;
document.addEventListener('keydown', (e) => e.key === 'Escape' && closePanel());

function openPublic(cam) {
  const body = openPanel(cam.name, [cam.source || 'Public camera', cam.country].filter(Boolean).join(' · '));
  const st = statusOf(cam);
  const sun = isDaytime(cam.lat, cam.lng);
  const info = document.createElement('div');
  info.className = 'cam-info';
  info.innerHTML = `<span class="pill ${st}"><span class="dot"></span>${STATUS[st].label}</span>
    ${cam.famous ? `<span class="pill famous">🌟 ${cam.famousNear ? `${Number(cam.famousNear) || ""} km from` : ''} ${esc(cam.famous)}</span>` : cam.monument ? '<span class="pill monument">🏛️ Monument</span>' : ''}
    ${cam.cinematic ? `<span class="pill cine">🎬 Cinematic view · ${esc(cam.cinematic)}</span>` : ''}
    <span class="pill">${sun ? '☀️ Daytime there' : '🌙 Night there'}</span>
    <span class="pill">${esc(localTime(cam.lng))} local</span>`;
  body.appendChild(info);
  if (st === 'off') {
    const n = document.createElement('p');
    n.className = 'muted small';
    n.textContent = cam.broken
      ? "This camera's picture isn't loading right now (Orbit checks every camera automatically)."
      : 'This camera is reported offline by its owner. You may see an old picture or none.';
    body.appendChild(n);
  }
  body.appendChild(cam.image ? mapCamPlayer(cam) : mediaFor(cam));
  body.appendChild(camActions(cam));
  try { history.replaceState(null, '', `#cam-${cam.id.replace(/[^\w-]/g, '')}`); } catch {}
  if (cam.player) {
    const row = document.createElement('div');
    row.className = 'row';
    const b = document.createElement('button');
    b.textContent = '▶ Today\'s timelapse';
    b.onclick = () => {
      const wrap = body.querySelector('.video-wrap');
      if (wrap) wrap.innerHTML = `<iframe src="${esc(safeUrl(cam.player))}" sandbox="${IFRAME_SANDBOX}" allow="autoplay; fullscreen" allowfullscreen loading="lazy" referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
      b.disabled = true;
    };
    row.appendChild(b);
    body.appendChild(row);
  }
  if (cam.credit) {
    const c = document.createElement('p');
    c.className = 'muted small';
    c.innerHTML = `<a href="${esc(safeUrl(cam.credit.url))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">${esc(cam.credit.text)}</a>`;
    body.appendChild(c);
  }
}

function openMine(cam) {
  const st = myStatus.get(cam.room);
  const body = openPanel(cam.name || st?.name || 'Camera', 'Private camera · only people with the link can watch');
  activeViewer = createViewer(body, cam);
}

// ---------------------------------------------------------------------------
// Loading public cameras + polling the status of saved cameras
// ---------------------------------------------------------------------------
async function loadPublicCams() {
  setStatus(statusEl, 'Loading public cameras…');
  try {
    const res = await fetch('/api/public-cams');
    if (!res.ok) throw new Error(`server answered ${res.status}`);
    const data = await res.json();
    if (!(data.cameras || []).length && !data.partial) throw new Error(data.error || 'the server found no cameras; see the black window');
    publicCams = (data.cameras || []).filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng));
    setPublicData();
    renderCountries();
    openFromHash();
    if (data.partial) {
      // Windy webcams are still loading on the server (first start takes a few minutes).
      setStatus(statusEl, '⏳ Loading more webcams from Windy… the first start takes a few minutes. Everything else works already.');
      setTimeout(loadPublicCams, 30000);
      return;
    }
    setStatus(statusEl, publicCams.length ? '' : 'Public cameras are unavailable right now.', publicCams.length ? '' : 'error');
  } catch (e) {
    camLoadFails++;
    setStatus(statusEl, `⚠️ Couldn't load cameras from the Orbit server (${e.message || 'error'}). Retrying in 15 seconds… If this keeps happening, check the black Orbit window for red messages.`, 'error');
    setTimeout(loadPublicCams, 15000);
  }
}
let camLoadFails = 0;

let fittedToMine = false;
function startStatusPolling() {
  let ws;
  let timer;
  const ask = () => {
    const cams = getSaved().filter((c) => !c.badKey).map(({ room, key }) => ({ room, key }));
    if (cams.length) ws?.sendJson({ type: 'status', cameras: cams });
    else setMineData();
  };
  const open = () => {
    ws = connectSignaling((msg) => {
      if (msg.type === 'config') ask();
      if (msg.type === 'status') {
        myStatus = new Map(msg.cameras.map((c) => [c.room, c]));
        for (const c of msg.cameras) if (c.badKey) updateCamera(c.room, { badKey: true });
        setMineData();
        // First time: if any of my cameras are on the map, fly to them.
        const located = msg.cameras.filter((c) => c.location);
        if (!fittedToMine && located.length) {
          fittedToMine = true;
          const b = new maplibregl.LngLatBounds();
          located.forEach((c) => b.extend([c.location.lng, c.location.lat]));
          map.fitBounds(b, { padding: 120, maxZoom: 14, duration: 2500 });
        }
      }
    });
    ws.addEventListener('close', () => setTimeout(open, 5000));
  };
  open();
  timer = setInterval(ask, 20000);
  window.addEventListener('storage', ask); // cameras added in another tab
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// Search + layer toggles
// ---------------------------------------------------------------------------
const results = $('results');
$('search').addEventListener('input', () => {
  const q = $('search').value.trim().toLowerCase();
  results.innerHTML = '';
  if (q.length < 2) return results.classList.add('hidden');
  const matches = [];
  for (const cam of getSaved()) {
    const st = myStatus.get(cam.room);
    if ((cam.name || '').toLowerCase().includes(q)) matches.push({ kind: 'mine', cam, label: cam.name, sub: st?.online ? 'Your camera · live' : 'Your camera · offline' });
  }
  // Famous landmarks named in the search come first.
  for (const cam of publicById.values()) {
    if (cam.famous && cam.famous.toLowerCase().includes(q)) matches.push({ kind: 'public', cam, label: `🌟 ${cam.famous}`, sub: `${cam.famousNear ? `Webcam ${cam.famousNear} km away` : 'Landmark webcam'} · ${cam.country || ''}` });
  }
  for (const cam of publicById.values()) {
    if (matches.length >= 10) break;
    if (cam.famous && cam.famous.toLowerCase().includes(q)) continue;
    if (cam.name.toLowerCase().includes(q) || (cam.famous || '').toLowerCase().includes(q)) matches.push({ kind: 'public', cam, label: cam.famous ? `🌟 ${cam.famous}` : `${cam.monument ? '🏛️ ' : ''}${cam.name}`, sub: `${STATUS[statusOf(cam)].label} · ${cam.country || cam.source || 'Public camera'}` });
  }
  for (const s of sats) {
    if (matches.length >= 14) break;
    if (s.name.toLowerCase().includes(q)) matches.push({ kind: 'sat', cam: s, label: `🛰️ ${s.name}`, sub: `${s.group} satellite` });
  }
  if (!matches.length) results.innerHTML = '<li class="muted">No cameras found</li>';
  for (const m of matches) {
    const li = document.createElement('li');
    li.innerHTML = `<div>${esc(m.label)}</div><div class="muted small">${esc(m.sub)}</div>`;
    li.onclick = () => {
      results.classList.add('hidden');
      if (m.kind === 'sat') {
        stopSpin();
        if (m.cam.pos) map.flyTo({ center: [m.cam.pos.lng, m.cam.pos.lat], zoom: 3, duration: 2000 });
        openSat(m.cam.id);
      } else if (m.kind === 'public') {
        map.flyTo({ center: [m.cam.lng, m.cam.lat], zoom: 14, duration: 2500 });
        openPublic(m.cam);
      } else {
        const loc = myStatus.get(m.cam.room)?.location;
        if (loc) map.flyTo({ center: [loc.lng, loc.lat], zoom: 15, duration: 2500 });
        openMine(m.cam);
      }
    };
    results.appendChild(li);
  }
  results.classList.remove('hidden');
});
document.addEventListener('click', (e) => !e.target.closest('.search') && results.classList.add('hidden'));

const toggle = (layers, on) => layers.forEach((l) => map.getLayer(l) && map.setLayoutProperty(l, 'visibility', on ? 'visible' : 'none'));
['fLive', 'fSnap', 'fOff'].forEach((id) => ($(id).onchange = setPublicData));
$('showMine').onchange = (e) => toggle(['mine-halo', 'mine-points'], e.target.checked);

// ---------------------------------------------------------------------------
// The cool stuff: spinning globe, pulsing live cams, random camera, tour, countries
// ---------------------------------------------------------------------------

// Slowly spin the globe until the user touches it.
let spinning = true;
let spinMove = false; // true only while the spin itself is moving the map
function spin() {
  if (!spinning || map.getZoom() > 3) return;
  const c = map.getCenter();
  spinMove = true;
  map.easeTo({ center: [c.lng + 6, c.lat], duration: 1000, easing: (t) => t });
  spinMove = false;
}
// Any other movement (search, fly-to, buttons, code) stops the spin for good.
map.on('movestart', () => { if (!spinMove) spinning = false; });
map.on('moveend', () => spinning && !touring && spin());
const stopSpin = () => (spinning = false);
['mousedown', 'touchstart', 'wheel'].forEach((ev) => map.getCanvasContainer().addEventListener(ev, stopSpin, { passive: true }));

// Pulse the halo around live cameras.
function pulse() {
  if (document.hidden) return setTimeout(pulse, 1000);
  const t = (performance.now() % 1600) / 1600;
  if (map.getLayer('mine-halo') && map.getSource('mine')?._data?.features?.length) {
    map.setPaintProperty('mine-halo', 'circle-radius', 10 + t * 22);
    map.setPaintProperty('mine-halo', 'circle-opacity', 0.55 * (1 - t));
  }
  // Phones and slow computers: 10 updates a second is plenty.
  if (LITE) setTimeout(pulse, 100); else requestAnimationFrame(pulse);
}

function allPublic() {
  return [...publicById.values()];
}

function flyToCam(cam, { cinematic = false } = {}) {
  stopSpin();
  closePanel();
  map.flyTo({
    center: [cam.lng, cam.lat],
    zoom: cinematic ? 15.5 : 14.5,
    pitch: cinematic ? 55 : 0,
    bearing: cinematic ? Math.random() * 120 - 60 : 0,
    speed: 0.9,
    curve: 1.6,
    essential: true,
  });
  map.once('moveend', () => openPublic(cam));
}

function randomCam() {
  const list = allPublic().filter((c) => !c.inactive);
  return list[Math.floor(Math.random() * list.length)];
}

$('randomBtn').onclick = () => {
  const cam = randomCam();
  if (cam) flyToCam(cam, { cinematic: true });
};

// Tour: hop between random cameras around the world.
let touring = false;
let tourTimer = null;
let tourMode = 'cinematic';
function tourStep() {
  if (!touring) return;
  let cam;
  if (tourMode === 'sunrise') {
    cam = sunriseCam();
  } else {
    // Cinematic views where the sun is up right now look best; fall back to any scenic view.
    const anyScenic = allPublic().filter((c) => c.cinematic && !c.inactive);
    const sunny = anyScenic.filter((c) => isDaytime(c.lat, c.lng));
    const scenic = sunny.length ? sunny : anyScenic;
    cam = scenic.length ? scenic[Math.floor(Math.random() * scenic.length)] : randomCam();
  }
  if (!cam) return;
  flyToCam(cam, { cinematic: true });
  map.once('moveend', () => {
    if (touring) tourTimer = setTimeout(tourStep, 12000);
  });
}
function setTour(on, mode = 'cinematic') {
  touring = on;
  tourMode = mode;
  clearTimeout(tourTimer);
  $('tourBtn').textContent = on && mode === 'cinematic' ? '⏹ Stop tour' : '✈️ Tour';
  $('tourBtn').classList.toggle('active', on && mode === 'cinematic');
  $('sunriseBtn').textContent = on && mode === 'sunrise' ? '⏹ Stop sunrise' : '🌅 Sunrise';
  $('sunriseBtn').classList.toggle('active', on && mode === 'sunrise');
  if (on) tourStep();
}
$('tourBtn').onclick = () => setTour(!(touring && tourMode === 'cinematic'), 'cinematic');
map.getCanvasContainer().addEventListener('mousedown', () => touring && setTour(false));

// Country chips + heads-up stats.
const FLAGS = { 'United States': '🇺🇸', 'United Kingdom': '🇬🇧', Finland: '🇫🇮', Singapore: '🇸🇬', 'Hong Kong': '🇭🇰', 'New Zealand': '🇳🇿', Canada: '🇨🇦', Australia: '🇦🇺' };
function renderCountries() {
  const groups = new Map();
  for (const c of allPublic()) {
    const k = c.country || (c.source === 'Caltrans' ? 'United States' : 'Other');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const box = $('countries');
  box.innerHTML = '';
  const flagFromCc = (cc) => (/^[A-Z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc].map((ch) => 0x1f1a5 + ch.charCodeAt(0))) : '');
  for (const [name, cams] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.innerHTML = `${FLAGS[name] || flagFromCc(cams[0].cc) || '🌐'} ${esc(name)} <span>${cams.length.toLocaleString()}</span>`;
    b.onclick = () => {
      stopSpin();
      setTour(false);
      const bounds = new maplibregl.LngLatBounds();
      cams.forEach((c) => bounds.extend([c.lng, c.lat]));
      map.fitBounds(bounds, { padding: 80, maxZoom: 11, duration: 3000, pitch: 0, bearing: 0 });
    };
    box.appendChild(b);
  }
  // Show the biggest 8; the rest fold behind a "+ N more" chip.
  const chips = [...box.children];
  if (chips.length > 9) {
    chips.slice(8).forEach((c) => (c.hidden = true));
    const more = document.createElement('button');
    more.className = 'chip more';
    more.textContent = `+ ${chips.length - 8} more`;
    more.onclick = () => {
      const open = chips[8].hidden;
      chips.slice(8).forEach((c) => (c.hidden = !open));
      more.textContent = open ? 'Show less' : `+ ${chips.length - 8} more`;
      box.appendChild(more);
    };
    box.appendChild(more);
  }
  const satN = sats.length ? ` · <b>${sats.length.toLocaleString()}</b> satellites` : '';
  $('hudText').innerHTML = allPublic().length
    ? `<b>${allPublic().length.toLocaleString()}</b> cameras · <b>${groups.size}</b> countries${satN}`
    : `Loading cameras…${satN}`;
}

// ---------------------------------------------------------------------------
// Satellites: real orbits (TLEs) propagated live in the browser with satellite.js
// ---------------------------------------------------------------------------
const SAT_COLORS = {
  'Space stations': '#00f0ff', Brightest: '#9ecbff', Weather: '#7dffb2', GPS: '#ffd84d', Science: '#d59bff', Starlink: '#8fa8ff',
  ISRO: '#ff9933', // saffron
};
let sats = []; // [{id, name, group, rec}]
const satById = new Map();
let selectedSat = null;
let followSat = false;

function addSatelliteLayers() {
  map.addSource('sat-path', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'sat-path', type: 'line', source: 'sat-path',
    paint: { 'line-color': '#00f0ff', 'line-width': 2, 'line-opacity': 0.8, 'line-dasharray': [2, 2] },
  });
  map.addSource('sats', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const color = ['match', ['get', 'group'], ...Object.entries(SAT_COLORS).flat(), '#ffffff'];
  map.addLayer({
    id: 'sats-glow', type: 'circle', source: 'sats',
    paint: { 'circle-color': color, 'circle-blur': 1, 'circle-opacity': 0.6,
      'circle-radius': ['case', ['==', ['get', 'group'], 'Space stations'], 18, ['==', ['get', 'group'], 'ISRO'], 13, ['==', ['get', 'group'], 'Starlink'], 4, 9] },
  });
  map.addLayer({
    id: 'sats-points', type: 'circle', source: 'sats',
    paint: { 'circle-color': color, 'circle-stroke-color': '#001018', 'circle-stroke-width': 1,
      'circle-radius': ['case', ['==', ['get', 'group'], 'Space stations'], 6, ['==', ['get', 'group'], 'ISRO'], 4.5, ['==', ['get', 'group'], 'Starlink'], 1.6, 3.2] },
  });
}

function satPosition(rec, date = new Date()) {
  const pv = satellite.propagate(rec, date);
  if (!pv?.position || typeof pv.position === 'boolean') return null;
  const g = satellite.eciToGeodetic(pv.position, satellite.gstime(date));
  const v = pv.velocity;
  return {
    lat: satellite.degreesLat(g.latitude), lng: satellite.degreesLong(g.longitude), alt: g.height,
    speed: v ? Math.hypot(v.x, v.y, v.z) : NaN,
  };
}

function updateSats() {
  if (!sats.length || !map.getSource('sats') || document.hidden || !$('showSats').checked) return;
  const showStarlink = $('showStarlink').checked;
  const now = new Date();
  const features = [];
  for (const s of sats) {
    if (s.group === 'Starlink' && !showStarlink) continue;
    const p = satPosition(s.rec, now);
    if (!p || !Number.isFinite(p.lat)) continue;
    s.pos = p;
    features.push(toFeature({ id: s.id, group: s.group }, p.lng, p.lat));
  }
  map.getSource('sats').setData({ type: 'FeatureCollection', features });
  if (selectedSat) renderSatInfo();
}

async function loadSatellites() {
  if (!window.satellite) return;
  try {
    const data = await (await fetch('/api/satellites')).json();
    sats = (data.satellites || []).flatMap((t) => {
      try {
        const rec = satellite.twoline2satrec(t.line1, t.line2);
        return rec.error ? [] : [{ id: t.id, name: t.name, group: t.group, rec }];
      } catch { return []; }
    });
    satById.clear();
    sats.forEach((s) => satById.set(s.id, s));
    const starlink = sats.filter((s) => s.group === 'Starlink').length;
    $('satCount').textContent = `(${(sats.length - starlink).toLocaleString()})`;
    if (starlink) {
      $('starlinkRow').classList.remove('hidden');
      $('starlinkCount').textContent = `(${starlink.toLocaleString()})`;
    }
    updateSats();
    setInterval(updateSats, LITE ? 3000 : 1000);
    renderCountries();
  } catch {
    $('satCount').textContent = '(unavailable)';
  }
}

// The orbit line for the next full orbit, split where it crosses the date line.
function orbitPath(rec) {
  const minutes = Math.min(200, Math.round((2 * Math.PI) / rec.no) + 2); // rec.no = radians per minute
  const segments = [[]];
  let prev = null;
  const t0 = Date.now();
  for (let m = 0; m <= minutes; m++) {
    const p = satPosition(rec, new Date(t0 + m * 60000));
    if (!p) continue;
    if (prev !== null && Math.abs(p.lng - prev) > 180) segments.push([]);
    segments[segments.length - 1].push([p.lng, p.lat]);
    prev = p.lng;
  }
  return { type: 'Feature', geometry: { type: 'MultiLineString', coordinates: segments.filter((s) => s.length > 1) }, properties: {} };
}

function openSat(id) {
  const s = satById.get(Number(id));
  if (!s) return;
  const body = openPanel(s.name, `🛰️ ${s.group} satellite · NORAD ${s.id}`);
  selectedSat = s;
  body.innerHTML = `
    <div class="sat-stats">
      <div><span class="muted small">Altitude</span><b id="satAlt">–</b></div>
      <div><span class="muted small">Speed</span><b id="satSpeed">–</b></div>
      <div><span class="muted small">Over</span><b id="satWhere">–</b></div>
    </div>
    <p class="muted small" id="satNote"></p>
    <div class="row"><button id="followBtn" class="primary">🎯 Follow</button>${satCamFor(s.id) ? '<button id="seeBtn">📷 See what it sees</button>' : ''}</div>`;
  if (s.id === 25544) {
    body.querySelector('#satNote').textContent = 'The International Space Station. Astronauts live and work on board, circling Earth about every 90 minutes.';
  }
  body.querySelector('#seeBtn')?.addEventListener('click', () => openSatCam(satCamFor(s.id)));
  const btn = body.querySelector('#followBtn');
  btn.onclick = () => {
    followSat = !followSat;
    btn.textContent = followSat ? '⏹ Stop following' : '🎯 Follow';
    if (followSat) map.easeTo({ center: [s.pos.lng, s.pos.lat], zoom: Math.min(map.getZoom(), 3.5), duration: 1200 });
  };
  map.getSource('sat-path').setData({ type: 'FeatureCollection', features: [orbitPath(s.rec)] });
  map.setPaintProperty('sat-path', 'line-color', SAT_COLORS[s.group] || '#fff');
  renderSatInfo();
}

function renderSatInfo() {
  const s = selectedSat;
  if (!s?.pos || !$('satAlt')) return;
  $('satAlt').textContent = `${Math.round(s.pos.alt).toLocaleString()} km`;
  $('satSpeed').textContent = `${(s.pos.speed * 3600).toLocaleString(undefined, { maximumFractionDigits: 0 })} km/h`;
  $('satWhere').textContent = `${Math.abs(s.pos.lat).toFixed(1)}°${s.pos.lat >= 0 ? 'N' : 'S'} ${Math.abs(s.pos.lng).toFixed(1)}°${s.pos.lng >= 0 ? 'E' : 'W'}`;
  if (followSat) map.easeTo({ center: [s.pos.lng, s.pos.lat], duration: 900, easing: (t) => t });
}

function stopSatPanel() {
  selectedSat = null;
  followSat = false;
  map.getSource('sat-path')?.setData({ type: 'FeatureCollection', features: [] });
}

$('issBtn').onclick = () => {
  const iss = sats.find((s) => s.id === 25544) || sats.find((s) => /\bISS\b/.test(s.name));
  if (!iss?.pos) return setStatus(statusEl, sats.length ? "Couldn't find the ISS in today's satellite data." : 'Satellites are still loading…', sats.length ? 'error' : '');
  stopSpin();
  setTour(false);
  map.flyTo({ center: [iss.pos.lng, iss.pos.lat], zoom: 3, pitch: 0, bearing: 0, duration: 2500 });
  map.once('moveend', () => {
    openSat(iss.id);
    $('followBtn')?.click();
  });
};
$('showSats').onchange = (e) => toggle(['sats-glow', 'sats-points', 'sat-path'], e.target.checked);
$('showStarlink').onchange = updateSats;
['mousedown', 'touchstart', 'wheel'].forEach((ev) => map.getCanvasContainer().addEventListener(ev, () => {
  if (followSat) {
    followSat = false;
    const b = $('followBtn');
    if (b) b.textContent = '🎯 Follow';
  }
}, { passive: true }));

// ---------------------------------------------------------------------------
// Sun: day/night shadow on the globe, and "is it day there?" for each camera
// ---------------------------------------------------------------------------
function sunPosition(date = new Date()) {
  // Low-precision solar position (good to a fraction of a degree): returns sub-solar lat/lng.
  const d = (date.getTime() / 86400000) - 10957.5; // days since J2000
  const g = (357.529 + 0.98560028 * d) * Math.PI / 180;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * Math.PI / 180;
  const e = (23.439 - 0.00000036 * d) * Math.PI / 180;
  const decl = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  let lng = (ra * 180 / Math.PI - gmst * 15) % 360;
  if (lng < -180) lng += 360;
  if (lng > 180) lng -= 360;
  return { lat: decl * 180 / Math.PI, lng };
}
function isDaytime(lat, lng) {
  const s = sunPosition();
  const r = Math.PI / 180;
  const cosZ = Math.sin(lat * r) * Math.sin(s.lat * r) + Math.cos(lat * r) * Math.cos(s.lat * r) * Math.cos((lng - s.lng) * r);
  return cosZ > -0.0145; // includes civil twilight edge
}
// Approximate local solar time from longitude (time zones differ a little).
function localTime(lng) {
  const now = new Date();
  const mins = (now.getUTCHours() * 60 + now.getUTCMinutes() + Math.round(lng * 4) + 1440) % 1440;
  return `≈${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
function nightPolygon() {
  const s = sunPosition();
  const r = Math.PI / 180;
  const ring = [];
  for (let lng = -180; lng <= 180; lng += 2) {
    const lat = Math.atan(-Math.cos((lng - s.lng) * r) / Math.tan(s.lat * r)) / r;
    ring.push([lng, lat]);
  }
  const pole = s.lat > 0 ? -90 : 90; // night side holds the pole facing away from the sun
  ring.push([180, pole], [-180, pole], ring[0]);
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: {} };
}
map.on('load', () => {
  map.addSource('night', { type: 'geojson', data: nightPolygon() });
  map.addLayer({ id: 'night', type: 'fill', source: 'night', paint: { 'fill-color': '#000814', 'fill-opacity': 0.45 } }, 'public-glow');
  setInterval(() => map.getSource('night')?.setData(nightPolygon()), 60000);
});
$('showNight').onchange = (e) => toggle(['night'], e.target.checked);

// ---------------------------------------------------------------------------
// Favourites, share links, near me
// ---------------------------------------------------------------------------
const FAV_KEY = 'orbit.favourites';
const getFavs = () => { try { return JSON.parse(localStorage.getItem(FAV_KEY)) || []; } catch { return []; } };
const setFavs = (list) => { try { localStorage.setItem(FAV_KEY, JSON.stringify(list)); } catch {} renderFavCount(); };
const renderFavCount = () => ($('favCount').textContent = getFavs().length ? `(${getFavs().length})` : '');
renderFavCount();

function camActions(cam) {
  const row = document.createElement('div');
  row.className = 'row';
  const fav = document.createElement('button');
  const isFav = () => getFavs().includes(cam.id);
  const paint = () => (fav.textContent = isFav() ? '★ Saved' : '☆ Save');
  paint();
  fav.onclick = () => {
    setFavs(isFav() ? getFavs().filter((x) => x !== cam.id) : [cam.id, ...getFavs()].slice(0, 200));
    paint();
  };
  const share = document.createElement('button');
  share.textContent = '🔗 Share';
  share.onclick = async () => {
    const url = `${location.origin}/#cam-${cam.id.replace(/[^\w-]/g, '')}`;
    try {
      await navigator.clipboard.writeText(url);
      share.textContent = '✓ Link copied';
    } catch {
      share.textContent = url;
    }
    setTimeout(() => (share.textContent = '🔗 Share'), 2500);
  };
  const pin = document.createElement('button');
  const pinned = () => getWall().includes(cam.id);
  const paintPin = () => (pin.textContent = pinned() ? '📌 On wall' : '📌 Pin to wall');
  paintPin();
  pin.onclick = () => {
    if (pinned()) setWall(getWall().filter((x) => x !== cam.id));
    else if (getWall().length >= 9) return setStatus(statusEl, 'The wall holds 9 cameras. Unpin one first.', 'error');
    else setWall([...getWall(), cam.id]);
    paintPin();
  };
  row.append(fav, share, pin);
  return row;
}

function showList(title, items) {
  results.innerHTML = `<li class="muted small" style="cursor:default">${esc(title)}</li>`;
  if (!items.length) results.innerHTML += '<li class="muted">Nothing here yet.</li>';
  for (const { cam, sub, label } of items) {
    const li = document.createElement('li');
    li.innerHTML = `<div><span class="dot-s" style="background:${STATUS[statusOf(cam)].color}"></span>${esc(label || cam.name)}</div><div class="muted small">${esc(sub)}</div>`;
    li.onclick = () => { results.classList.add('hidden'); flyToCam(cam); };
    results.appendChild(li);
  }
  results.classList.remove('hidden');
}

$('favBtn').onclick = (e) => {
  e.stopPropagation();
  const items = getFavs().map((id) => publicById.get(id)).filter(Boolean).map((cam) => ({ cam, sub: cam.country || cam.source }));
  showList('⭐ Your favourites (saved in this browser)', items);
};

function km(a, b) {
  const r = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}
$('nearBtn').onclick = (e) => {
  e.stopPropagation();
  if (!navigator.geolocation) return setStatus(statusEl, 'Your browser cannot share your location.', 'error');
  $('nearBtn').textContent = '📍 Finding you…';
  navigator.geolocation.getCurrentPosition((p) => {
    $('nearBtn').textContent = '📍 Near me';
    const me = { lat: p.coords.latitude, lng: p.coords.longitude };
    const items = allPublic().filter((c) => !c.inactive)
      .map((cam) => ({ cam, d: km(me, cam) })).sort((a, b) => a.d - b.d).slice(0, 12)
      .map(({ cam, d }) => ({ cam, sub: `${d < 10 ? d.toFixed(1) : Math.round(d).toLocaleString()} km away` }));
    stopSpin();
    map.flyTo({ center: [me.lng, me.lat], zoom: 9, duration: 2500 });
    showList('📍 Closest working cameras to you', items);
  }, () => {
    $('nearBtn').textContent = '📍 Near me';
    setStatus(statusEl, 'Location permission was denied.', 'error');
  }, { timeout: 10000 });
};

// Open a camera from a shared link (#cam-<id>) once cameras have loaded.
function openFromHash() {
  const m = location.hash.match(/^#cam-([\w-]+)$/);
  if (!m) return;
  const cam = allPublic().find((c) => c.id.replace(/[^\w-]/g, '') === m[1]);
  if (cam) flyToCam(cam);
}

// ---------------------------------------------------------------------------
// Cinematic views: a film frame with mountains, ringed in the status colour
// ---------------------------------------------------------------------------
function cinematicIcon(ring) {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const rr = (x, y, w, h, r) => { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); };
  rr(2, 10, 60, 44, 11); g.fillStyle = ring; g.fill();                    // status ring (thick)
  rr(9, 17, 46, 30, 5); g.fillStyle = '#0a1a2e'; g.fill();                // screen
  const sky = g.createLinearGradient(0, 19, 0, 45); sky.addColorStop(0, '#ff9e6d'); sky.addColorStop(1, '#6a5cff');
  rr(12, 20, 40, 24, 3); g.fillStyle = sky; g.fill();                     // sunset sky
  g.beginPath(); g.arc(40, 28, 4, 0, Math.PI * 2); g.fillStyle = '#fff3b0'; g.fill(); // sun
  g.beginPath(); g.moveTo(12, 44); g.lineTo(24, 28); g.lineTo(31, 36); g.lineTo(37, 30); g.lineTo(52, 44); g.closePath();
  g.fillStyle = '#1b2a4a'; g.fill();                                      // mountains
  g.fillStyle = '#0a1a2e'; for (const x of [14, 24, 34, 44]) { g.fillRect(x, 13.5, 5, 2.5); g.fillRect(x, 48, 5, 2.5); } // film holes
  return g.getImageData(0, 0, S, S);
}
function addCinematicLayer(STATUS) {
  for (const [k, v] of Object.entries(STATUS)) map.addImage(`cine-${k}`, cinematicIcon(v.color), { pixelRatio: 2 });
  map.addLayer({
    id: 'cinematic-icons', type: 'symbol', source: 'public',
    filter: ['all', ['!', ['has', 'point_count']], ['==', ['get', 'cin'], 1]],
    layout: {
      'icon-image': ['concat', 'cine-', ['get', 'st']],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 3, 0.6, 8, 0.95, 13, 1.2],
      'icon-allow-overlap': true,
    },
  });
}
$('showCinematic').onchange = setPublicData;

// ---------------------------------------------------------------------------
// Monuments: a temple icon whose ring shows the camera's status colour
// ---------------------------------------------------------------------------
function monumentIcon(ring) {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  g.beginPath(); g.arc(S / 2, S / 2, 31, 0, Math.PI * 2); g.fillStyle = ring; g.fill();   // status ring (thick)
  g.beginPath(); g.arc(S / 2, S / 2, 22, 0, Math.PI * 2); g.fillStyle = '#2a1d05'; g.fill();
  g.fillStyle = '#ffd77a';
  g.beginPath(); g.moveTo(17, 27); g.lineTo(32, 17); g.lineTo(47, 27); g.closePath(); g.fill(); // roof
  g.fillRect(18, 28, 28, 3);                                                                // beam
  for (const x of [20, 27.5, 35, 42]) g.fillRect(x - 1.5, 32, 3.5, 12);                      // columns
  g.fillRect(16, 44, 32, 4);                                                                // steps
  return g.getImageData(0, 0, S, S);
}
function addMonumentLayer(STATUS) {
  for (const [k, v] of Object.entries(STATUS)) map.addImage(`monument-${k}`, monumentIcon(v.color), { pixelRatio: 2 });
  map.addSource('monuments', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'monument-icons', type: 'symbol', source: 'monuments',
    layout: {
      'icon-image': ['concat', 'monument-', ['get', 'st']],
      // Zoom must be the outer expression; famous landmarks are drawn ~45% bigger.
      'icon-size': ['interpolate', ['linear'], ['zoom'],
        1, ['case', ['==', ['get', 'famous'], 1], 0.8, 0.55],
        6, ['case', ['==', ['get', 'famous'], 1], 1.15, 0.8],
        12, ['case', ['==', ['get', 'famous'], 1], 1.6, 1.1]],
      'symbol-sort-key': ['get', 'famous'],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
  });
}
$('showMonuments').onchange = (e) => toggle(['monument-icons'], e.target.checked);
$('monumentBtn').onclick = (e) => {
  e.stopPropagation();
  const all = allPublic().filter((c) => c.monument && !c.inactive);
  if (!all.length) return setStatus(statusEl, 'No monument cameras loaded (they come from Windy, which needs a key).', 'error');
  setTour(false);
  const famous = all.filter((c) => c.famous).sort((a, b) => a.famous.localeCompare(b.famous));
  showList(`🌟 ${famous.length} famous landmarks`, famous.map((cam) => ({
    cam, sub: `${cam.famousNear ? `Webcam ${cam.famousNear} km away · ` : ''}${cam.country || ''}`, label: `🌟 ${cam.famous}`,
  })));
  const li = document.createElement('li');
  li.innerHTML = `<div>🎲 Random monument</div><div class="muted small">Any of ${all.length.toLocaleString()} castles, cathedrals, temples…</div>`;
  li.onclick = () => { results.classList.add('hidden'); flyToCam(all[Math.floor(Math.random() * all.length)], { cinematic: true }); };
  results.insertBefore(li, results.children[1] || null);
};

// ---------------------------------------------------------------------------
// #2 Hover previews (computers with a mouse)
// ---------------------------------------------------------------------------
if (matchMedia('(hover: hover)').matches) {
  let hoverTimer = null;
  let hoverPop = null;
  const hide = () => { clearTimeout(hoverTimer); hoverPop?.remove(); hoverPop = null; };
  for (const layer of ['public-points', 'cinematic-icons', 'monument-icons']) {
    map.on('mouseenter', layer, (e) => {
      const f = e.features?.[0];
      const cam = f && publicById.get(f.properties.id);
      if (!cam) return;
      hide();
      hoverTimer = setTimeout(() => {
        const st = statusOf(cam);
        const pic = cam.image && st !== 'off'
          ? `<img src="${esc(viaOrbit(cam.image))}" alt="" loading="eager">`
          : `<div class="hp-ph">${st === 'live' ? '▶ Live video' : st === 'off' ? 'Offline' : 'No preview'}</div>`;
        hoverPop = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: 'hover-pop', offset: 16, maxWidth: '260px' })
          .setLngLat(f.geometry.coordinates)
          .setHTML(`${pic}<div class="hp-name"><span class="dot-s" style="background:${STATUS[st].color}"></span>${esc(cam.famous ? `🌟 ${cam.famous}` : cam.name)}</div>`)
          .addTo(map);
      }, 250);
    });
    map.on('mouseleave', layer, hide);
  }
  map.on('movestart', hide);
}

// ---------------------------------------------------------------------------
// #3 Camera wall: up to 9 pinned cameras side by side
// ---------------------------------------------------------------------------
const WALL_KEY = 'orbit.wall';
function getWall() { try { return JSON.parse(localStorage.getItem(WALL_KEY)) || []; } catch { return []; } }
function setWall(list) { try { localStorage.setItem(WALL_KEY, JSON.stringify(list)); } catch {} renderWallCount(); }
function renderWallCount() { $('wallCount').textContent = getWall().length ? `(${getWall().length})` : ''; }
renderWallCount();
function openWall() {
  const grid = $('wallGrid');
  grid.innerHTML = '';
  const cams = getWall().map((id) => publicById.get(id)).filter(Boolean);
  grid.dataset.n = String(cams.length);
  if (!cams.length) grid.innerHTML = '<p class="muted" style="padding:16px">No cameras pinned yet. Open any camera and press 📌 Pin to wall.</p>';
  for (const cam of cams) {
    const tile = document.createElement('div');
    tile.className = 'wall-tile';
    const head = document.createElement('div');
    head.className = 'wall-head';
    head.innerHTML = `<span class="dot-s" style="background:${STATUS[statusOf(cam)].color}"></span><span class="wall-name">${esc(cam.famous ? `🌟 ${cam.famous}` : cam.name)}</span>`;
    const un = document.createElement('button');
    un.textContent = '✕';
    un.title = 'Unpin';
    un.onclick = () => { setWall(getWall().filter((x) => x !== cam.id)); openWall(); };
    head.appendChild(un);
    tile.append(head, cam.image ? mapCamPlayer(cam) : mediaFor(cam));
    grid.appendChild(tile);
  }
  $('wall').classList.remove('hidden');
}
$('wallBtn').onclick = openWall;
$('wallClose').onclick = () => { $('wall').classList.add('hidden'); $('wallGrid').innerHTML = ''; };
document.addEventListener('keydown', (e) => e.key === 'Escape' && $('wallClose').click());

// ---------------------------------------------------------------------------
// #4 Live planes (OpenSky); positions move along each plane's heading between updates
// ---------------------------------------------------------------------------
let planes = [];
let planesAt = 0;
let planeTimer = null;
function planeIcon() {
  const S = 48, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  g.translate(S / 2, S / 2);
  g.fillStyle = '#fff4c2';
  g.strokeStyle = '#1a1405';
  g.lineWidth = 2;
  g.beginPath(); // nose up; rotated to heading by the map
  g.moveTo(0, -20); g.lineTo(3, -8); g.lineTo(18, 2); g.lineTo(18, 6); g.lineTo(3, 2); g.lineTo(2, 13); g.lineTo(7, 17); g.lineTo(7, 20);
  g.lineTo(0, 18); g.lineTo(-7, 20); g.lineTo(-7, 17); g.lineTo(-2, 13); g.lineTo(-3, 2); g.lineTo(-18, 6); g.lineTo(-18, 2); g.lineTo(-3, -8); g.closePath();
  g.stroke(); g.fill();
  return g.getImageData(0, 0, S, S);
}
map.on('load', () => {
  map.addImage('plane', planeIcon(), { pixelRatio: 2 });
  map.addSource('planes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'planes', type: 'symbol', source: 'planes', layout: {
      visibility: 'none', 'icon-image': 'plane', 'icon-rotate': ['get', 'h'], 'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 1, 0.35, 6, 0.6, 10, 0.9],
    },
  });
});
function movedPlanes() {
  const dt = Math.min((Date.now() - planesAt) / 1000, 20 * 60); // seconds since the data was taken
  const r = Math.PI / 180;
  return planes.map(([cs, country, lng, lat, alt, v, h], i) => {
    const d = v * dt; // metres travelled
    const nlat = lat + (d * Math.cos(h * r)) / 111320;
    const nlng = lng + (d * Math.sin(h * r)) / (111320 * Math.max(0.2, Math.cos(lat * r)));
    return toFeature({ i, h }, ((nlng + 540) % 360) - 180, Math.max(-85, Math.min(85, nlat)));
  });
}
function drawPlanes() {
  if (!$('showPlanes').checked || document.hidden || !planes.length) return;
  map.getSource('planes')?.setData({ type: 'FeatureCollection', features: movedPlanes() });
}
async function loadPlanes() {
  try {
    const data = await (await fetch('/api/planes')).json();
    if (!data.planes) throw new Error();
    planes = data.planes;
    planesAt = data.time || Date.now();
    $('planeCount').textContent = `(${planes.length.toLocaleString()})`;
    drawPlanes();
  } catch {
    $('planeCount').textContent = '(unavailable)';
  }
}
$('showPlanes').onchange = (e) => {
  toggle(['planes'], e.target.checked);
  clearInterval(planeTimer);
  if (e.target.checked) {
    loadPlanes();
    planeTimer = setInterval(() => (Date.now() - planesAt > 15 * 60 * 1000 ? loadPlanes() : drawPlanes()), LITE ? 5000 : 2000);
  }
};
function openPlane(i) {
  const p = planes[i];
  if (!p) return;
  const [cs, country, , , alt, v, h] = p;
  const body = openPanel(`✈️ ${cs || 'Unknown flight'}`, `Registered in ${country || 'unknown'}`);
  body.innerHTML = `<div class="sat-stats">
    <div><span class="muted small">Altitude</span><b>${Math.round(alt).toLocaleString()} m</b></div>
    <div><span class="muted small">Speed</span><b>${Math.round(v * 3.6).toLocaleString()} km/h</b></div>
    <div><span class="muted small">Heading</span><b>${h}°</b></div></div>
    <p class="muted small">Live position from the OpenSky Network, moved forward along its heading between updates.</p>`;
}

// ---------------------------------------------------------------------------
// #5 Weather radar (RainViewer)
// ---------------------------------------------------------------------------
let rainTimer = null;
async function loadRain() {
  try {
    const d = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
    const frame = d.radar?.past?.[d.radar.past.length - 1];
    if (!frame) throw new Error();
    const tiles = [`${d.host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`];
    if (map.getSource('rain')) map.removeLayer('rain'), map.removeSource('rain');
    map.addSource('rain', { type: 'raster', tiles, tileSize: 256, maxzoom: 7, attribution: 'Radar © RainViewer' });
    map.addLayer({ id: 'rain', type: 'raster', source: 'rain', paint: { 'raster-opacity': 0.65 } }, 'public-glow');
    $('rainTime').textContent = `(${new Date(frame.time * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;
  } catch {
    $('rainTime').textContent = '(unavailable)';
  }
}
$('showWeather').onchange = (e) => {
  clearInterval(rainTimer);
  if (e.target.checked) { loadRain(); rainTimer = setInterval(loadRain, 10 * 60 * 1000); }
  else if (map.getSource('rain')) { map.removeLayer('rain'); map.removeSource('rain'); $('rainTime').textContent = ''; }
};

// ---------------------------------------------------------------------------
// #6 Earthquakes (USGS, last 24 hours, magnitude 2.5+)
// ---------------------------------------------------------------------------
let quakes = [];
map.on('load', () => {
  map.addSource('quakes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'quake-ring', type: 'circle', source: 'quakes', paint: {
    'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#ff6b3d', 'circle-stroke-width': 2, 'circle-radius': 10, 'circle-stroke-opacity': 0.8 } }, 'public-glow');
  map.addLayer({ id: 'quake-dot', type: 'circle', source: 'quakes', paint: {
    'circle-color': ['interpolate', ['linear'], ['get', 'mag'], 2.5, '#ffb15c', 5, '#ff4d2e', 7, '#c4002b'],
    'circle-radius': ['interpolate', ['linear'], ['get', 'mag'], 2.5, 3, 5, 7, 7, 13],
    'circle-stroke-color': '#2a0a00', 'circle-stroke-width': 1 } }, 'public-glow');
  loadQuakes();
  setInterval(loadQuakes, 5 * 60 * 1000);
  quakePulse();
});
async function loadQuakes() {
  try {
    const d = await (await fetch('/api/quakes')).json();
    quakes = d.quakes || [];
    map.getSource('quakes')?.setData({ type: 'FeatureCollection', features: quakes.map((q, i) => toFeature({ i, mag: q.mag, recent: Date.now() - q.time < 6 * 3600 * 1000 ? 1 : 0 }, q.lng, q.lat)) });
    $('quakeCount').textContent = `(${quakes.length} today)`;
  } catch {
    $('quakeCount').textContent = '(unavailable)';
  }
}
function quakePulse() {
  // Rings ripple out from quakes of the last 6 hours.
  if (!document.hidden && map.getLayer('quake-ring') && $('showQuakes').checked) {
    const t = (performance.now() % 2000) / 2000;
    map.setPaintProperty('quake-ring', 'circle-radius', ['*', ['get', 'recent'], ['+', 6, ['*', t * 26, ['/', ['get', 'mag'], 4]]]]);
    map.setPaintProperty('quake-ring', 'circle-stroke-opacity', 0.9 * (1 - t));
  }
  setTimeout(quakePulse, LITE ? 150 : 50);
}
$('showQuakes').onchange = (e) => toggle(['quake-ring', 'quake-dot'], e.target.checked);
function openQuake(i) {
  const q = quakes[i];
  if (!q) return;
  const mins = Math.round((Date.now() - q.time) / 60000);
  const ago = mins < 60 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
  const body = openPanel(`🌋 Magnitude ${q.mag.toFixed(1)} earthquake`, `${q.place || 'Unknown place'} · ${ago}`);
  body.innerHTML = `<div class="sat-stats">
    <div><span class="muted small">Magnitude</span><b>${q.mag.toFixed(1)}</b></div>
    <div><span class="muted small">Depth</span><b>${Math.round(q.depth)} km</b></div>
    <div><span class="muted small">When</span><b>${ago}</b></div></div>
    <p class="small"><a href="${esc(safeUrl(q.url))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Details from USGS →</a></p>`;
  const near = allPublic().filter((c) => !c.inactive).map((c) => ({ c, d: km(q, c) })).sort((a, b) => a.d - b.d)[0];
  if (near && near.d < 150) {
    const b = document.createElement('button');
    b.className = 'primary';
    b.textContent = `📷 Nearest camera (${Math.round(near.d)} km)`;
    b.onclick = () => flyToCam(near.c);
    body.appendChild(b);
  }
}

// ---------------------------------------------------------------------------
// #7 Sunrise chaser: cameras where the sun is just coming up
// ---------------------------------------------------------------------------
function sunAltitude(lat, lng) {
  const s = sunPosition();
  const r = Math.PI / 180;
  const cosZ = Math.sin(lat * r) * Math.sin(s.lat * r) + Math.cos(lat * r) * Math.cos(s.lat * r) * Math.cos((lng - s.lng) * r);
  return Math.asin(Math.max(-1, Math.min(1, cosZ))) / r;
}
function sunriseCam() {
  const s = sunPosition();
  const morning = (c) => ((c.lng - s.lng + 540) % 360) - 180 < 0; // west of the sun's spot = before noon
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const all = allPublic().filter((c) => !c.inactive && morning(c));
  for (const [lo, hi] of [[-2, 8], [-4, 15], [-6, 25]]) {
    const band = all.filter((c) => { const a = sunAltitude(c.lat, c.lng); return a > lo && a < hi; });
    const scenic = band.filter((c) => c.cinematic || c.monument);
    if (scenic.length) return pick(scenic);
    if (band.length) return pick(band);
  }
  return randomCam();
}
$('sunriseBtn').onclick = () => setTour(!(touring && tourMode === 'sunrise'), 'sunrise');


// ---------------------------------------------------------------------------
// 🛰️ Satellite cameras: GOES weather satellites, DSCOVR EPIC, ISS (NASA live)
// ---------------------------------------------------------------------------
let satCams = null;
async function loadSatCams() {
  if (!satCams) satCams = await (await fetch('/api/satcams')).json();
  return satCams;
}
const SAT_CAMS = {
  goesEast: { title: 'GOES-East weather satellite', sub: 'Full Earth (Americas & Atlantic) · new photo every 10 minutes · NOAA', norad: 60133 },
  goesWest: { title: 'GOES-West weather satellite', sub: 'Full Earth (Pacific & western Americas) · new photo every 10 minutes · NOAA', norad: 51850 },
  epic: { title: 'DSCOVR EPIC camera', sub: 'The whole sunlit Earth from 1.5 million km away · NASA', norad: 40390 },
  iss: { title: 'International Space Station', sub: "NASA's live stream (when NASA is broadcasting)", norad: 25544 },
  insat: { title: 'INSAT-3DS (ISRO)', sub: 'India & the Indian Ocean · new image about every 30 minutes · ISRO / IMD', norad: 58990, alsoNorads: [41752, 39216] },
};
function satCamFor(norad) {
  const n = Number(norad);
  return Object.keys(SAT_CAMS).find((k) => SAT_CAMS[k].norad === n || (SAT_CAMS[k].alsoNorads || []).includes(n));
}
async function openSatCam(key) {
  const meta = SAT_CAMS[key];
  const body = openPanel(`🛰️ ${meta.title}`, meta.sub);
  const wrap = document.createElement('div');
  wrap.className = 'video-wrap sat-cam';
  body.appendChild(wrap);
  if (key === 'iss') {
    wrap.innerHTML = `<iframe src="https://www.youtube.com/embed/live_stream?channel=UCLA_DiR1FfKNvjuUpBHmylQ&autoplay=1&mute=1" sandbox="${IFRAME_SANDBOX}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
    body.insertAdjacentHTML('beforeend', `<p class="muted small">NASA streams the station live during events like spacewalks and dockings. If nothing is live, check
      <a href="https://www.nasa.gov/live" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">NASA's live schedule</a>.</p>`);
    return;
  }
  let data;
  try { data = await loadSatCams(); } catch { wrap.innerHTML = '<div class="hp-ph">Satellite images are unavailable right now.</div>'; return; }
  if (key === 'insat') return insatViewer(body, wrap, data.insat || []);
  if (key === 'epic') {
    // Play today's EPIC photos in a loop: the Earth turning, seen from deep space.
    const frames = data.epic || [];
    if (!frames.length) { wrap.innerHTML = '<div class="hp-ph">No EPIC photos available right now.</div>'; return; }
    const img = document.createElement('img');
    img.alt = 'Earth seen by DSCOVR EPIC';
    wrap.appendChild(img);
    wrap.insertAdjacentHTML('beforeend', '<span class="badge live">SPACE</span>');
    const cap = document.createElement('p');
    cap.className = 'muted small';
    body.appendChild(cap);
    frames.forEach((f) => { const pre = new Image(); pre.src = safeUrl(f.url); });
    let i = 0;
    const show = () => {
      if (!img.isConnected) return clearInterval(timer);
      const f = frames[i++ % frames.length];
      img.src = safeUrl(f.url);
      cap.textContent = `Photo ${((i - 1) % frames.length) + 1} of ${frames.length} · ${f.date} UTC`;
    };
    show();
    const timer = setInterval(show, 900);
    return;
  }
  const cam = data[key];
  const img = document.createElement('img');
  img.alt = meta.title;
  wrap.appendChild(img);
  let t = null;
  const refresh = () => { if (!img.isConnected) return clearInterval(t); img.src = `${safeUrl(cam.url)}?_t=${Math.floor(Date.now() / 300000)}`; };
  refresh();
  t = setInterval(refresh, 5 * 60 * 1000);
  wrap.insertAdjacentHTML('beforeend', '<span class="badge live">EVERY 10 MIN</span>');
  body.insertAdjacentHTML('beforeend', `<p class="muted small">${esc(cam.satellite)} hovers 35,786 km above the equator and photographs the whole Earth. Image: NOAA/NESDIS STAR.</p>`);
}
// INSAT (ISRO) images: several views to switch between; refreshes every 10 minutes.
function insatViewer(body, wrap, views) {
  if (!views.length) { wrap.innerHTML = '<div class="hp-ph">INSAT images are unavailable right now.</div>'; return; }
  wrap.classList.add('insat');
  const img = document.createElement('img');
  img.alt = 'INSAT-3DS view of India';
  wrap.appendChild(img);
  wrap.insertAdjacentHTML('beforeend', '<span class="badge live">🇮🇳 INSAT · LIVE</span>');
  const note = document.createElement('p');
  note.className = 'muted small';
  const row = document.createElement('div');
  row.className = 'chips';
  let cur = 0;
  const show = (i) => {
    cur = i;
    img.src = `${safeUrl(views[i].url)}?_t=${Math.floor(Date.now() / 600000)}`;
    note.textContent = `${views[i].note} · Images: ISRO INSAT-3DS via India Meteorological Department`;
    [...row.children].forEach((b, j) => b.classList.toggle('on', j === i));
  };
  views.forEach((v, i) => { const b = document.createElement('button'); b.className = 'chip'; b.textContent = v.name; b.onclick = () => show(i); row.appendChild(b); });
  body.append(row, note);
  show(0);
  const t = setInterval(() => (img.isConnected ? show(cur) : clearInterval(t)), 10 * 60 * 1000);
}

// 🇮🇳 ISRO: INSAT camera, ISRO satellites on the globe, and ISRO's live launch broadcasts.
const ISRO_YOUTUBE = 'UCw5hEVOTfz_AfzsNFWyNlNg'; // "ISRO Official" (@isroofficial5866)
const ISRO_KINDS = [
  [/^INSAT/i, '🌦️ Weather (INSAT)'], [/^(IRNSS|NVS)/i, '🧭 NavIC (India’s GPS)'], [/^(CARTOSAT|IRS-P5)/i, '🗺️ Mapping (Cartosat)'],
  [/^RISAT|EOS-0?(1|4|9)\b/i, '📡 Radar (RISAT)'], [/^(OCEANSAT|EOS-6|SCATSAT|SARAL)/i, '🌊 Oceans'], [/^(RESOURCESAT|IRS-P6)/i, '🌾 Farms & land (Resourcesat)'],
  [/^(ASTROSAT|XPOSAT)/i, '🔭 Space telescopes'], [/^GSAT/i, '📺 Communications (GSAT)'], [/./, '🛰️ Other'],
];
async function openIsro() {
  const body = openPanel('🇮🇳 ISRO', 'Indian Space Research Organisation');
  $('panel').classList.add('wide');
  const tabs = document.createElement('div');
  tabs.className = 'space-tabs';
  const view = document.createElement('div');
  body.append(tabs, view);
  const render = async (k) => {
    [...tabs.children].forEach((b) => b.classList.toggle('on', b.dataset.k === k));
    view.innerHTML = '';
    if (k === 'insat') {
      const wrap = document.createElement('div');
      wrap.className = 'video-wrap sat-cam';
      view.appendChild(wrap);
      try { insatViewer(view, wrap, (await loadSatCams()).insat || []); } catch { wrap.innerHTML = '<div class="hp-ph">INSAT images are unavailable right now.</div>'; }
    } else if (k === 'sats') {
      const isro = sats.filter((s) => s.group === 'ISRO');
      if (!isro.length) { view.innerHTML = '<div class="hp-ph">ISRO satellite data is still loading…</div>'; return; }
      view.insertAdjacentHTML('beforeend', `<p class="muted small">${isro.length} ISRO satellites tracked live, shown in saffron on the globe. Click one to fly to it.</p>`);
      const groups = new Map();
      for (const s of isro) { const kind = ISRO_KINDS.find(([re]) => re.test(s.name))[1]; if (!groups.has(kind)) groups.set(kind, []); groups.get(kind).push(s); }
      for (const [, label] of ISRO_KINDS) {
        const list = groups.get(label);
        if (!list) continue;
        view.insertAdjacentHTML('beforeend', `<h4 class="isro-h">${esc(label)} <span class="muted">(${list.length})</span></h4>`);
        const row = document.createElement('div');
        row.className = 'chips';
        for (const s of list.sort((a, b) => a.name.localeCompare(b.name))) {
          const b = document.createElement('button');
          b.className = 'chip isro';
          b.textContent = s.name;
          b.onclick = () => {
            stopSpin();
            if (s.pos) map.flyTo({ center: [s.pos.lng, s.pos.lat], zoom: 2.6, duration: 2000 });
            openSat(s.id);
          };
          row.appendChild(b);
        }
        view.appendChild(row);
      }
    } else {
      view.innerHTML = `<div class="video-wrap"><iframe src="https://www.youtube.com/embed/live_stream?channel=${ISRO_YOUTUBE}&autoplay=1&mute=1" sandbox="${IFRAME_SANDBOX}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>
        <p class="muted small">ISRO streams launches and big events live on its "ISRO Official" YouTube channel. If nothing is live right now, the player says so; check
        <a href="https://www.isro.gov.in/" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">isro.gov.in</a> for upcoming launches.</p>`;
    }
  };
  for (const [k, label] of [['insat', '📷 INSAT camera'], ['sats', '🛰️ ISRO satellites'], ['live', '🚀 Live launches']]) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.k = k;
    b.textContent = label;
    b.onclick = () => render(k);
    tabs.appendChild(b);
  }
  render('insat');
}
$('isroBtn').onclick = openIsro;

$('satCamBtn').onclick = (e) => {
  e.stopPropagation();
  results.innerHTML = '<li class="muted small" style="cursor:default">🛰️ Cameras on satellites</li>';
  for (const key of ['epic', 'insat', 'goesEast', 'goesWest', 'iss']) {
    const li = document.createElement('li');
    li.innerHTML = `<div>${esc(SAT_CAMS[key].title)}</div><div class="muted small">${esc(SAT_CAMS[key].sub)}</div>`;
    li.onclick = () => { results.classList.add('hidden'); openSatCam(key); };
    results.appendChild(li);
  }
  results.classList.remove('hidden');
};

// 🗺️ Satellite photo of the whole Earth (NASA GIBS, NOAA-20 VIIRS, yesterday's daily mosaic).
$('showSatPhoto').onchange = (e) => {
  if (!e.target.checked) {
    if (map.getLayer('satphoto')) { map.removeLayer('satphoto'); map.removeSource('satphoto'); }
    $('satPhotoDate').textContent = '';
    return;
  }
  const day = new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);
  map.addSource('satphoto', {
    type: 'raster', tileSize: 256, maxzoom: 9,
    tiles: [`https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/${day}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`],
    attribution: 'Satellite photo: NASA GIBS / NOAA-20 VIIRS',
  });
  map.addLayer({ id: 'satphoto', type: 'raster', source: 'satphoto', paint: { 'raster-opacity': 0.92 } }, 'labels');
  $('satPhotoDate').textContent = `(${day})`;
};

// ---------------------------------------------------------------------------
// 🌌 Space live: the Sun, its corona, aurora forecasts, Mars rover photos, picture of the day
// ---------------------------------------------------------------------------
let spaceData = null;
async function openSpace(tab = 'sun') {
  const body = openPanel('🌌 Space live', 'Real pictures from NASA and NOAA, updated automatically');
  $('panel').classList.add('wide');
  const tabs = document.createElement('div');
  tabs.className = 'space-tabs';
  const TABS = [['videos', '🎬 Videos'], ['sun', '☀️ Sun'], ['corona', '🌞 Corona'], ['aurora', '🌌 Aurora'], ['mars', '🔴 Mars'], ['apod', '✨ Picture of the day']];
  const view = document.createElement('div');
  body.append(tabs, view);
  try { spaceData = spaceData || await (await fetch('/api/space')).json(); } catch { view.innerHTML = '<div class="hp-ph">Space pictures are unavailable right now.</div>'; return; }
  const fresh = (u) => `${safeUrl(u)}${u.includes('?') ? '&' : '?'}_t=${Math.floor(Date.now() / 600000)}`;
  const gallery = (items, credit) => {
    // One big picture with buttons to switch between views; refreshes every 10 minutes.
    let current = 0;
    view.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'video-wrap sat-cam';
    const img = document.createElement('img');
    wrap.appendChild(img);
    wrap.insertAdjacentHTML('beforeend', '<span class="badge live">LIVE · 10 MIN</span>');
    const note = document.createElement('p');
    note.className = 'muted small';
    const row = document.createElement('div');
    row.className = 'chips';
    const show = (i) => {
      current = i;
      img.src = fresh(items[i].url);
      img.alt = items[i].name;
      note.textContent = `${items[i].note} · ${credit}`;
      [...row.children].forEach((b, j) => b.classList.toggle('on', j === i));
    };
    items.forEach((it, i) => {
      const b = document.createElement('button');
      b.className = 'chip';
      b.textContent = it.name.replace(/^Sun · /, '');
      b.onclick = () => show(i);
      row.appendChild(b);
    });
    view.append(wrap, row, note);
    show(0);
    const t = setInterval(() => (img.isConnected ? show(current) : clearInterval(t)), 10 * 60 * 1000);
  };
  const render = (key) => {
    [...tabs.children].forEach((b) => b.classList.toggle('on', b.dataset.k === key));
    if (key === 'videos') return renderVideos();
    if (key === 'sun') return gallery(spaceData.sun, 'NASA Solar Dynamics Observatory');
    if (key === 'corona') return gallery(spaceData.corona, 'ESA/NASA SOHO');
    if (key === 'aurora') return gallery(spaceData.aurora, 'NOAA Space Weather Prediction Center');
    if (key === 'mars') {
      const m = spaceData.mars || [];
      if (!m.length) { view.innerHTML = '<div class="hp-ph">No new Mars photos right now.</div>'; return; }
      view.innerHTML = '';
      const big = document.createElement('div');
      big.className = 'video-wrap';
      const bigImg = document.createElement('img');
      big.appendChild(bigImg);
      big.insertAdjacentHTML('beforeend', '<span class="badge live">MARS</span>');
      const cap = document.createElement('p');
      cap.className = 'muted small';
      const grid = document.createElement('div');
      grid.className = 'mars-grid';
      const pick = (it) => { bigImg.src = safeUrl(it.url); cap.textContent = `Perseverance rover · ${it.camera} · Mars day (sol) ${it.sol} · ${String(it.date).slice(0, 10)} · raw image, NASA/JPL-Caltech`; };
      m.forEach((it) => {
        const t = document.createElement('img');
        t.src = safeUrl(it.thumb);
        t.alt = it.camera;
        t.loading = 'lazy';
        t.onclick = () => pick(it);
        grid.appendChild(t);
      });
      view.append(big, cap, grid);
      pick(m[0]);
      return;
    }
    if (key === 'apod') {
      const a = spaceData.apod;
      if (!a) { view.innerHTML = `<div class="hp-ph">NASA's picture of the day service isn't answering right now. Try again later.</div>`; return; }
      const media = a.type === 'video'
        ? `<div class="video-wrap"><iframe src="${esc(safeUrl(a.url))}" sandbox="${IFRAME_SANDBOX}" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`
        : `<div class="video-wrap"><img src="${esc(safeUrl(a.url))}" alt="${esc(a.title)}"></div>`;
      view.innerHTML = `${media}<h3 style="margin:10px 0 4px">${esc(a.title)}</h3><p class="muted small">${esc(a.date)}${a.credit ? ` · © ${esc(a.credit)}` : ''} · NASA Astronomy Picture of the Day</p><p class="small">${esc(a.text)}${a.text.length >= 600 ? '…' : ''}</p>`;
    }
  };
  // 🎬 Space videos: NASA/ESA time-lapse movies, frame animations, NASA live broadcasts.
  const renderVideos = () => {
    const v = spaceData.videos || { movies: [], animations: [] };
    const items = [
      ...v.movies.map((m) => ({ ...m, kind: 'movie' })),
      ...v.animations.map((a) => ({ ...a, kind: 'frames' })),
      { kind: 'live', name: '🔴 NASA live broadcasts', note: 'Launches, spacewalks, ISS views and briefings when NASA is live', credit: 'NASA' },
    ];
    view.innerHTML = '';
    const stage = document.createElement('div');
    stage.className = 'video-wrap';
    const controls = document.createElement('div');
    controls.className = 'row';
    const note = document.createElement('p');
    note.className = 'muted small';
    const row = document.createElement('div');
    row.className = 'chips';
    let animTimer = null;
    const play = (it, i, hd = false) => {
      clearInterval(animTimer);
      stage.innerHTML = '';
      controls.innerHTML = '';
      [...row.children].forEach((b, j) => b.classList.toggle('on', j === i));
      note.textContent = `${it.note} · ${it.credit}`;
      if (it.kind === 'movie') {
        const vid = document.createElement('video');
        Object.assign(vid, { src: safeUrl(hd ? it.hd : it.url), muted: true, autoplay: true, loop: true, playsInline: true, controls: true, preload: 'metadata' });
        vid.onerror = () => { stage.innerHTML = '<div class="hp-ph">This video isn\'t available right now.</div>'; };
        stage.appendChild(vid);
        stage.insertAdjacentHTML('beforeend', '<span class="badge live">TIME-LAPSE</span>');
        const q = document.createElement('button');
        q.textContent = hd ? '⬇ Smaller (phones)' : '⬆ HD version (bigger download)';
        q.onclick = () => play(it, i, !hd);
        controls.appendChild(q);
      } else if (it.kind === 'frames') {
        // Play the frames like a movie, ~6 per second, looping.
        const img = document.createElement('img');
        img.alt = it.name;
        stage.appendChild(img);
        stage.insertAdjacentHTML('beforeend', '<span class="badge live">TIME-LAPSE</span>');
        const time = document.createElement('span');
        time.className = 'muted small';
        const pp = document.createElement('button');
        let f = 0, playing = true;
        it.frames.forEach((fr) => { const pre = new Image(); pre.src = safeUrl(fr.url); });
        const step = () => {
          if (!img.isConnected) return clearInterval(animTimer);
          const fr = it.frames[f % it.frames.length];
          img.src = safeUrl(fr.url);
          time.textContent = `Frame ${(f % it.frames.length) + 1}/${it.frames.length} · ${fr.time}`;
          f++;
        };
        pp.textContent = '⏸ Pause';
        pp.onclick = () => {
          playing = !playing;
          pp.textContent = playing ? '⏸ Pause' : '▶ Play';
          clearInterval(animTimer);
          if (playing) animTimer = setInterval(step, 160);
        };
        controls.append(pp, time);
        step();
        animTimer = setInterval(step, 160);
      } else {
        stage.innerHTML = `<iframe src="https://www.youtube.com/embed/live_stream?channel=UCLA_DiR1FfKNvjuUpBHmylQ&autoplay=1&mute=1" sandbox="${IFRAME_SANDBOX}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
        controls.innerHTML = `<span class="muted small">Nothing live right now? See <a href="https://www.nasa.gov/live" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">NASA's live schedule</a>.</span>`;
      }
    };
    items.forEach((it, i) => {
      const b = document.createElement('button');
      b.className = 'chip';
      b.textContent = it.name;
      b.onclick = () => play(it, i);
      row.appendChild(b);
    });
    view.append(stage, controls, note, row);
    if (items.length) play(items[0], 0);
  };
  for (const [k, label] of TABS) {
    if (k === 'apod' && !spaceData.apod) continue;
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.k = k;
    b.textContent = label;
    b.onclick = () => render(k);
    tabs.appendChild(b);
  }
  render(tab);
}
$('spaceBtn').onclick = () => openSpace('videos');

// Expose for debugging / tests.
window.echoMap = map;
window.orbitDebug = { cams: publicById, openPublic };
