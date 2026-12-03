// Players for public cameras: YouTube, HLS video, refreshing snapshots, embeds.
// Used by the Public cams page and the map. HLS needs hls.js loaded on the page.
import { esc, safeUrl, IFRAME_SANDBOX } from '/viewer.js';

export function isHttpUrl(u) {
  try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; }
}

// Accepts watch?v=, youtu.be/, /live/, /embed/ links, or a bare UC… channel ID.
export function youtubeEmbed(input) {
  input = String(input || '').trim();
  if (/^UC[\w-]{22}$/.test(input)) return `https://www.youtube.com/embed/live_stream?channel=${input}&autoplay=1&mute=1`;
  let u;
  try { u = new URL(input); } catch { return null; }
  if (!/(^|\.)youtube(-nocookie)?\.com$|^youtu\.be$/.test(u.hostname)) return null;
  let id = u.searchParams.get('v');
  if (!id && u.hostname === 'youtu.be') id = u.pathname.slice(1);
  if (!id) {
    const m = u.pathname.match(/^\/(?:live|embed|shorts)\/([\w-]{6,})/);
    if (m && m[1] !== 'live_stream') id = m[1];
  }
  if (id) return `https://www.youtube.com/embed/${encodeURIComponent(id)}?autoplay=1&mute=1`;
  const channel = u.searchParams.get('channel');
  if (channel) return `https://www.youtube.com/embed/live_stream?channel=${encodeURIComponent(channel)}&autoplay=1&mute=1`;
  return null;
}

function messageBox(wrap, text) {
  wrap.innerHTML = `<div style="display:grid;place-items:center;height:100%;color:var(--muted);padding:16px;text-align:center">${esc(text)}</div>`;
  return wrap;
}

function liveBadge(wrap, text = 'LIVE') {
  wrap.insertAdjacentHTML('beforeend', `<span class="badge live">${esc(text)}</span>`);
}

// Camera pictures come through Orbit's own server (see /api/img in server.js), so they load even
// where the browser can't reach camera sites directly.
export function viaOrbit(url) {
  const u = safeUrl(url);
  if (u === 'about:blank') return u;
  return new URL(u).origin === location.origin ? u : `/api/img?u=${encodeURIComponent(u)}`;
}

export function imagePlayer(wrap, url, refreshSec = 10, alt = '') {
  const img = document.createElement('img');
  img.alt = alt;
  const refresh = () => {
    const src = viaOrbit(url);
    if (src === 'about:blank') return;
    // Bust caches every refresh: add a time parameter to the request sent to Orbit.
    img.src = `${src}${src.includes('?') ? '&' : '?'}_t=${Date.now()}`;
  };
  img.onerror = () => messageBox(wrap, 'Image unavailable right now.');
  refresh();
  const timer = setInterval(() => (img.isConnected ? refresh() : clearInterval(timer)), refreshSec * 1000);
  wrap.appendChild(img);
  return wrap;
}

export function hlsPlayer(wrap, url, onFail) {
  const video = document.createElement('video');
  Object.assign(video, { muted: true, autoplay: true, playsInline: true, controls: true });
  const fail = () => (onFail ? onFail() : messageBox(wrap, "This live stream isn't working right now. Orbit re-checks every stream regularly, so its dot will turn red soon. Try another green camera!"));
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = safeUrl(url);
    video.onerror = fail;
  } else if (window.Hls?.isSupported()) {
    const hls = new Hls();
    hls.loadSource(safeUrl(url));
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) { hls.destroy(); fail(); } });
  } else {
    fail();
    return wrap;
  }
  wrap.appendChild(video);
  return wrap;
}

/** Build the player for a public camera entry. */
export function mediaFor(cam) {
  const wrap = document.createElement('div');
  wrap.className = 'video-wrap';
  if (cam.type === 'youtube') {
    const src = youtubeEmbed(cam.url);
    if (!src) return messageBox(wrap, 'Not a recognised YouTube link.');
    wrap.innerHTML = `<iframe src="${esc(safeUrl(src))}" sandbox="${IFRAME_SANDBOX}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen loading="lazy" referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
  } else if (cam.type === 'hls') {
    hlsPlayer(wrap, cam.url);
  } else if (cam.type === 'image') {
    imagePlayer(wrap, cam.url, cam.refresh || 10, cam.name);
  } else {
    wrap.innerHTML = `<iframe src="${esc(safeUrl(cam.url))}" sandbox="${IFRAME_SANDBOX}" allowfullscreen loading="lazy" referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
  }
  liveBadge(wrap);
  return wrap;
}

/**
 * Player for a camera from the map's public list: shows the live snapshot,
 * with a button to switch to live video when the camera has a stream.
 */
export function mapCamPlayer(cam) {
  if (!cam.image) return mediaFor(cam);
  const box = document.createElement('div');
  const wrap = document.createElement('div');
  wrap.className = 'video-wrap';
  box.appendChild(wrap);
  const showSnapshot = () => {
    wrap.innerHTML = '';
    imagePlayer(wrap, cam.image, cam.refresh || 30, cam.name);
    liveBadge(wrap, 'SNAPSHOT');
  };
  showSnapshot();
  if (cam.views?.length > 1) {
    const row = document.createElement('div');
    row.className = 'row';
    cam.views.forEach((url, i) => {
      const b = document.createElement('button');
      b.textContent = `View ${i + 1}`;
      if (!i) b.className = 'primary';
      b.onclick = () => {
        row.querySelectorAll('button').forEach((x) => (x.className = ''));
        b.className = 'primary';
        cam = { ...cam, image: url };
        showSnapshot();
      };
      row.appendChild(b);
    });
    box.appendChild(row);
  }
  if (cam.liveEmbed) {
    // Live stream from the camera owner's streaming service (e.g. feratel, ipcamlive), via Windy.
    const row = document.createElement('div');
    row.className = 'row';
    const btn = document.createElement('button');
    btn.className = 'primary';
    btn.textContent = '▶ Watch live';
    btn.onclick = () => {
      wrap.innerHTML = `<iframe src="${esc(safeUrl(cam.liveEmbed))}" sandbox="${IFRAME_SANDBOX}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin" loading="eager"></iframe>`;
      liveBadge(wrap);
      btn.disabled = true;
    };
    row.appendChild(btn);
    box.appendChild(row);
  }
  if (cam.stream) {
    const row = document.createElement('div');
    row.className = 'row';
    const btn = document.createElement('button');
    btn.className = 'primary';
    btn.textContent = /\.mp4(\?|$)/i.test(cam.stream) ? '▶ Recent video clip' : '▶ Live video';
    btn.onclick = () => {
      wrap.innerHTML = '';
      const unavailable = () => {
        showSnapshot();
        btn.disabled = true;
        btn.textContent = 'Live video unavailable';
      };
      if (/\.mp4(\?|$)/i.test(cam.stream)) {
        // Short recent clip (e.g. London JamCams): loop it.
        const v = document.createElement('video');
        Object.assign(v, { src: safeUrl(cam.stream), muted: true, autoplay: true, loop: true, playsInline: true, controls: true });
        v.onerror = unavailable;
        wrap.appendChild(v);
      } else {
        hlsPlayer(wrap, cam.stream, unavailable);
      }
      liveBadge(wrap);
      btn.disabled = true;
    };
    row.appendChild(btn);
    box.appendChild(row);
  }
  return box;
}
