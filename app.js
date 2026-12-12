'use strict';

const $ = (id) => document.getElementById(id);

const MAX_REF_SIDE = 3000;   // reference photos are downscaled to this
const MAX_RECENTS = 12;

const video = $('video');
const stage = $('stage');
const overlay = $('overlay');
const edges = $('edges');

const state = {
  screen: 'home',
  ref: null,          // { id, blob, w, h }
  refUrl: null,
  stream: null,
  starting: 0,        // token so a stale getUserMedia result is discarded
  deviceId: null,
  front: false,
  mirrored: false,
  mode: 'blend',
  hwZoom: false,
  zoom: 1,            // digital zoom (1 when the camera zooms itself)
  zoomChoice: null,   // what the user picked; survives Retake
  mirrorChoice: null,
  shot: null,         // { blob, url, pair }
  compare: 'wipe',
};

/* ---------------- storage ---------------- */

let dbPromise;
function db() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('repic', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('refs', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function store(mode, run) {
  const conn = await db();
  return new Promise((resolve, reject) => {
    const tx = conn.transaction('refs', mode);
    const req = run(tx.objectStore('refs'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

// Recents are a convenience: the app keeps working if storage is unavailable.
async function listRefs() {
  try {
    const all = await store('readonly', (s) => s.getAll());
    return all.sort((a, b) => b.used - a.used);
  } catch { return []; }
}

async function rememberRef(ref) {
  try {
    await store('readwrite', (s) => s.put({ ...ref, used: Date.now() }));
    const extra = (await listRefs()).slice(MAX_RECENTS);
    for (const old of extra) await store('readwrite', (s) => s.delete(old.id));
  } catch (err) { console.warn('Could not save to recents', err); }
}

/* ---------------- images ---------------- */

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not read that image'));
    img.src = url;
  });
}

// Not canvas.toBlob: Chrome waits for idle time there, which a live camera rarely
// gives it, so the shutter lags by a second or more.
function toBlob(canvas, quality = 0.92) {
  const base64 = canvas.toDataURL('image/jpeg', quality).split(',')[1];
  if (!base64) throw new Error('Could not encode image');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function scaled(img, maxSide) {
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = makeCanvas(Math.round(img.naturalWidth * k), Math.round(img.naturalHeight * k));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}

// Re-encoding applies the photo's rotation and drops its metadata (location etc.).
async function importPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const canvas = scaled(await loadImage(url), MAX_REF_SIDE);
    const thumbScale = 320 / Math.max(canvas.width, canvas.height);
    const thumb = makeCanvas(Math.round(canvas.width * thumbScale), Math.round(canvas.height * thumbScale));
    thumb.getContext('2d').drawImage(canvas, 0, 0, thumb.width, thumb.height);
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      blob: await toBlob(canvas),
      thumb: await toBlob(thumb, 0.8),
      w: canvas.width,
      h: canvas.height,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Sobel outline of the reference: bright lines on transparent, easy to line up.
function drawEdges(img) {
  const src = scaled(img, 1000);
  const { width: w, height: h } = src;
  const data = src.getContext('2d').getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  edges.width = w;
  edges.height = h;
  const ctx = edges.getContext('2d');
  const out = ctx.createImageData(w, h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1]
               - gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1];
      const gy = gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1]
               - gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1];
      const strength = Math.hypot(gx, gy);
      if (strength > 60) {
        out.data.set([120, 255, 170, Math.min(255, (strength - 60) * 2.2)], i * 4);
      }
    }
  }
  ctx.putImageData(out, 0, 0);
}

/* ---------------- navigation ---------------- */

function show(name) {
  state.screen = name;
  for (const id of ['home', 'camera', 'result']) $(id).hidden = id !== name;
  if (name === 'camera') {
    layout();
    startCamera();
  } else {
    stopCamera();
  }
  if (name === 'result') layout();
  if (name === 'home') renderRecents();
}

function go(name) {
  history.pushState({ screen: name }, '');
  show(name);
}

window.addEventListener('popstate', (e) => {
  let name = e.state?.screen || 'home';
  if (name === 'result' && !state.shot) name = 'camera';
  if (name === 'camera' && !state.ref) name = 'home';
  show(name);
});

document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => history.back()));
$('retake').addEventListener('click', () => history.back());

/* ---------------- home ---------------- */

