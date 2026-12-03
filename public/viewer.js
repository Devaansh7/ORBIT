// A live viewer for one private camera (WebRTC). Used by the Watch page and the map.
import { connectSignaling, setStatus } from '/common.js';

// Only http(s) web addresses may be put into src/href attributes (never javascript:, data: etc.).
export function safeUrl(u) {
  try {
    const x = new URL(String(u), location.href);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : 'about:blank';
  } catch {
    return 'about:blank';
  }
}
// Third-party players run sandboxed: they can play video and open their own links in new tabs,
// but can't navigate this page, submit forms in it, or reach it.
export const IFRAME_SANDBOX = 'allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox';

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Render a viewer for `cam` ({room, key, name}) into `container`.
 * Returns { close() }. `onClose` runs when the user presses ✕.
 */
export function createViewer(container, { room, key, name }, { onClose } = {}) {
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="video-wrap">
      <video autoplay playsinline muted></video>
      <span class="badge">Connecting…</span>
    </div>
    <div class="cam-title">
      <strong>${esc(name || 'Camera')}</strong>
      <span class="row" style="margin:0">
        <button data-act="sound" title="Unmute">🔇</button>
        <button data-act="full" title="Full screen">⛶</button>
        ${onClose ? '<button data-act="close" title="Close">✕</button>' : ''}
      </span>
    </div>
    <div class="status"></div>`;
  container.appendChild(el);

  const video = el.querySelector('video');
  const badge = el.querySelector('.badge');
  const statusEl = el.querySelector('.status');
  const title = el.querySelector('strong');
  let ws = null;
  let pc = null;
  let closed = false;
  let retryTimer = null;
  let iceServers = [];

  const setBadge = (text, live = false) => {
    badge.textContent = text;
    badge.classList.toggle('live', live);
  };

  function cleanup() {
    pc?.close();
    pc = null;
    video.srcObject = null;
  }

  function retry(delay = 5000) {
    clearTimeout(retryTimer);
    if (!closed) retryTimer = setTimeout(connect, delay);
  }

  function connect() {
    cleanup();
    ws?.close();
    setBadge('Connecting…');
    ws = connectSignaling(async (msg) => {
      switch (msg.type) {
        case 'config':
          iceServers = msg.iceServers;
          ws.sendJson({ type: 'join', room, key });
          break;
        case 'joined':
          if (msg.name && !name) title.textContent = msg.name;
          setStatus(statusEl, 'Connecting to camera…');
          pc = new RTCPeerConnection({ iceServers });
          pc.ontrack = (e) => {
            video.srcObject = e.streams[0];
            setBadge('● LIVE', true);
            setStatus(statusEl, '');
          };
          pc.onicecandidate = (e) => e.candidate && ws.sendJson({ type: 'signal', data: { candidate: e.candidate } });
          pc.onconnectionstatechange = () => {
            if (pc?.connectionState === 'failed') {
              setBadge('Offline');
              setStatus(statusEl, "Couldn't reach the camera directly. Your network may need a TURN server (see README). Retrying…", 'error');
              ws.close();
            }
          };
          break;
        case 'signal':
          if (!pc) return;
          if (msg.data.sdp) {
            await pc.setRemoteDescription(msg.data.sdp);
            if (msg.data.sdp.type === 'offer') {
              await pc.setLocalDescription(await pc.createAnswer());
              ws.sendJson({ type: 'signal', data: { sdp: pc.localDescription } });
            }
          } else if (msg.data.candidate) {
            await pc.addIceCandidate(msg.data.candidate).catch(() => {});
          }
          break;
        case 'host-left':
          setBadge('Offline');
          setStatus(statusEl, 'Camera stopped broadcasting. Waiting for it to come back…');
          break;
        case 'error':
          setBadge('Offline');
          setStatus(statusEl, msg.message, msg.code === 'offline' ? '' : 'error');
          if (msg.code === 'offline') ws.close(); // close handler schedules a retry
          else closed = true; // wrong key, kicked, etc.: don't keep retrying
          break;
      }
    });
    ws.addEventListener('close', () => {
      cleanup();
      if (!closed) {
        if (badge.textContent !== 'Offline') setBadge('Offline');
        retry();
      }
    });
  }

  const ctrl = {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      ws?.close();
      cleanup();
      el.remove();
    },
  };

  el.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    const act = btn?.dataset.act;
    if (act === 'close') {
      ctrl.close();
      onClose?.();
    }
    if (act === 'full') (video.requestFullscreen || video.webkitEnterFullscreen)?.call(video);
    if (act === 'sound') {
      video.muted = !video.muted;
      btn.textContent = video.muted ? '🔇' : '🔊';
    }
  });

  connect();
  return ctrl;
}