let thumbUrls = [];

async function renderRecents() {
  const refs = await listRefs();
  thumbUrls.forEach(URL.revokeObjectURL);
  thumbUrls = [];
  const list = $('recent-list');
  list.replaceChildren();
  for (const ref of refs) {
    const url = URL.createObjectURL(ref.thumb);
    thumbUrls.push(url);

    const li = document.createElement('li');
    const open = document.createElement('button');
    open.className = 'open';
    open.setAttribute('aria-label', 'Recreate this photo');
    const img = new Image();
    img.src = url;
    img.alt = '';
    open.append(img);
    open.addEventListener('click', () => openRef(ref));

    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.textContent = '✕';
    remove.setAttribute('aria-label', 'Remove from recents');
    remove.addEventListener('click', async () => {
      if (!confirm('Remove this photo from repic?')) return;
      await store('readwrite', (s) => s.delete(ref.id));
      renderRecents();
    });

    li.append(open, remove);
    list.append(li);
  }
  $('recents').hidden = refs.length === 0;
}

$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    await openRef(await importPhoto(file));
  } catch (err) {
    alert(err.message || 'Could not open that image');
  }
});

async function openRef(ref) {
  const url = URL.createObjectURL(ref.blob);
  const img = await loadImage(url);
  if (state.refUrl) URL.revokeObjectURL(state.refUrl);
  state.ref = ref;
  state.zoomChoice = state.mirrorChoice = null;
  state.refUrl = url;
  overlay.src = url;
  $('then-img').src = url;
  drawEdges(img);
  rememberRef(ref);
  go('camera');
  const landscapeRef = ref.w > ref.h;
  if (landscapeRef !== window.innerWidth > window.innerHeight) {
    toast(`This is a ${landscapeRef ? 'landscape' : 'portrait'} photo. Turn your phone ${landscapeRef ? 'sideways' : 'upright'}.`, 4000);
  }
}

/* ---------------- layout ---------------- */

function fit(box, el) {
  const { width, height } = box.getBoundingClientRect();
  const k = Math.min(width / state.ref.w, height / state.ref.h);
  el.style.width = `${state.ref.w * k}px`;
  el.style.height = `${state.ref.h * k}px`;
}

// The video always covers the reference's frame; zoom scales it from there.
function sizeVideo() {
  const { videoWidth: vw, videoHeight: vh } = video;
  if (!vw || !vh) return;
  const k = Math.max(stage.clientWidth / vw, stage.clientHeight / vh) * state.zoom;
  video.style.width = `${vw * k}px`;
  video.style.height = `${vh * k}px`;
}

function layout() {
  if (!state.ref) return;
  if (state.screen === 'camera') { fit($('viewport'), stage); sizeVideo(); }
  if (state.screen === 'result') fit($('compare-viewport'), $('compare'));
}

const resizer = new ResizeObserver(layout);
resizer.observe($('viewport'));
resizer.observe($('compare-viewport'));
video.addEventListener('resize', sizeVideo);   // fires when the phone rotates
video.addEventListener('loadedmetadata', () => { sizeVideo(); $('shutter').disabled = false; });

/* ---------------- camera ---------------- */

async function startCamera() {
  stopCamera();
  const token = ++state.starting;
  $('cam-error').hidden = true;

  if (!navigator.mediaDevices?.getUserMedia) {
    return cameraError('This browser cannot open the camera. Try Safari or Chrome.');
  }

  const size = { width: { ideal: 4032 }, height: { ideal: 3024 } };
  const which = state.deviceId
    ? { deviceId: { exact: state.deviceId } }
    : { facingMode: { ideal: 'environment' } };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...which, ...size } });
  } catch (err) {
    if (token !== state.starting) return;
    if (state.deviceId && err.name !== 'NotAllowedError') {
      state.deviceId = null;
      return startCamera();
    }
    return cameraError(err.name === 'NotAllowedError'
      ? 'repic needs your camera. Allow camera access for this site in your browser settings, then try again.'
      : 'Could not start the camera. Close other apps that are using it, then try again.');
  }
  if (token !== state.starting) return stream.getTracks().forEach((t) => t.stop());

  state.stream = stream;
  const track = stream.getVideoTracks()[0];
  const settings = track.getSettings();
  state.front = settings.facingMode === 'user';
  setMirrored(state.mirrorChoice ?? state.front);
  setupZoom(track);
  video.srcObject = stream;
  video.play().catch(() => {});
  keepAwake();
}

function stopCamera() {
  state.starting++;
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  video.srcObject = null;
  $('shutter').disabled = true;
  releaseWake();
}

function cameraError(message) {
  $('cam-error-text').textContent = message;
  $('cam-error').hidden = false;
}

$('retry').addEventListener('click', startCamera);

document.addEventListener('visibilitychange', () => {
  if (state.screen !== 'camera') return;
  if (document.hidden) stopCamera();
  else startCamera();
});

// Cycles through every camera: front, back, and any extra lenses the phone exposes.
$('switch-btn').addEventListener('click', async () => {
  const cams = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'videoinput' && d.deviceId);
  if (cams.length < 2) return toast('Only one camera found');
  const current = state.stream?.getVideoTracks()[0].getSettings().deviceId;
  const next = cams[(cams.findIndex((c) => c.deviceId === current) + 1) % cams.length];
  state.deviceId = next.deviceId;
  state.zoomChoice = state.mirrorChoice = null;
  await startCamera();
  if (next.label) toast(next.label);
});

function setMirrored(on) {
  state.mirrored = on;
  video.classList.toggle('mirrored', on);
  $('mirror-btn').setAttribute('aria-pressed', on);
}
$('mirror-btn').addEventListener('click', () => {
  state.mirrorChoice = !state.mirrored;
  setMirrored(state.mirrorChoice);
});

$('grid-btn').addEventListener('click', () => {
  const on = $('grid').hidden;
  $('grid').hidden = !on;
  $('grid-btn').setAttribute('aria-pressed', on);
});

/* ---------------- zoom ---------------- */

function setupZoom(track) {
  const range = track.getCapabilities?.().zoom;
  const input = $('zoom');
  state.hwZoom = !!range && range.max > range.min;
  state.zoom = 1;
  if (state.hwZoom) {
    input.min = range.min;
    input.max = Math.min(range.max, range.min * 10);
    input.step = range.step || 0.01;
    input.value = track.getSettings().zoom || range.min;
  } else {
    input.min = 1;
    input.max = 5;
    input.step = 0.01;
    input.value = 1;
  }
  showZoom(Number(input.value));
  if (state.zoomChoice !== null) setZoom(state.zoomChoice);
  sizeVideo();
}

function showZoom(value) { $('zoom-out').textContent = `${value.toFixed(1)}×`; }

function setZoom(value) {
  const input = $('zoom');
  input.value = Math.min(Number(input.max), Math.max(Number(input.min), value));
  const z = Number(input.value);
  state.zoomChoice = z;
  showZoom(z);
  if (state.hwZoom) {
    state.stream?.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {});
  } else {
    state.zoom = z;
    sizeVideo();
  }
}
$('zoom').addEventListener('input', (e) => setZoom(Number(e.target.value)));

// Pinch to zoom
const pointers = new Map();
let pinch = null;
const spread = () => {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
};
stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) pinch = { start: spread() || 1, zoom: Number($('zoom').value) };
});
stage.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && pointers.size === 2) setZoom(pinch.zoom * (spread() / pinch.start));
});
for (const type of ['pointerup', 'pointercancel']) {
  stage.addEventListener(type, (e) => { pointers.delete(e.pointerId); pinch = null; });
}

/* ---------------- overlay ---------------- */

function applyOverlay() {
  const value = Number($('opacity').value);
  $('opacity-out').textContent = `${value}%`;
  const isEdges = state.mode === 'edges';
  edges.hidden = !isEdges;
  overlay.hidden = isEdges;
  overlay.classList.toggle('difference', state.mode === 'difference');
  (isEdges ? edges : overlay).style.opacity = value / 100;
}

$('opacity').addEventListener('input', applyOverlay);

$('modes').addEventListener('click', (e) => {
  const button = e.target.closest('[data-mode]');
  if (!button) return;
  state.mode = button.dataset.mode;
  for (const b of $('modes').children) b.setAttribute('aria-pressed', b === button);
  // Each style reads best at a different strength.
  $('opacity').value = { blend: 50, edges: 90, difference: 100 }[state.mode];
  applyOverlay();
});
applyOverlay();

/* ---------------- capture ---------------- */

// Saves exactly what is framed: the part of the video inside the reference's frame.
function grabFrame() {
  const { videoWidth: vw, videoHeight: vh } = video;
  const aspect = state.ref.w / state.ref.h;
  let w = Math.min(vw, vh * aspect) / state.zoom;
  let h = w / aspect;
  const canvas = makeCanvas(Math.round(w), Math.round(h));
  const ctx = canvas.getContext('2d');
  if (state.mirrored) {
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
  return canvas;
}

$('shutter').addEventListener('click', async () => {
  if (!video.videoWidth) return;
  $('shutter').disabled = true;
  try {
    const canvas = grabFrame();
    const blob = await toBlob(canvas, 0.95);
    if (state.shot) URL.revokeObjectURL(state.shot.url);
    state.shot = { blob, url: URL.createObjectURL(blob), pair: null };
    $('now-img').src = state.shot.url;
    $('compare-range').value = 50;
    applyCompare();
    $('save').disabled = false;
    $('save-pair').disabled = true;
    go('result');
    // Built ahead of time: sharing must happen straight from the tap.
    const shot = state.shot;
    shot.pair = await sideBySide(canvas);
    if (state.shot === shot) $('save-pair').disabled = false;
  } catch (err) {
    toast(err.message || 'Could not take the photo');
    $('shutter').disabled = false;
  }
});

async function sideBySide(nowCanvas) {
  const then = await loadImage(state.refUrl);
  const { width: w, height: h } = nowCanvas;
  const gap = Math.max(4, Math.round(Math.max(w, h) / 200));
  const stacked = w > h;   // wide photos read better one above the other
  const out = makeCanvas(stacked ? w : w * 2 + gap, stacked ? h * 2 + gap : h);
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(then, 0, 0, w, h);
  ctx.drawImage(nowCanvas, stacked ? 0 : w + gap, stacked ? h + gap : 0);
  return toBlob(out);
}

/* ---------------- compare ---------------- */

// Wipe: "then" shows left of the divider. Fade: the slider cross-fades to "now".
function applyCompare() {
  const value = Number($('compare-range').value);
  const then = $('then-img');
  const wipe = state.compare === 'wipe';
  then.style.clipPath = wipe ? `inset(0 ${100 - value}% 0 0)` : 'none';
  then.style.opacity = wipe ? 1 : 1 - value / 100;
  $('divider').hidden = !wipe;
  $('divider').style.left = `${value}%`;
  document.querySelectorAll('#compare .tag').forEach((t) => { t.hidden = !wipe; });
}

$('compare-range').addEventListener('input', applyCompare);

$('compare-modes').addEventListener('click', (e) => {
  const button = e.target.closest('[data-compare]');
  if (!button) return;
  state.compare = button.dataset.compare;
  for (const b of $('compare-modes').children) b.setAttribute('aria-pressed', b === button);
  applyCompare();
});

function dragWipe(e) {
  if (state.compare !== 'wipe' || !e.buttons) return;
  const rect = $('compare').getBoundingClientRect();
  $('compare-range').value = ((e.clientX - rect.left) / rect.width) * 100;
  applyCompare();
}
$('compare').addEventListener('pointerdown', (e) => { $('compare').setPointerCapture(e.pointerId); dragWipe(e); });
$('compare').addEventListener('pointermove', dragWipe);

/* ---------------- save ---------------- */

// The share sheet is how a web app reaches the phone's photo library.
async function save(blob, name) {
  const file = new File([blob], name, { type: 'image/jpeg' });
  const touch = matchMedia('(pointer: coarse)').matches;
  if (touch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

$('save').addEventListener('click', () => state.shot && save(state.shot.blob, `repic-${stamp()}.jpg`));
$('save-pair').addEventListener('click', () => state.shot?.pair && save(state.shot.pair, `repic-then-now-${stamp()}.jpg`));

/* ---------------- misc ---------------- */

let toastTimer;
function toast(message, ms = 2200) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

let wakeLock = null;
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not essential */ }
}
function releaseWake() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

// Install
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install').hidden = false;
});
$('install').addEventListener('click', async () => {
  installPrompt?.prompt();
  installPrompt = null;
  $('install').hidden = true;
});
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
$('ios-hint').hidden = !(isIOS && !installed);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

history.replaceState({ screen: 'home' }, '');
renderRecents();
