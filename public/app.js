/* ASYNCTAS dashboard — vanilla JS, i18n + SVG icons (contract-aligned). */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const t = (key, vars) => (window.t ? window.t(key, vars) : key);
const icon = (name, size) => (window.icons && window.icons.icon ? window.icons.icon(name, size) : '');
const adminCrown = () => `<span class="admin-crown" title="${esc(t('admin.crownTitle'))}">${icon('crown', 14)}</span>`;
const getLanguage = () => (window.getLanguage ? window.getLanguage() : 'vi');
const setLanguage = lang => (window.setLanguage ? window.setLanguage(lang) : lang);

const state = {
  user: null,
  view: 'dashboard',
  shop: [],
  lbTab: 'coins',
  adminTab: 'overview',
  plugins: [],
  orders: [],
  skipLangRefresh: false,
  seller: { revenue: 'week', data: null, products: [] },
  userShop: { q: '', filter: 'recommended', page: 1, detail: null, reviewIntent: null },
  shopPolling: false,
  shopResumeChecked: false,
  chat: { contacts: [], contactsLoaded: false, contactsLoad: null, with: null, withAdmin: false, messages: [], poll: null, unread: 0, open: false },
  bug: { images: [], reports: [], loading: false },
  notepad: { items: [], editingId: null, loading: false },
  adminReviews: [],
  deviceCosts: { VM: 60, VSA: 150, VS: 100, UG: 490, UG2: 300 },
  googleReward: 2000,
};

let cloudStatusTimer = null;
let deviceIdCache = null;
let topupConfig = null;
let bankDeposit = null;
let currentTopupTab = 'card';

const DEVICE_LOGOS = {
  vmos: 'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcSnEz_zC4ZHJBI8GYKBKoLB4OArt8V9lVet6fX5Ndv83w&s=10',
  vsphone: 'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcT_g3u538-aiEWP_68-48toiD36I5eBqhVWVI6V0U0uww&s=10',
  ugphone: 'https://img.utdstc.com/icon/48f/fcd/48ffcdcfb167f38e517727e184da795d34418c94094af934298aacc64fceddb6:600',
  // Icon chính thức của https://www.beibeicloud.net/ (favicon trong head).
  bb: 'https://www.beibeicloud.net/assets/bbcloud.ico',
};

// Logo nhà cung cấp link (API cũng trả p.logo, dùng fallback nếu thiếu).
const LINK_PROVIDER_LOGOS = {
  link4m: 'https://www.google.com/s2/favicons?domain=link4m.com&sz=128',
  layma: 'https://layma.net/assets/favicon.ico',
  bbmkts: 'https://bbmkts.com/images/iconbb.png',
  '2ktraffic': 'https://www.google.com/s2/favicons?domain=2ktraffic.com&sz=128',
};

// ==================== HELPERS ====================
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Chỉ http/https/mailto — chặn javascript:/data: URL từ API.
function safeHttpUrl(url) {
  const u = String(url || '').trim();
  try {
    const parsed = new URL(u, window.location.origin);
    const p = parsed.protocol.toLowerCase();
    return (p === 'http:' || p === 'https:' || p === 'mailto:') ? u : '#';
  } catch (e) {
    return '#';
  }
}

// Data-URI an toàn cho <img>/<audio>/<video> chat attachment: mime image|audio|video/*,
// data phải là base64 hợp lệ và giới hạn ~5MB.
function safeDataUri(mime, data) {
  const m = String(mime || '').toLowerCase();
  if (!/^(image|audio|video)\/[a-z0-9.+-]{1,40}$/.test(m)) return null;
  const d = String(data || '');
  if (d.length > 7_000_000) return null;
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(d)) return null;
  return `data:${m};base64,${d.replace(/[\r\n]/g, '')}`;
}

/**
 * URL an toàn để nhúng vào style `background-image:url("...")`.
 * Chỉ http(s) và không có ký tự phá cú pháp CSS/attribute: esc() không đủ vì
 * trình duyệt decode entity trong attribute trước khi parse CSS.
 */
function cssUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  return /["'\\()<>\s]/.test(raw) ? '' : raw;
}

function num(value) { return Number(value || 0).toLocaleString('en-US'); }

/** Gán text an toàn: không throw nếu element đã bị i18n/CSS thay thế. */
function setText(sel, value, root = document) {
  const el = typeof sel === 'string' ? $(sel, root) : sel;
  if (el) el.textContent = value == null ? '' : String(value);
  return el;
}

function toast(message, type = 'ok') {
  const kind = type === 'error' || type === 'notice' ? type : 'ok';
  const el = document.createElement('div');
  el.className = `toast${kind === 'ok' ? '' : ' ' + kind}`;
  el.innerHTML = icon(kind === 'error' ? 'warning' : kind === 'notice' ? 'bell' : 'checkCircle', 15) + '<span></span>';
  const label = el.querySelector('span');
  if (label) setText(label, message);
  else setText(el, message);
  const host = $('#toasts') || document.body;
  if (host) host.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateX(30px)';
    el.style.transition = 'all .3s ease';
    setTimeout(() => el.remove(), 320);
  }, kind === 'notice' ? 6000 : 3200);
}

// ==================== ÂM THANH THÔNG BÁO ====================
let notifyAudioCtx = null;
function getNotifyAudioCtx() {
  try {
    if (!notifyAudioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      notifyAudioCtx = new AC();
    }
    if (notifyAudioCtx.state === 'suspended') notifyAudioCtx.resume().catch(() => {});
    return notifyAudioCtx;
  } catch (e) { return null; }
}

/** Tiếng "ting" ngắn, phát được sau lần user tương tác đầu tiên (autoplay policy). */
function playNotificationSound() {
  try {
    const ctx = getNotifyAudioCtx();
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    [880, 1174].forEach((freq, i) => {
      const at = now + i * 0.13;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.14, at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.13);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.15);
    });
  } catch (e) { /* trình duyệt có thể chặn audio: bỏ qua */ }
}

function unlockNotifyAudio() { getNotifyAudioCtx(); }
document.addEventListener('pointerdown', unlockNotifyAudio, { once: true });
document.addEventListener('keydown', unlockNotifyAudio, { once: true });

function getDeviceId() {
  if (deviceIdCache) return deviceIdCache;
  try { deviceIdCache = localStorage.getItem('asynctas_device_id') || ''; } catch (e) { deviceIdCache = ''; }
  if (!deviceIdCache) {
    deviceIdCache = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : `d-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try { localStorage.setItem('asynctas_device_id', deviceIdCache); } catch (e) { /* ignore */ }
  }
  return deviceIdCache;
}

/** Dấu vết trình duyệt ổn định để chống dùng cùng IP + browser cho nhiều tài khoản invite. */
function getBrowserFingerprint() {
  try {
    const cached = localStorage.getItem('asynctas_browser_fp');
    if (cached) return cached;
    const raw = [
      navigator.userAgent || '', navigator.language || '', (navigator.languages || []).join(','),
      `${screen.width}x${screen.height}`, String(screen.colorDepth || ''),
      String(new Date().getTimezoneOffset()), getDeviceId(),
    ].join('|');
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash ^= raw.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const fp = `fp-${(hash >>> 0).toString(36)}`;
    localStorage.setItem('asynctas_browser_fp', fp);
    return fp;
  } catch (e) { return `fp-${getDeviceId()}`; }
}

// ==================== ACAPCHA ====================
const acapchaState = { purpose: 'login', challenge: null, trace: [], selection: [], cursor: 4, drawing: false, done: false, verified: false, keyKid: '', clockSkew: 0 };
/** Proof HMAC ngắn hạn sau khi captcha đúng: giữ trong bộ nhớ, gửi qua header X-Captcha-Proof. */
let acapchaProof = '';
let acapchaProofAt = 0;
const ACAPCHA_PROOF_TTL_MS = 110 * 1000; // proof server sống 120s

/** Khoá thiết bị: cặp ECDSA P-256 nằm trong IndexedDB, private key không xuất được. */
const ACAPCHA_DB_NAME = 'acapcha-device';
const ACAPCHA_KEY_STORE = 'keys';
let acapchaKeyPromise = null;

function acapchaOpenKeyDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error('IndexedDB không khả dụng'));
    const req = indexedDB.open(ACAPCHA_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(ACAPCHA_KEY_STORE)) req.result.createObjectStore(ACAPCHA_KEY_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Không mở được IndexedDB'));
  });
}

async function acapchaIdbGet(key) {
  const db = await acapchaOpenKeyDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(ACAPCHA_KEY_STORE, 'readonly').objectStore(ACAPCHA_KEY_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
}

async function acapchaIdbPut(key, value) {
  const db = await acapchaOpenKeyDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(ACAPCHA_KEY_STORE, 'readwrite');
      tx.objectStore(ACAPCHA_KEY_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

/** Lấy (hoặc tạo) cặp khoá thiết bị; chỉ public key rời khỏi trình duyệt. */
function acapchaDeviceKeys() {
  if (!acapchaKeyPromise) {
    acapchaKeyPromise = (async () => {
      if (!window.crypto || !crypto.subtle) return null;
      const saved = await acapchaIdbGet('device');
      if (saved && saved.privateKey && saved.publicKey) return saved;
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      await acapchaIdbPut('device', pair);
      return pair;
    })().catch(() => null);
  }
  return acapchaKeyPromise;
}

/** Bản đồ dấu vết ổn định; server băm từng trường và chỉ so khớp tương đối. */
function acapchaFingerprint() {
  try {
    return {
      screen: `${screen.width}x${screen.height}x${screen.colorDepth || 0}`,
      timezone: `${Intl.DateTimeFormat().resolvedOptions().timeZone || ''}|${new Date().getTimezoneOffset()}`,
      language: navigator.language || '',
      cores: String(navigator.hardwareConcurrency || 0),
      memory: String(navigator.deviceMemory || 0),
      platform: navigator.platform || '',
    };
  } catch (e) { return {}; }
}

/** kid = base64url(sha256(JWK canonical)) — trùng keyIdFor phía server. */
async function acapchaLocalKid(pair) {
  if (!pair || !pair.publicKey || !crypto.subtle) return '';
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Gửi public key hiện tại lên server; rotate=true để thay khoá cũ đã mất private key. */
async function acapchaRegisterKey(pair, rotate) {
  if (!pair || !pair.publicKey) return '';
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const data = await api('/api/acapcha/register', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: getDeviceId(),
      publicKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
      fingerprint: acapchaFingerprint(),
      rotate: !!rotate,
    }),
  });
  const kid = (data && data.kid) || '';
  if (kid) {
    acapchaState.keyKid = kid;
    try { localStorage.setItem('asynctas_acapcha_kid', kid); } catch (e) { /* ignore */ }
  }
  return kid;
}

/** Khoá server không khớp khoá trong máy: đăng ký lại khoá hiện tại (rotate) rồi ký lại. */
async function acapchaRecoverKey() {
  try {
    const pair = await acapchaDeviceKeys();
    if (!pair) return false;
    acapchaState.keyKid = '';
    return !!(await acapchaRegisterKey(pair, true));
  } catch (e) { return false; }
}

/**
 * Đăng ký public key 1 lần / thiết bị. So kid của khoá đang có trong IndexedDB với
 * kid đã lưu: lệch nghĩa là private key cũ đã mất nên phải đăng ký lại (rotate),
 * nếu không server sẽ mãi báo "chữ ký không hợp lệ".
 */
async function ensureAcapchaKeyRegistered() {
  try {
    const pair = await acapchaDeviceKeys();
    if (!pair) return null;
    const localKid = await acapchaLocalKid(pair);
    if (!localKid) return null;
    let stored = '';
    try { stored = localStorage.getItem('asynctas_acapcha_kid') || ''; } catch (e) { /* ignore */ }
    if (stored ? stored === localKid : acapchaState.keyKid === localKid) {
      acapchaState.keyKid = localKid;
      return localKid;
    }
    return (await acapchaRegisterKey(pair, !!stored || !!acapchaState.keyKid)) || null;
  } catch (e) {
    // Thiết bị đã đăng ký khoá khác: ép rotate để không kẹt ở lỗi chữ ký.
    try {
      const pair = await acapchaDeviceKeys();
      if (pair) return (await acapchaRegisterKey(pair, true)) || null;
    } catch (err) { /* IndexedDB bị chặn: vẫn cho đăng nhập */ }
  }
  return null;
}

/** Ký `${token}.${nonce}.${ts}` bằng private key trong IndexedDB (nếu có nonce). */
async function acapchaSignedFields() {
  const fields = { captchaFingerprint: acapchaFingerprint() };
  const challenge = acapchaState.challenge;
  if (!challenge || !challenge.nonce) return fields;
  try {
    const pair = await acapchaDeviceKeys();
    if (!pair) return fields;
    const ts = Date.now() + (Number(acapchaState.clockSkew) || 0);
    const message = `${challenge.token}.${challenge.nonce}.${ts}`;
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(message),
    );
    const bytes = new Uint8Array(signature);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    fields.captchaTs = ts;
    fields.captchaSignature = btoa(binary);
  } catch (e) { /* không ký được thì để server quyết định theo trạng thái đăng ký */ }
  return fields;
}

/** Tên đang nhập trên form hiện tại, dùng cho rate limit theo username. */
function acapchaUsername(purpose) {
  const el = $(purpose === 'register' ? '#reg-username' : '#login-username');
  return el ? String(el.value || '').trim() : '';
}

function setAcapchaStatus(message, error = false) {
  const el = $('#acapcha-status');
  if (!el) return;
  setText(el, message);
  el.classList.toggle('error', error);
}

/** Ảnh 3 điểm do server vẽ và đặt làm background; canvas chỉ vẽ nét người dùng. */
function setAcapchaImage(image) {
  const board = $('#acapcha-board');
  if (!board) return;
  if (image) {
    board.style.backgroundImage = `url("${image}")`;
    board.style.backgroundSize = '100% 100%';
    board.style.backgroundRepeat = 'no-repeat';
  } else {
    board.style.backgroundImage = '';
  }
}

/** Kích thước board logic của challenge hiện tại (pick 300x240, trace/drag 300x120). */
function acapchaBoardSize() {
  const challenge = acapchaState.challenge || {};
  return { width: Number(challenge.width) || 300, height: Number(challenge.height) || 120 };
}

/** Vẽ nét kéo / overlay chọn ô, tự co theo kích thước thật của phần tử. */
function drawAcapcha() {
  const board = $('#acapcha-board');
  const canvas = $('#acapcha-canvas');
  if (!board || !canvas) return;
  const w = board.clientWidth;
  const h = board.clientHeight;
  // Khung còn ẩn (hoặc môi trường không đo được kích thước) thì chờ ResizeObserver.
  if (!w || !h) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const pw = Math.max(1, Math.round(w * dpr));
  const ph = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
  let ctx = null;
  try { ctx = canvas.getContext('2d'); } catch (e) { return; }
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const mode = acapchaState.challenge && acapchaState.challenge.mode;
  const size = acapchaBoardSize();
  if (mode === 'pick') {
    // Overlay các ô đã chọn + viền ô con trỏ bàn phím; ảnh lưới nằm ở background.
    const accent = (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '').trim() || '#39f58a';
    const cellW = w / 3;
    const cellH = h / 3;
    for (const index of acapchaState.selection) {
      const col = index % 3;
      const row = Math.floor(index / 3);
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.24;
      ctx.fillRect(col * cellW, row * cellH, cellW, cellH);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.strokeRect(col * cellW + 1, row * cellH + 1, cellW - 2, cellH - 2);
    }
    if (document.activeElement === board && Number.isInteger(acapchaState.cursor)) {
      const col = acapchaState.cursor % 3;
      const row = Math.floor(acapchaState.cursor / 3);
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(col * cellW + 3, row * cellH + 3, cellW - 6, cellH - 6);
      ctx.setLineDash([]);
    }
    return;
  }
  if (mode === 'drag') {
    // Vẽ "mảnh" đang kéo tại điểm cuối; lỗ nằm trong ảnh nền do server render.
    const last = acapchaState.trace[acapchaState.trace.length - 1];
    if (last) {
      const accent = (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '').trim() || '#39f58a';
      // Đặt trước khi dùng: trước đây `p` đọc `size` khi size chưa khai báo (TDZ).
      const piece = Math.max(14, Math.min(30, w / 10));
      const p = { x: (Number(last.x) / size.width) * w, y: (Number(last.y) / size.height) * h };
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(p.x - piece / 2, p.y - piece / 2, piece, piece, 6);
      else ctx.rect(p.x - piece / 2, p.y - piece / 2, piece, piece);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    return;
  }

  if (acapchaState.trace.length > 1) {
    const accent = (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '').trim() || '#39f58a';
    const toPx = point => ({ x: (Number(point.x) / size.width) * w, y: (Number(point.y) / size.height) * h });
    ctx.beginPath();
    acapchaState.trace.forEach((point, i) => {
      const p = toPx(point);
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    });
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(2, Math.min(4, w / 130));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.globalAlpha = 0.9;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
}

/** Giữ tên cũ để các chỗ gọi hiện tại không thay đổi contract. */
function renderAcapchaTargets() {
  drawAcapcha();
}

async function prepareAcapcha(purpose) {
  const box = $('#acapcha-box');
  acapchaState.purpose = purpose === 'register' ? 'register' : 'login';
  acapchaState.challenge = null;
  acapchaState.trace = [];
  acapchaState.selection = [];
  acapchaState.cursor = 4;
  acapchaState.drawing = false;
  acapchaState.done = false;
  acapchaState.verified = false;
  acapchaState.clockSkew = 0;
  renderAcapchaGate();
  updateAcapchaConfirm();
  // Popup chưa mở: chỉ reset trạng thái, đợi người dùng bấm ô "Tôi không phải là robot".
  if (!box || box.classList.contains('hidden')) {
    drawAcapcha();
    return;
  }
  setAcapchaImage('');
  setAcapchaStatus(t('acapcha.hint'));
  renderAcapchaTargets();
  await ensureAcapchaKeyRegistered();
  try {
    const data = await api('/api/acapcha/challenge', {
      method: 'POST',
      body: JSON.stringify({
        purpose: acapchaState.purpose,
        deviceId: getDeviceId(),
        username: acapchaUsername(acapchaState.purpose),
        mode: 'pick',
      }),
    });
    acapchaState.challenge = data;
    // Bù lệch đồng hồ client/server để chữ ký ts không bị từ chối oan.
    acapchaState.clockSkew = Number.isFinite(Number(data.serverNow)) ? Number(data.serverNow) - Date.now() : 0;
    const board = $('#acapcha-board');
    if (board) {
      // Board đổi tỉ lệ theo challenge (pick 300x240) thay vì hardcode 300x120.
      board.style.aspectRatio = `${Number(data.width) || 300} / ${Number(data.height) || 120}`;
      board.style.cursor = data.mode === 'pick' ? 'pointer' : 'crosshair';
    }
    setAcapchaImage(data.image || '');
    if (data.mode === 'pick') {
      const prompt = data.prompt || t('acapcha.pickHint');
      setAcapchaStatus(prompt);
      if (board) board.setAttribute('aria-label', `${prompt} - dùng phím mũi tên để di chuyển, Space hoặc Enter để chọn/bỏ chọn.`);
    } else if (data.mode === 'drag') {
      setAcapchaStatus('Kéo mảnh vuông vào đúng tâm vòng tròn.');
    }
    renderAcapchaTargets();
  } catch (e) { setAcapchaStatus(e.message || t('acapcha.error'), true); }
}

function acapchaPoint(event) {
  const board = $('#acapcha-board');
  if (!board) return null;
  const rect = board.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const touch = event.touches && event.touches[0];
  const clientX = event.clientX != null ? event.clientX : touch && touch.clientX;
  const clientY = event.clientY != null ? event.clientY : touch && touch.clientY;
  if (clientX == null || clientY == null) return null;
  const size = acapchaBoardSize();
  return {
    x: Math.max(0, Math.min(size.width, ((clientX - rect.left) / rect.width) * size.width)),
    y: Math.max(0, Math.min(size.height, ((clientY - rect.top) / rect.height) * size.height)),
    t: performance.now(),
  };
}

function appendAcapchaPoint(point) {
  if (!point) return;
  const last = acapchaState.trace[acapchaState.trace.length - 1];
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < 3) return;
  acapchaState.trace.push({
    x: Math.round(point.x * 10) / 10,
    y: Math.round(point.y * 10) / 10,
    t: Math.round(point.t),
  });
  drawAcapcha();
}

/** Client chỉ kiểm tra tối thiểu; server mới là nơi khớp đáp án. */
function acapchaComplete() {
  const mode = acapchaState.challenge && acapchaState.challenge.mode;
  // Mode pick: đã chọn ít nhất 1 ô là có thể gửi.
  if (mode === 'pick') return acapchaState.selection.length >= 1;
  const trace = acapchaState.trace;
  const drag = mode === 'drag';
  if (trace.length < (drag ? 10 : 14)) return false;
  let total = 0;
  for (let i = 1; i < trace.length; i++) {
    total += Math.hypot(trace[i].x - trace[i - 1].x, trace[i].y - trace[i - 1].y);
  }
  return drag ? total >= 60 : total >= 250;
}

async function acapchaPayload() {
  if (!acapchaState.done || !acapchaState.verified || !acapchaState.challenge) {
    toast(t('acapcha.required'), 'error');
    await openAcapchaPopup(acapchaState.purpose);
    return null;
  }
  return {
    captchaToken: acapchaState.challenge.token,
    deviceId: getDeviceId(),
    username: acapchaUsername(acapchaState.purpose),
    captchaTrace: acapchaState.trace,
    ...(acapchaState.challenge.mode === 'pick' ? { captchaSelection: acapchaState.selection } : {}),
    ...(await acapchaSignedFields()),
  };
}

/** Body để server kiểm chữ ký + đáp án của challenge hiện tại (dùng cho precheck). */
async function acapchaChallengeBody() {
  const challenge = acapchaState.challenge;
  if (!challenge) return null;
  return {
    captchaToken: challenge.token,
    purpose: acapchaState.purpose,
    deviceId: getDeviceId(),
    captchaTrace: acapchaState.trace,
    ...(challenge.mode === 'pick' ? { captchaSelection: acapchaState.selection } : {}),
    ...(await acapchaSignedFields()),
  };
}

/** Lỗi chữ ký (khoá cũ/mất private key) — cần đăng ký lại khoá rồi thử lại. */
function acapchaSignatureError(message) {
  return /chữ ký captcha/i.test(String(message || ''));
}

/** Lỗi cần thử thách mới (token hết hạn/đã tiêu/sai mục đích/không tồn tại). */
function acapchaNeedsNewChallenge(message) {
  const text = String(message || '');
  if (acapchaSignatureError(text)) return false;
  return /hết hạn|đã được sử dụng|không tồn tại|Sai mục đích|captcha không hợp lệ/i.test(text);
}

/**
 * Precheck có tự phục hồi 1 lần: server báo chữ ký sai nghĩa là khoá trên server khác
 * khoá trong máy -> đăng ký lại khoá hiện tại (rotate) rồi kiểm lại.
 */
async function acapchaPrecheck(body) {
  try {
    return await api('/api/acapcha/precheck', { method: 'POST', body: JSON.stringify(body) });
  } catch (err) {
    if (err.status !== 400 || !acapchaSignatureError(err.message)) throw err;
    if (!(await acapchaRecoverKey())) throw err;
    const retry = await acapchaChallengeBody();
    if (!retry) throw err;
    return await api('/api/acapcha/precheck', { method: 'POST', body: JSON.stringify(retry) });
  }
}

/** Di chuyển mảnh kéo bằng bàn phím, ghi trail nội suy như thao tác chuột. */
function acapchaKeyboardMove(dx, dy) {
  const last = acapchaState.trace[acapchaState.trace.length - 1];
  const from = last ? { x: last.x, y: last.y } : { x: 150, y: 60 };
  const to = {
    x: Math.max(0, Math.min(300, from.x + dx)),
    y: Math.max(0, Math.min(120, from.y + dy)),
  };
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (!distance) return;
  const steps = Math.max(1, Math.ceil(distance / 3));
  let time = last ? last.t : Math.round(performance.now());
  for (let i = 1; i <= steps; i++) {
    time += 30; // nhịp đều như kéo chuột; server vẫn kiểm tra hình dạng + điểm đích
    acapchaState.trace.push({
      x: Math.round((from.x + (to.x - from.x) * (i / steps)) * 10) / 10,
      y: Math.round((from.y + (to.y - from.y) * (i / steps)) * 10) / 10,
      t: time,
    });
  }
  drawAcapcha();
}

/** Chọn/bỏ chọn 1 ô (mode pick); đã chọn >= 1 ô thì coi là hoàn tất. */
function acapchaToggleCell(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= 9) return;
  const at = acapchaState.selection.indexOf(i);
  if (at >= 0) acapchaState.selection.splice(at, 1);
  else acapchaState.selection.push(i);
  acapchaState.done = false;
  const prompt = acapchaState.challenge && acapchaState.challenge.prompt;
  const count = acapchaState.selection.length;
  setAcapchaStatus(count ? t('acapcha.picked', { n: count }) : (prompt || t('acapcha.pickHint')));
  updateAcapchaConfirm();
  drawAcapcha();
}

/** Enter/Space: thả mảnh; giữ trail nếu chưa đủ dài để người dùng đi tiếp. */
function acapchaKeyboardDrop() {
  if (acapchaComplete()) {
    setAcapchaStatus(t('acapcha.ready'));
    updateAcapchaConfirm();
  } else {
    setAcapchaStatus('Kéo thêm một chút rồi nhấn Enter để thả.', true);
  }
}

function renderAcapchaGate() {
  const gate = $('#acapcha-gate');
  const btn = $('#acapcha-gate-btn');
  const label = $('#acapcha-gate-label');
  if (!gate || !btn) return;
  const verified = !!acapchaState.verified;
  gate.classList.toggle('is-verified', verified);
  btn.setAttribute('aria-pressed', verified ? 'true' : 'false');
  btn.disabled = verified;
  if (label) setText(label, t(verified ? 'acapcha.verified' : 'acapcha.notRobot'));
}

function updateAcapchaConfirm() {
  const btn = $('#acapcha-confirm');
  if (btn) btn.disabled = !acapchaComplete();
}

function bindAcapchaBoard() {
  const board = $('#acapcha-board');
  if (!board) return;
  // Trợ năng: board nhận focus, điều khiển nét vẽ bằng bàn phím như chuột.
  board.setAttribute('tabindex', '0');
  board.setAttribute('role', 'application');
  board.setAttribute('aria-label', 'Acapcha: dùng phím mũi tên để di chuyển nét vẽ (Shift để đi chậm), Enter hoặc Space để thả.');
  board.setAttribute('aria-describedby', 'acapcha-status');
  const statusEl = $('#acapcha-status');
  if (statusEl) statusEl.setAttribute('aria-live', 'polite');
  if (!document.getElementById('acapcha-a11y-style')) {
    const style = document.createElement('style');
    style.id = 'acapcha-a11y-style';
    style.textContent = '#acapcha-board:focus-visible { outline: 2px solid var(--accent, #39f58a); outline-offset: 2px; }';
    document.head.appendChild(style);
  }
  board.addEventListener('focus', () => {
    if (!acapchaState.challenge || acapchaState.done) return;
    if (acapchaState.challenge.mode === 'pick') {
      setAcapchaStatus(acapchaState.challenge.prompt || t('acapcha.pickHint'));
    } else {
      setAcapchaStatus('Dùng phím mũi tên để di chuyển (Shift để đi chậm), Enter hoặc Space để thả.');
    }
  });
  board.addEventListener('keydown', e => {
    if (!acapchaState.challenge) return;
    if (acapchaState.challenge.mode === 'pick') {
      // Lưới 3x3: mũi tên di chuyển (vòng), Space/Enter chọn/bỏ chọn ô.
      const cols = 3;
      const rows = 3;
      let cursor = Number.isInteger(acapchaState.cursor) ? acapchaState.cursor : 4;
      if (e.key === 'ArrowLeft') cursor = cursor % cols === 0 ? cursor + cols - 1 : cursor - 1;
      else if (e.key === 'ArrowRight') cursor = cursor % cols === cols - 1 ? cursor - cols + 1 : cursor + 1;
      else if (e.key === 'ArrowUp') cursor = cursor < cols ? cursor + (rows - 1) * cols : cursor - cols;
      else if (e.key === 'ArrowDown') cursor = cursor >= (rows - 1) * cols ? cursor % cols : cursor + cols;
      else if (e.key === ' ' || e.key === 'Enter' || e.key === 'Spacebar') {
        e.preventDefault();
        acapchaToggleCell(cursor);
        return;
      } else {
        return;
      }
      e.preventDefault();
      acapchaState.cursor = cursor;
      drawAcapcha();
      return;
    }
    if (acapchaState.done) return;
    const step = e.shiftKey ? 1 : 5;
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (moves[e.key]) {
      e.preventDefault();
      acapchaKeyboardMove(moves[e.key][0], moves[e.key][1]);
      return;
    }
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      acapchaKeyboardDrop();
    }
  });
  board.addEventListener('pointerdown', e => {
    if (!acapchaState.challenge) return;
    if (acapchaState.challenge.mode === 'pick') {
      // Click/tap: đổi trạng thái ô dưới con trỏ.
      const point = acapchaPoint(e);
      if (!point) return;
      const size = acapchaBoardSize();
      const col = Math.min(2, Math.max(0, Math.floor((point.x / size.width) * 3)));
      const row = Math.min(2, Math.max(0, Math.floor((point.y / size.height) * 3)));
      acapchaState.cursor = row * 3 + col;
      acapchaToggleCell(acapchaState.cursor);
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (acapchaState.done) return;
    acapchaState.drawing = true;
    acapchaState.trace = [];
    if (board.setPointerCapture) { try { board.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } }
    appendAcapchaPoint(acapchaPoint(e));
    if (e.cancelable) e.preventDefault();
  });
  board.addEventListener('pointermove', e => {
    if (acapchaState.challenge && acapchaState.challenge.mode === 'pick') return;
    if (!acapchaState.drawing) return;
    appendAcapchaPoint(acapchaPoint(e));
    if (e.cancelable) e.preventDefault();
  });
  const finish = e => {
    if (acapchaState.challenge && acapchaState.challenge.mode === 'pick') return;
    if (!acapchaState.drawing) return;
    acapchaState.drawing = false;
    if (acapchaComplete()) {
      setAcapchaStatus(t('acapcha.ready'));
      updateAcapchaConfirm();
    } else {
      acapchaState.trace = [];
      renderAcapchaTargets();
      setAcapchaStatus(t('acapcha.retry'), true);
    }
    if (e && e.cancelable) e.preventDefault();
  };
  board.addEventListener('pointerup', finish);
  board.addEventListener('pointercancel', finish);
  board.addEventListener('touchmove', e => { if (acapchaState.drawing && e.cancelable) e.preventDefault(); }, { passive: false });
  $('#acapcha-refresh')?.addEventListener('click', () => prepareAcapcha(acapchaState.purpose));
  $('#acapcha-close')?.addEventListener('click', closeAcapchaPopup);
  $('#acapcha-confirm')?.addEventListener('click', async () => {
    if (!acapchaComplete()) {
      setAcapchaStatus(t('acapcha.retry'), true);
      return;
    }
    const btn = $('#acapcha-confirm');
    if (btn) btn.disabled = true;
    setAcapchaStatus(t('acapcha.checking'));
    // Xác minh ngay với server (chữ ký thiết bị + đáp án) nhưng KHÔNG tiêu token:
    // lỗi hiện tại chỗ thay vì chỉ lộ ra lúc submit form.
    const body = await acapchaChallengeBody();
    if (!body) {
      if (btn) btn.disabled = false;
      setAcapchaStatus(t('acapcha.retry'), true);
      return;
    }
    try {
      await acapchaPrecheck(body);
    } catch (err) {
      const msg = err.message || t('acapcha.retry');
      // Token chết (hết hạn / đã tiêu / sai mục đích) mới cần thử thách mới; các lỗi khác
      // (sai ô, chữ ký) giữ nguyên ảnh để người dùng sửa lựa chọn và đọc được thông báo.
      if (acapchaNeedsNewChallenge(msg)) {
        await prepareAcapcha(acapchaState.purpose);
      } else {
        acapchaState.selection = [];
        drawAcapcha();
        updateAcapchaConfirm();
      }
      setAcapchaStatus(msg, true);
      return;
    }
    acapchaState.done = true;
    acapchaState.verified = true;
    renderAcapchaGate();
    closeAcapchaPopup();
    toast(t('acapcha.done'));
  });
  $('#acapcha-gate-btn')?.addEventListener('click', () => {
    if (acapchaState.verified) return;
    openAcapchaPopup(acapchaState.purpose);
  });
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => drawAcapcha()).observe(board);
  } else {
    window.addEventListener('resize', drawAcapcha);
  }
  drawAcapcha();
}
bindAcapchaBoard();

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-Device-ID': getDeviceId(),
      ...(options.headers || {}),
      ...(acapchaProof && Date.now() - acapchaProofAt < ACAPCHA_PROOF_TTL_MS ? { 'X-Captcha-Proof': acapchaProof } : {}),
    },
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  // Auth trả proof mới sau khi captcha đúng -> giữ lại cho các thao tác nhạy cảm.
  if (data && data.captchaProof) { acapchaProof = data.captchaProof; acapchaProofAt = Date.now(); }
  // Proof dùng 1 lần: server báo đã tiêu thụ thì xoá khỏi bộ nhớ.
  if (res.headers.get('x-captcha-proof-consumed') === '1') acapchaProof = '';
  // Proof hết hạn/sai: xoá để không gửi lại ở mọi request.
  if (res.headers.get('x-captcha-proof-invalid') === '1') acapchaProof = '';
  if (!res.ok) {
    const err = new Error((data && data.error) || `${t('common.error')} ${res.status}`);
    err.data = data || {};
    err.status = res.status;
    if (data && data.captchaProofRequired) acapchaProof = '';
    if (data && data.accountLocked) showAccountLock({ locked: true, until: data.until, reason: data.reason });
    throw err;
  }
  return data;
}

function isAuthError(err) {
  return err && (err.status === 401 || /đăng nhập|login|unauthorized/i.test(err.message || ''));
}

function renderIcons(root = document) {
  $$('[data-icon]', root).forEach(el => {
    const size = Number(el.dataset.size) || 18;
    el.innerHTML = icon(el.dataset.icon, size);
    el.removeAttribute('data-icon');
  });
}

function renderProviderLogos(root = document) {
  $$('[data-provider-logo]', root).forEach(el => {
    if (el.querySelector('.provider-logo')) return;
    const src = DEVICE_LOGOS[el.dataset.providerLogo];
    if (src) {
      const img = document.createElement('img');
      img.className = 'provider-logo';
      img.src = src;
      img.alt = '';
      img.loading = 'lazy';
      // Ảnh logo lỗi thì fallback icon cloud như trước.
      img.onerror = () => {
        const fallback = document.createElement('span');
        fallback.className = 'provider-logo provider-logo-icon';
        fallback.innerHTML = icon('cloud', 16);
        img.replaceWith(fallback);
      };
      el.insertBefore(img, el.firstChild);
      return;
    }
    // Chưa có logo chính thức (vd BBCloud): dùng icon cloud có sẵn trong icons.js.
    const span = document.createElement('span');
    span.className = 'provider-logo provider-logo-icon';
    span.innerHTML = icon('cloud', 16);
    el.insertBefore(span, el.firstChild);
  });
}

/**
 * Huy hiệu cạnh tên user (admin / topup tier / top1 coin / top1 link).
 * Server là nguồn sự thật: client chỉ đọc metadata { type, tier, color, label, crown }.
 * Loại/tier/màu được lọc qua BadgeUtils trước khi ghép vào class/style.
 */
function userBadgeHtml(user) {
  const badge = user && user.badge;
  const utils = window.BadgeUtils;
  const type = utils ? utils.badgeType(badge) : '';
  if (!type) return '';
  const color = (utils && utils.safeColor(badge.color)) || '#ffc107';
  const iconName = type === 'admin' ? 'admin' : type === 'link_top1' ? 'leaderboard' : 'coin';
  const crown = type === 'admin' || type === 'coin_top1' || type === 'link_top1' || !!badge.crown;
  return `<span class="user-badge ${utils.badgeClass(badge)}${crown ? ' crowned' : ''}" title="${esc(badge.label || '')}" style="--badge-color:${esc(color)}">${icon(iconName, 12)}${crown ? `<span class="user-badge-crown">${icon('star-filled', 8)}</span>` : ''}</span>`;
}

function labelButton(btn, key, vars) {
  if (!btn) return;
  // Không bao giờ gán data-i18n vào thẻ chứa icon: applyTranslations() dùng
  // textContent và sẽ xoá mất các span icon bên trong.
  btn.removeAttribute('data-i18n');
  let label = btn.querySelector('[data-i18n], span:last-child');
  if (!label || label === btn) {
    label = document.createElement('span');
    btn.appendChild(label);
  }
  setText(label, t(key, vars));
  label.setAttribute('data-i18n', key);
}

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (err) { /* ignore */ }
    ta.remove();
  }
  if (btn) {
    const old = btn.textContent;
    setText(btn, t('auth.copied'));
    setTimeout(() => setText(btn, old), 1500);
  }
  toast(t('auth.copyDone'));
}

function openModal({ title, body, actions, className }) {
  const root = $('#modal-root');
  root.classList.remove('hidden');
  root.innerHTML = '';
  const modal = document.createElement('div');
  modal.className = `modal${className ? ' ' + className : ''}`;
  const h = document.createElement('h3');
  setText(h, title);
  modal.appendChild(h);
  const bodyEl = document.createElement('div');
  if (typeof body === 'string') bodyEl.innerHTML = body;
  else if (body) bodyEl.appendChild(body);
  modal.appendChild(bodyEl);
  const actionsEl = document.createElement('div');
  actionsEl.className = 'modal-actions';
  (actions || []).forEach(action => {
    const btn = document.createElement('button');
    btn.className = `btn ${action.className || 'btn-soft'}`;
    setText(btn, action.label);
    btn.onclick = () => action.onClick ? action.onClick(btn) : closeModal();
    actionsEl.appendChild(btn);
  });
  modal.appendChild(actionsEl);
  root.appendChild(modal);
  renderIcons(modal);
  root.onclick = e => { if (e.target === root) closeModal(); };
}

function closeModal() {
  const root = $('#modal-root');
  root.classList.add('hidden');
  root.innerHTML = '';
}

function priceLabel(price, currency, priceText) {
  const cur = String(currency || '').toLowerCase();
  const text = String(priceText == null ? '' : priceText);
  if (cur === 'acoin' || text.trim().charAt(0) === '$') {
    const value = text.trim().charAt(0) === '$' ? text.trim() : `$${num(price)}`;
    return `${value} ACOIN`;
  }
  return `${num(price)} ${t('topbar.coinShort')}`;
}

function statusLabel(status) {
  const key = ({
    pending: 'userShop.pending', completed: 'orders.completed', complete: 'orders.completed',
    complaint: 'orders.complain', complained: 'orders.complain', appealed: 'userShop.appealed',
    approved: 'userShop.approved', rejected: 'userShop.rejected', returned: 'orders.return',
    active: 'seller.status.active', suspended: 'seller.status.suspended', none: 'seller.status.none',
  })[String(status || '').toLowerCase()];
  return key ? t(key) : (status || '—');
}

function renderStars(value, appealed = false) {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  let out = '<span class="stars' + (appealed ? ' appealed' : '') + '">';
  for (let i = 1; i <= 5; i++) out += icon(i <= n ? 'star-filled' : 'star', 14);
  return out + '</span>';
}

// ==================== AUTH ====================
/**
 * Hiện captcha và tự tải challenge cho tab đang mở (login/register/token đều cần
 * captcha khi gửi form). Trước đây box có class 'hidden' từ HTML nên prepareAcapcha
 * return sớm ở lần tải đầu / sau logout, chỉ chạy khi bấm tab.
 */
function getRandomViewportPos(minX, minY, maxWidth, maxHeight) {
  const vw = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0, 1);
  const vh = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0, 1);
  // Kẹp trong màn hình: không bao giờ bị cắt ra ngoài viền.
  const maxX = Math.max(minX, vw - maxWidth - minX);
  const maxY = Math.max(minY, vh - maxHeight - minY);
  const x = Math.round(minX + Math.random() * (maxX - minX));
  const y = Math.round(minY + Math.random() * (maxY - minY));
  return { x, y };
}

/** Giữ popup nằm trọn trong màn hình sau khi nội dung đổi kích thước. */
function clampAcapchaPopup() {
  const box = $('#acapcha-box');
  if (!box || box.classList.contains('hidden')) return;
  const pad = 14;
  const vw = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0, 1);
  const vh = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0, 1);
  const w = box.offsetWidth || 340;
  const h = box.offsetHeight || 360;
  const left = Math.max(pad, Math.min(parseFloat(box.style.left) || pad, Math.max(pad, vw - w - pad)));
  const top = Math.max(pad, Math.min(parseFloat(box.style.top) || pad, Math.max(pad, vh - h - pad)));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

async function openAcapchaPopup(purpose) {
  const box = $('#acapcha-box');
  if (!box) return;
  // Hiện rồi đo kích thước thật (vẫn ẩn mắt) để đặt vị trí ngẫu nhiên không bị cắt.
  box.style.visibility = 'hidden';
  box.classList.remove('hidden');
  const pos = getRandomViewportPos(14, 14, box.offsetWidth || 340, box.offsetHeight || 380);
  box.style.left = `${pos.x}px`;
  box.style.top = `${pos.y}px`;
  box.style.visibility = '';
  await prepareAcapcha(purpose);
  clampAcapchaPopup();
}

function closeAcapchaPopup() {
  const box = $('#acapcha-box');
  if (box) box.classList.add('hidden');
}

function syncAcapchaForTab(name) {
  // Đổi tab: đóng popup, huỷ xác minh cũ; người dùng bấm ô "Tôi không phải là robot" để mở lại.
  closeAcapchaPopup();
  acapchaState.purpose = name === 'register' ? 'register' : 'login';
  acapchaState.challenge = null;
  acapchaState.trace = [];
  acapchaState.selection = [];
  acapchaState.done = false;
  acapchaState.verified = false;
  renderAcapchaGate();
  updateAcapchaConfirm();
  drawAcapcha();
}

function showAuth() {
  $('#auth-screen').classList.remove('hidden');
  $('#app').classList.add('hidden');
  // Hết giai đoạn khôi phục phiên -> hiện form đăng nhập thật.
  $('#session-restore')?.classList.add('hidden');
  $('#auth-main')?.classList.remove('hidden');
  closeChatPanel();
  closeSidebar();
  const active = $('.auth-tab.active');
  syncAcapchaForTab(active && active.dataset.tab ? active.dataset.tab : 'login');
}

function showSessionRestore(message, hint) {
  $('#auth-screen').classList.remove('hidden');
  $('#app').classList.add('hidden');
  $('#auth-main')?.classList.add('hidden');
  const box = $('#session-restore');
  if (box) box.classList.remove('hidden');
  const title = box?.querySelector('.session-restore-title');
  const desc = box?.querySelector('p');
  if (title && message) title.textContent = message;
  if (desc && hint) desc.textContent = hint;
}

function showApp() {
  $('#auth-screen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderIcons(document);
  // Logo provider trong Buy Device/Mua nhanh: hàm có sẵn nhưng trước đây không được gọi.
  renderProviderLogos(document);
}

$$('.auth-tab').forEach(tab => tab.addEventListener('click', () => {
  $$('.auth-tab').forEach(x => x.classList.remove('active'));
  tab.classList.add('active');
  const name = tab.dataset.tab;
  $('#login-form').classList.toggle('hidden', name !== 'login');
  $('#register-form').classList.toggle('hidden', name !== 'register');
  $('#token-form').classList.toggle('hidden', name !== 'token');
  syncAcapchaForTab(name);
}));

function showAuthTwofaField(which, show) {
  const field = which === 'login' ? $('#login-2fa-field') : $('#token-2fa-field');
  const input = which === 'login' ? $('#login-code') : $('#token-code');
  field?.classList.toggle('hidden', !show);
  if (show) input?.focus();
}

function showAuthPinField(which, show) {
  const field = which === 'login' ? $('#login-pin-field') : $('#token-pin-field');
  const input = which === 'login' ? $('#login-pin') : $('#token-pin');
  field?.classList.toggle('hidden', !show);
  if (show) input?.focus();
}

$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const password = $('#login-password').value;
  const code = $('#login-code').value.trim();
  const pin = $('#login-pin').value;
  const captcha = await acapchaPayload();
  if (!captcha) return;
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('#login-username').value, password, code, pin, ...captcha }),
    });
    showAuthTwofaField('login', false);
    showAuthPinField('login', false);
    await enterApp(data.user);
  } catch (err) {
    if (err.data && err.data.requiresTwoFactor) {
      if (err.data.requiresPin) showAuthPinField('login', true);
      else showAuthTwofaField('login', true);
      toast(err.message || t('auth.twofaRequired'), 'error');
    } else if (err.data && err.data.requiresUsernameChange) promptUsernameChange(err.data, { password, code, pin });
    else toast(err.message, 'error');
    // Captcha đã bị tiêu thụ ở mọi lần gửi -> luôn lấy challenge mới sau thất bại.
    await prepareAcapcha('login');
  }
});

$('#token-form').addEventListener('submit', async e => {
  e.preventDefault();
  const token = $('#token-login-token').value.trim();
  const code = $('#token-code').value.trim();
  const pin = $('#token-pin').value;
  const captcha = await acapchaPayload();
  if (!captcha) return;
  try {
    const data = await api('/api/auth/discord-token', { method: 'POST', body: JSON.stringify({ token, code, pin, ...captcha }) });
    showAuthTwofaField('token', false);
    showAuthPinField('token', false);
    await enterApp(data.user);
  } catch (err) {
    if (err.data && err.data.requiresTwoFactor) {
      if (err.data.requiresPin) showAuthPinField('token', true);
      else showAuthTwofaField('token', true);
      toast(err.message || t('auth.twofaRequired'), 'error');
    } else if (err.data && err.data.requiresUsernameChange) promptUsernameChange({ ...err.data, token }, { code, pin });
    else toast(err.message, 'error');
    await prepareAcapcha('login');
  }
});

function promptUsernameChange(info, credentials) {
  const wrap = document.createElement('div');
  const isToken = Boolean(info.token);
  const passwordField = isToken
    ? `<p class="muted">${esc(t('auth.tokenRenameInfo'))}</p>`
    : `<label>${esc(t('auth.currentPassword'))}<input id="rename-password" type="password" value="${esc(credentials.password || '')}" /></label>`;
  const twofaField = info.twofaEnabled
    ? `<label>${esc(t('auth.twofaCode'))}<input data-twofa-code inputmode="numeric" maxlength="6" placeholder="${esc(t('auth.twofaPlaceholder'))}" /></label>`
    : '';
  const pinField = info.pinEnabled
    ? `<label>${esc(t('auth.pin'))}<input data-pin autocomplete="off" placeholder="${esc(t('auth.pinPlaceholder'))}" /></label>`
    : '';
  wrap.innerHTML = `
    <p class="muted">${esc(t('auth.renameDesc', { name: info.currentUsername }))}</p>
    ${passwordField}
    ${twofaField}
    ${pinField}
    <label>${esc(t('auth.newUsername'))}<input id="rename-username" data-i18n-placeholder="auth.newUsernamePlaceholder" placeholder="${esc(t('auth.newUsernamePlaceholder'))}" /></label>`;
  openModal({
    title: t('auth.renameTitle'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('auth.renameAction'), className: 'btn-primary', onClick: async btn => {
          const newUsername = wrap.querySelector('#rename-username').value.trim();
          if (!/^[a-zA-Z0-9_]{3,24}$/.test(newUsername) || !/[A-Za-z]/.test(newUsername)) {
            toast(t('auth.renameInvalid'), 'error');
            return;
          }
          btn.disabled = true;
          try {
            const data = await api('/api/auth/claim-username', {
              method: 'POST',
              body: JSON.stringify({
                currentUsername: info.currentUsername,
                newUsername,
                password: isToken ? '' : (wrap.querySelector('#rename-password')?.value || ''),
                token: isToken ? info.token : '',
                code: info.twofaEnabled ? (wrap.querySelector('[data-twofa-code]')?.value || '') : (credentials.code || ''),
                pin: info.pinEnabled ? (wrap.querySelector('[data-pin]')?.value || '') : (credentials.pin || ''),
              }),
            });
            closeModal();
            toast(t('auth.renameSuccess'));
            await enterApp(data.user);
          } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
          }
        },
      },
    ],
  });
  $('#modal-root').onclick = null;
}

/** Popup 1 lần sau đăng ký: nhắc liên kết Discord / bật 2FA để khôi phục được mật khẩu. */
function maybeShowWelcomePopup(user) {
  if (!user || !user.id) return;
  const key = `asynctas_welcome_${user.id}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch (e) { /* chế độ riêng tư: vẫn hiện 1 lần trong phiên */ }
  const body = document.createElement('div');
  body.innerHTML = `<p class="muted">${esc(t('auth.welcomeAdvice'))}</p><p class="muted">${t('auth.welcomeWebNote')}</p>`;
  openModal({
    title: t('auth.welcomeTitle'),
    body,
    actions: [
      { label: t('auth.welcomeLater'), className: 'btn-ghost', onClick: closeModal },
      { label: t('auth.welcomeLinkDiscord'), className: 'btn-soft', onClick: () => { closeModal(); switchView('profile'); } },
      {
        label: t('auth.welcomeEnable2fa'), className: 'btn-primary',
        onClick: () => { closeModal(); switchView('profile'); setTimeout(() => $('#twofa-toggle-btn')?.focus(), 50); },
      },
    ],
  });
}

$('#register-form').addEventListener('submit', async e => {
  e.preventDefault();
  const captcha = await acapchaPayload();
  if (!captcha) return;
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#reg-username').value,
        password: $('#reg-password').value,
        deviceId: getDeviceId(),
        fingerprint: getBrowserFingerprint(),
        inviteCode: $('#reg-invite-code').value.trim(),
        ...captcha,
      }),
    });
    toast(t('auth.registerSuccess'));
    await enterApp(data.user);
    maybeShowWelcomePopup(data.user);
  } catch (err) {
    toast(err.message, 'error');
    await prepareAcapcha('register');
  }
});

// ==================== QUÊN MẬT KHẨU / OAUTH DISCORD ====================
$('#forgot-link')?.addEventListener('click', () => {
  $('#forgot-box')?.classList.toggle('hidden');
});

function showForgotResult(message, error = false) {
  const box = $('#forgot-result');
  if (!box) return;
  box.className = `result-box${error ? ' error' : ''}`;
  setText(box, message);
  box.classList.remove('hidden');
}

async function sendForgotCode(resend) {
  const username = String($('#forgot-username')?.value || '').trim();
  if (!username) return showForgotResult(t('auth.forgotUsernameRequired'), true);
  try {
    const data = await api(resend ? '/api/auth/forgot/resend' : '/api/auth/forgot', {
      method: 'POST', body: JSON.stringify({ username }),
    });
    $('#forgot-step2')?.classList.remove('hidden');
    $('#forgot-pin-field')?.classList.toggle('hidden', !data.pinRequired);
    showForgotResult(data.message || t('auth.forgotSent'));
  } catch (err) { showForgotResult(err.message, true); }
}
$('#forgot-send')?.addEventListener('click', () => sendForgotCode(false));
$('#forgot-resend')?.addEventListener('click', () => sendForgotCode(true));

$('#forgot-verify')?.addEventListener('click', async () => {
  const username = String($('#forgot-username')?.value || '').trim();
  try {
    await api('/api/auth/forgot/verify', {
      method: 'POST',
      body: JSON.stringify({
        username,
        code: String($('#forgot-code')?.value || '').trim(),
        pin: String($('#forgot-pin')?.value || ''),
        newPassword: String($('#forgot-password')?.value || ''),
      }),
    });
    showForgotResult(t('auth.forgotDone'));
    $('#forgot-box')?.classList.add('hidden');
    if ($('#forgot-code')) $('#forgot-code').value = '';
    if ($('#forgot-pin')) $('#forgot-pin').value = '';
    if ($('#forgot-password')) $('#forgot-password').value = '';
    if ($('#login-username')) $('#login-username').value = username;
    $('#login-password')?.focus();
  } catch (err) { showForgotResult(err.message, true); }
});

// Nút "Đăng nhập bằng Discord" / "Google" là button thật: chuyển hướng sang route OAuth.
$('#discord-login-btn')?.addEventListener('click', () => { location.href = '/api/auth/discord'; });

// ── Google Identity Services (GIS) ──
async function onGisCredential(response) {
  const credential = response && response.credential;
  if (!credential) { toast(t('auth.googleError'), 'error'); return; }
  try {
    const data = await api('/api/auth/google/gis', {
      method: 'POST',
      body: JSON.stringify({ credential }),
    });
    if (data.twofa) { promptOauthTwofa(data.ticket, 'google'); return; }
    await enterApp(data.user);
  } catch (err) {
    const message = err?.body?.error || err?.message || t('auth.googleError');
    toast(message, 'error');
    const box = $('#google-auth-error');
    if (box) {
      box.textContent = `${message} ${t('auth.googleRetryHint')}`;
      box.classList.remove('hidden');
    }
  }
}

function initGoogleGis(clientId) {
  const box = $('#g-signin-button');
  if (!box) return;
  const render = () => {
    if (window.google?.accounts?.id) {
      window.google.accounts.id.initialize({ client_id: clientId, callback: onGisCredential });
      window.google.accounts.id.renderButton(box, { theme: 'outline', size: 'large', width: 320 });
      box.classList.remove('hidden');
    } else {
      setTimeout(render, 250);
    }
  };
  render();
}

// Nút chỉ hiện khi server cấu hình đủ env OAuth.
(async () => {
  try {
    const options = await api('/api/auth/options');
    $('#discord-login-btn')?.classList.toggle('hidden', !options.discord);
    $('#g-signin-button')?.classList.toggle('hidden', !options.google);
    if (options.google && options.googleClientId) initGoogleGis(options.googleClientId);
  } catch (e) { /* route chưa sẵn: giữ ẩn */ }
  const params = new URLSearchParams(location.search);
  if (params.get('discord') === 'error') {
    // Toast dễ trôi mất: hiện thêm banner ngay trong form đăng nhập kèm gợi ý thử lại.
    const message = `${t('auth.discordError')} ${t('auth.discordRetryHint')}`;
    toast(message, 'error');
    const box = $('#discord-auth-error');
    if (box) {
      setText(box, message);
      box.classList.remove('hidden');
    }
  } else if (params.get('discord') === '2fa' && params.get('ticket')) {
    promptOauthTwofa(params.get('ticket'), 'discord');
  } else if (params.get('google') === 'error') {
    const message = `${t('auth.googleError')} ${t('auth.googleRetryHint')}`;
    toast(message, 'error');
    const box = $('#google-auth-error');
    if (box) {
      setText(box, message);
      box.classList.remove('hidden');
    }
  } else if (params.get('google') === '2fa' && params.get('ticket')) {
    promptOauthTwofa(params.get('ticket'), 'google');
  }
})();

/** OAuth xong nhưng tài khoản có 2FA/PIN: nhập mã trước khi mở phiên. */
function promptOauthTwofa(ticket, provider = 'discord') {
  const withLabel = (key) => t(`auth.${provider === 'google' ? 'google' : 'discord'}2fa${key}`);
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="muted">${esc(withLabel('Desc'))}</p>
    <label>${esc(t('auth.twofaCode'))}<input data-twofa-code inputmode="numeric" maxlength="6" placeholder="${esc(t('auth.twofaPlaceholder'))}" /></label>
    <label>${esc(t('auth.pin'))}<input data-pin autocomplete="off" placeholder="${esc(t('auth.pinPlaceholder'))}" /></label>`;
  openModal({
    title: withLabel('Title'),
    body: wrap,
    actions: [
      {
        label: t('auth.cancel'), className: 'btn-ghost', onClick: () => {
          closeModal();
          history.replaceState(null, '', location.pathname);
        },
      },
      {
        label: t('auth.login'), className: 'btn-primary', onClick: async btn => {
          btn.disabled = true;
          try {
            const data = await api(`/api/auth/${provider}/2fa`, {
              method: 'POST',
              body: JSON.stringify({
                ticket,
                code: wrap.querySelector('[data-twofa-code]')?.value || '',
                pin: wrap.querySelector('[data-pin]')?.value || '',
              }),
            });
            closeModal();
            history.replaceState(null, '', location.pathname);
            await enterApp(data.user);
          } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
          }
        },
      },
    ],
  });
}

// Link mời dạng /?invite=MW-XXXXXXXX điền sẵn vào form đăng ký.
const inviteParam = new URLSearchParams(location.search).get('invite');
if (inviteParam && $('#reg-invite-code')) $('#reg-invite-code').value = inviteParam.toUpperCase();

function logout() {
  stopChatPolling();
  closeAvatarMenu();
  closeChatPanel();
  api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  state.user = null;
  state.orders = [];
  showAuth();
}

$('#logout-btn').addEventListener('click', logout);
$('#avatar-logout').addEventListener('click', logout);

async function enterApp(user) {
  state.user = user;
  showApp();
  syncLanguageFromUser(user && user.language);
  applyUser();
  switchView('dashboard');
  refreshDashboard();
}

// ==================== THEME / LANGUAGE / USER ====================
function lowPerformanceEnabled() {
  return document.documentElement.dataset.performance === 'low';
}

function syncPerformanceControl() {
  const enabled = lowPerformanceEnabled();
  const toggle = $('#low-performance-toggle');
  if (toggle) toggle.checked = enabled;
  const label = $('#performance-current');
  if (label) setText(label, t(enabled ? 'profile.performanceOn' : 'profile.performanceOff'));
}

function applyPerformanceMode(enabled) {
  const value = !!enabled;
  document.documentElement.dataset.performance = value ? 'low' : 'normal';
  try { localStorage.setItem('asynctas_low_performance', value ? '1' : '0'); } catch (e) { /* ignore */ }
  syncPerformanceControl();
  if (typeof restartRoutinePolling === 'function') restartRoutinePolling();
  if (state.view === 'cloudstatus' || state.view === 'buydevice') startCloudStatusPolling();
}

function applyTheme(theme) {
  const value = theme === 'classic' ? 'classic' : 'bubble';
  document.documentElement.dataset.theme = value;
  try { localStorage.setItem('asynctas_theme', value); } catch (e) { /* ignore */ }
  $$('[data-theme-choice]').forEach(b => b.classList.toggle('active', b.dataset.themeChoice === value));
  const label = $('#theme-current');
  if (label) setText(label, value === 'bubble' ? 'Bubble' : 'Classic');
}

function applyBackground(url) {
  const value = url ? `url("${String(url).replace(/"/g, '%22').replace(/\n/g, '')}")` : 'none';
  document.documentElement.style.setProperty('--wallpaper', value);
  try { localStorage.setItem('asynctas_background', String(url || '')); } catch (e) { /* ignore */ }
}

async function loadPublicBackground() {
  try {
    const data = await api('/api/background');
    if (data && typeof data.url === 'string') applyBackground(data.url);
  } catch (e) { /* keep the bundled wallpaper */ }
}

function updateLanguageChrome() {
  setText('#lang-label', getLanguage() === 'en' ? 'EN' : 'VI');
  document.documentElement.lang = getLanguage();
  $$('[data-language-choice]').forEach(b => b.classList.toggle('active', b.dataset.languageChoice === getLanguage()));
}

function syncLanguageFromUser(lang) {
  const next = String(lang || '').toLowerCase().indexOf('en') === 0 ? 'en' : 'vi';
  if (next === getLanguage()) { updateLanguageChrome(); return; }
  state.skipLangRefresh = true;
  setLanguage(next);
  state.skipLangRefresh = false;
  updateLanguageChrome();
}

async function changeLanguage(lang) {
  const next = String(lang || '').toLowerCase().indexOf('en') === 0 ? 'en' : 'vi';
  setLanguage(next);
  updateLanguageChrome();
  try {
    const data = await api('/api/profile/language', { method: 'POST', body: JSON.stringify({ language: next }) });
    if (state.user) state.user.language = data.language || next;
    toast(t('profile.languageSaved', { language: next === 'vi' ? 'Tiếng Việt' : 'English' }));
  } catch (err) { toast(err.message, 'error'); }
}

function setUnreadCount(count) {
  const value = Math.max(0, Number(count) || 0);
  state.chat.unread = value;
  if (state.user) state.user.unreadMessages = value;
  const badge = $('#chat-unread-badge');
  if (!badge) return;
  setText(badge, value > 99 ? '99+' : num(value));
  badge.classList.toggle('hidden', value === 0);
}

/** Avatar mặc định: identicon kiểu GitHub từ id/username (không gọi mạng). */
function identiconHtml(seed, size = 32, className = '') {
  const lib = window.Identicon;
  const value = String(seed == null ? '' : seed) || '?';
  if (!lib) return esc(value.slice(0, 1).toUpperCase());
  return lib.identiconSvg(value, { size, className: `identicon ${className}`.trim() });
}

/** Gắn fallback identicon khi ảnh avatar lỗi tải. */
function fallbackAvatarOnError(img, seed, size, container) {
  if (!img) return;
  img.onerror = () => {
    if (container) container.innerHTML = identiconHtml(seed, size);
    else img.replaceWith(Object.assign(document.createElement('span'), { innerHTML: identiconHtml(seed, size) }));
  };
}

function applyUser() {
  const u = state.user;
  if (!u) return;
  applyTheme(u.theme);
  applyBackground(u.background);
  updateLanguageChrome();
  setText('#top-balance', num(u.balance));
  setText('#top-acoin', num(u.acoin));
  setText('#top-vcoin', num(u.vcoin || 0));
  setText('#hero-balance', num(u.balance));
  setText('#hero-name', u.username);
  setText('#user-name', u.username);
  const topBadge = $('#user-badge-top');
  if (topBadge) topBadge.innerHTML = userBadgeHtml(u);
  const avatarSeed = u.id || u.username;
  $('#user-initial').innerHTML = identiconHtml(avatarSeed, 34);

  const heroAcoin = $('#hero-acoin');
  heroAcoin.removeAttribute('data-i18n');
  heroAcoin.innerHTML = icon('acoin', 15) + '<span></span>';
  setText(heroAcoin.querySelector('span'), t('dashboard.acoinBalance', { value: num(u.acoin) }));
  const rate = $('#exchange-rate');
  rate.removeAttribute('data-i18n');
  setText(rate, t('dashboard.exchangeRate', { rate: num(u.exchangeRate || 1000) }));
  $$('[data-device-cost]').forEach(el => {
    const value = Number((state.deviceCosts || {})[el.dataset.deviceCost]);
    if (value) setText(el, num(value));
  });

  $('#youtube-link').href = u.youtubeUrl || 'https://youtube.com';
  $('#discord-link').href = u.discordUrl || 'https://discord.com';

  const avatar = $('#user-avatar');
  if (u.avatar) {
    avatar.src = u.avatar;
    avatar.classList.remove('hidden');
    $('#user-initial').classList.add('hidden');
  } else {
    avatar.classList.add('hidden');
    $('#user-initial').classList.remove('hidden');
  }
  // Ảnh lỗi khi tải thì quay về identicon hiện có.
  avatar.onerror = () => { avatar.classList.add('hidden'); $('#user-initial').classList.remove('hidden'); };
  $('#sidebar-user').innerHTML = `<span class="sidebar-avatar">${u.avatar ? `<img src="${esc(u.avatar)}" alt="" />` : identiconHtml(avatarSeed, 30)}</span><span>${esc(u.username)}</span>`;
  fallbackAvatarOnError($('#sidebar-user .sidebar-avatar img'), avatarSeed, 30, $('#sidebar-user .sidebar-avatar'));
  setText('#admin-user-name', u.username);
  const adminAvatar = $('#admin-user-avatar');
  if (adminAvatar) {
    adminAvatar.innerHTML = u.avatar ? `<img src="${esc(u.avatar)}" alt="" />` : identiconHtml(avatarSeed, 32);
    fallbackAvatarOnError(adminAvatar.querySelector('img'), avatarSeed, 32, adminAvatar);
  }
  setText('#profile-username', u.username);
  setText('#profile-display-name', u.displayName || u.username);
  const nameLimit = u.displayNameChanges || { remaining: 2, limit: 2 };
  setText('#display-name-left', `${num(nameLimit.remaining)}/${num(nameLimit.limit)}`);
  const profileBadge = $('#profile-badge');
  if (profileBadge) profileBadge.innerHTML = userBadgeHtml(u);
  const avatarPreview = $('#avatar-preview');
  if (avatarPreview) {
    avatarPreview.innerHTML = u.avatar ? `<img src="${esc(u.avatar)}" alt="" />` : identiconHtml(avatarSeed, 40);
    fallbackAvatarOnError(avatarPreview.querySelector('img'), avatarSeed, 40, avatarPreview);
  }
  setText('#profile-balance', t('profile.coinUnit', { amount: num(u.balance) }));
  setText('#profile-discord', u.linked ? t('profile.linked', { id: u.discordId }) : t('profile.notLinked'));
  const managerRoles = Array.isArray(u.adminRoles) ? u.adminRoles : [];
  setText('#profile-role', u.isAdmin
    ? `${t('profile.admin')} / ${t('nav.admin')}`
    : managerRoles.length ? `${t('nav.manager')} (${managerRoles.join(', ')})` : t('profile.member'));
  renderInviteCard(u.invite || {});
  setText('#link-token', u.linkToken || t('profile.noToken'));
  const expiryText = u.linkTokenExpiresAt
    ? t(u.linkTokenExpired ? 'profile.tokenExpired' : 'profile.tokenExpiry', { at: new Date(u.linkTokenExpiresAt).toLocaleString() })
    : '';
  setText('#link-token-expiry', expiryText);
  $$('.admin-only').forEach(el => el.classList.toggle('hidden', !u.isAdmin));
  $$('.manager-only').forEach(el => el.classList.toggle('hidden', !hasManagerRoles()));
  updateSellerChrome();
  // Token vẫn hiển thị sau khi liên kết; linked-note chỉ là thông tin bổ sung.
  ['#link-box', '#copy-token-btn', '#regen-token-btn'].forEach(sel => $(sel)?.classList.remove('hidden'));
  $('#linked-note').classList.toggle('hidden', !u.linked);
  $('#unlink-discord-btn')?.classList.toggle('hidden', !u.linked);
  syncTwofaChrome();
  loadTwofaInfo().catch(() => {});
  setUnreadCount(u.unreadMessages != null ? u.unreadMessages : state.chat.unread);
}

/** Hiện code/link invite và trạng thái đã dùng mã của user. */
function renderInviteCard(info) {
  setText('#invite-code', info.code || '—');
  setText('#invite-link', info.link || '—');
  setText('#invite-count', num(info.count));
  // Luật ref mới: pill luôn hiện mức hoa hồng link task (6%). Người mời nhận
  // thêm 6% mỗi khi người được mời vượt link thành công; người được mời không bị trừ.
  const commissionRate = info.linkCommissionRate != null ? info.linkCommissionRate : info.commissionRate;
  const commissionPct = Math.round(Number(commissionRate || 0.06) * 100);
  const pill = $('#invite-bonus-pill');
  if (pill) { pill.classList.remove('hidden'); pill.textContent = `+${commissionPct}%`; }
  setText('#invite-bonus-note', t('profile.inviteCommissionNote', { rate: commissionPct, count: num(info.count) }));
  const input = $('#invite-redeem-input');
  const btn = $('#invite-redeem-btn');
  if (input) {
    input.disabled = !!info.bound;
    input.value = info.bound ? (info.boundCode || '') : '';
  }
  if (btn) btn.disabled = !!info.bound;
  setText('#invite-redeem-note', info.bound
    ? t(info.counted === false ? 'profile.inviteNotCounted' : 'profile.inviteBound', { code: info.boundCode || '' })
    : '');
}

// Secret/otpauth đang hiển thị trong mục 2FA (chỉ của user hiện tại).
let twofaSetup = { secret: null, otpauthUrl: null };

/** Vẽ QR local từ otpauth URL bằng public/qrcode.js (không gửi secret đi đâu). */
function renderTwofaQr(url) {
  const box = $('#twofa-qr');
  if (!box) return;
  box.innerHTML = url && window.QrCode
    ? window.QrCode.toSvg(url, { size: 180, margin: 4, className: 'qr-code' })
    : '';
  box.classList.toggle('hidden', !url);
}

/** Đồng bộ nhãn nút/trạng thái 2FA theo cờ server trả về. */
function syncTwofaChrome() {
  const enabled = !!(state.user && state.user.twofaEnabled);
  const hasSecret = !!twofaSetup.secret;
  const status = $('#twofa-status');
  if (status) {
    status.removeAttribute('data-i18n');
    setText(status, enabled ? t('profile.twofaOn') : t('profile.twofaOff'));
  }
  const toggle = $('#twofa-toggle-btn');
  if (toggle) {
    const label = toggle.querySelector('span[data-i18n]') || toggle;
    label.removeAttribute('data-i18n');
    setText(label, enabled ? t('profile.twofaDisable') : t('profile.twofaEnable'));
  }
  $('#twofa-secret-box')?.classList.toggle('hidden', !hasSecret);
  // Có secret nhưng chưa bật: hiện QR + ô mã để xác nhận.
  $('#twofa-setup-box')?.classList.toggle('hidden', !(hasSecret && !enabled));
  $('#twofa-code-box')?.classList.toggle('hidden', !enabled);
}

/** Chỉ lấy secret của chính user đang đăng nhập để hiển thị trong mục 2FA. */
async function loadTwofaInfo() {
  if (!state.user) return;
  const data = await api('/api/2fa/secret');
  twofaSetup = { secret: data.secret || null, otpauthUrl: data.otpauthUrl || null };
  setText('#twofa-secret', data.secret || '—');
  renderTwofaQr(data.otpauthUrl || null);
  syncTwofaChrome();
  refreshTwofaCode().catch(() => {});
}

$('#twofa-confirm-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const code = String($('#twofa-enable-code')?.value || '').trim();
    await api('/api/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) });
    if (state.user) state.user.twofaEnabled = true;
    if ($('#twofa-enable-code')) $('#twofa-enable-code').value = '';
    syncTwofaChrome();
    loadTwofaInfo().catch(() => {});
    toast(t('profile.twofaEnabled'));
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

/** Mã 6 chữ số đổi mỗi 15s; endpoint chỉ trả mã, không gửi lại secret. */
async function refreshTwofaCode() {
  if (!state.user || !state.user.twofaEnabled) return;
  const data = await api('/api/2fa/code');
  setText('#twofa-code', data.code || '—');
}

function isSeller() { return !!(state.user && (state.user.isSeller || state.user.sellerStatus === 'active')); }
/** Quyền admin chỉ tin vào cờ do server trả về trong /api/me, không tin CSS/URL. */
function isAdmin() { return !!(state.user && state.user.isAdmin); }

/** Quyền quản lý do server tính từ role đã gán (registry ở admin-roles.js). */
function managerPermissions() { return new Set((state.user && state.user.managerPermissions) || []); }
function hasManagerRoles() { return managerPermissions().size > 0; }

/** Tab admin được xem: admin thật thấy hết, manager chỉ thấy mục có quyền. */
function adminPanelAllowed(name) {
  if (isAdmin()) return true;
  const perms = managerPermissions();
  // Điểm danh lương dành cho mọi quản lý.
  if (name === 'checkin') return perms.size > 0;
  if (name === 'market') return perms.has('seller') || perms.has('appeal') || perms.has('topup');
  if (name === 'giftcode') return perms.has('giftcode');
  return false;
}

/** Menu avatar đổi nhãn theo trạng thái seller; sidebar seller do switchView quản lý. */
function updateSellerChrome() {
  const seller = isSeller();
  const avatarSeller = $('#avatar-seller');
  if (avatarSeller) labelButton(avatarSeller, seller ? 'nav.seller' : 'topbar.sellerRequest');
  // Nút cạnh tiêu đề User Shop: chưa seller -> đăng ký, đã seller -> mở dashboard.
  const shopSellerBtn = $('#user-shop-seller-btn');
  if (shopSellerBtn) {
    labelButton(shopSellerBtn, seller ? 'seller.dashboardBtn' : 'seller.registerBtn');
    shopSellerBtn.onclick = () => switchView('seller');
  }
}

/** Sidebar của seller thay hẳn sidebar home khi đang ở view seller. */
function setActiveSellerTab(name) {
  $$('#seller-nav .nav-item').forEach(n => n.classList.toggle('active', n.dataset.sellerTab === name));
}

const LEADERBOARD_VIEWS = ['leaderboard', 'topup-leaderboard', 'invite-leaderboard', 'gmail-leaderboard'];
const TASK_VIEWS = ['tasks', 'google'];

/** Mở/đóng một ngăn kéo trên sidebar. */
function setNavGroupOpen(name, open) {
  const toggle = $(`#nav-${name}-toggle`);
  const sub = $(`#nav-sub-${name}`);
  if (toggle) {
    toggle.classList.toggle('open', !!open);
    toggle.setAttribute('aria-expanded', String(!!open));
  }
  if (sub) sub.classList.toggle('hidden', !open);
}
function setLeaderboardGroupOpen(open) { setNavGroupOpen('leaderboard', open); }
function setTaskGroupOpen(open) { setNavGroupOpen('tasks', open); }

function syncSidebar(view) {
  const seller = view === 'seller';
  // Admin thật hoặc người có role quản lý đều dùng chung khung admin (đã lọc tab).
  const admin = view === 'admin' && (isAdmin() || hasManagerRoles());
  const nav = $('#nav');
  const sellerNav = $('#seller-nav');
  const adminNav = $('#admin-nav');
  document.body.classList.toggle('seller-mode', seller);
  document.body.classList.toggle('admin-mode', admin);
  if (nav) nav.classList.toggle('hidden', seller || admin);
  if (sellerNav) sellerNav.classList.toggle('hidden', !seller);
  if (adminNav) adminNav.classList.toggle('hidden', !admin);
  setText('#sidebar-brand-label', t(seller ? 'seller.brandName' : admin ? 'admin.brandName' : 'nav.brand'));
  const sub = $('#sidebar-brand-sub');
  if (sub) { setText(sub, seller ? t('seller.brandSub') : admin ? t('admin.brandSub') : ''); sub.classList.toggle('hidden', !seller && !admin); }
  // Nhóm nav dạng ngăn kéo: mở nhóm chứa view hiện tại, giữ highlight như tasks.
  const NAV_GROUPS = {
    tasks: TASK_VIEWS,
    leaderboard: LEADERBOARD_VIEWS,
    tools: ['bypass', 'tempmail', 'transfer', 'notepad'],
    clouds: ['buydevice', 'cloud-manager', 'cloudstatus'],
    wallet: ['topup', 'withdraw'],
    advertisers: ['publisher', 'advertisers'],
  };
  const openGroups = Object.keys(NAV_GROUPS).filter(group => NAV_GROUPS[group].includes(view));
  Object.keys(NAV_GROUPS).forEach(group => setNavGroupOpen(group, openGroups.includes(group)));
  // Luôn truyền boolean cho classList.toggle: điều kiện cũ trả `undefined`
  // khi mục không có data-nav-group nên class active bị đảo lung tung.
  const navUtils = window.NavUtils;
  $$('#nav .nav-item').forEach(n => {
    const active = navUtils
      ? navUtils.isNavItemActive({ view: n.dataset.view, navGroup: n.dataset.navGroup }, view, openGroups)
      : !!(n.dataset.view === view || (n.dataset.navGroup && openGroups.includes(n.dataset.navGroup)));
    n.classList.toggle('active', !!active);
  });
  $$('#nav .nav-subitem').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  if (seller) showSellerPanel('overview');
  if (admin) showAdminPanel('overview');
}

/** Temp seller hub dùng các tab-panel, không phải scroll dài một trang. */
function showSellerPanel(name) {
  const panels = $$('#seller-dashboard-content .tab-panel');
  if (!panels.length) return;
  const target = panels.find(p => p.dataset.sellerPanel === name) || panels[0];
  panels.forEach(p => p.classList.toggle('active', p === target));
  setActiveSellerTab(target.dataset.sellerPanel);
  closeSidebar();
  if (target.dataset.sellerPanel === 'products') loadSellerProductsTable();
  if (target.dataset.sellerPanel === 'orders') renderSellerOrdersPanel();
}

/** Admin Hub dùng sidebar riêng, mỗi mục là một tab-panel (không scroll dài). */
function setActiveAdminTab(name) {
  $$('#admin-nav .nav-item').forEach(n => n.classList.toggle('active', n.dataset.adminTab === name));
}

function showAdminPanel(name) {
  if (!isAdmin() && !hasManagerRoles()) return;
  const panels = $$('#admin-dashboard-content .tab-panel');
  if (!panels.length) return;
  // Manager chỉ thấy tab được role cho phép; tab khác bị ẩn khỏi sidebar.
  const allowed = panels.filter(p => adminPanelAllowed(p.dataset.adminPanel));
  if (!allowed.length) return;
  const target = allowed.find(p => p.dataset.adminPanel === name) || allowed[0];
  panels.forEach(p => p.classList.toggle('active', p === target));
  const panel = target.dataset.adminPanel;
  state.adminTab = panel;
  setActiveAdminTab(panel);
  filterAdminNav();
  closeSidebar();
  loadAdminPanel(panel);
}

/** Ẩn/hiện mục sidebar admin theo quyền; chỉ đảo những mục do chính hàm này ẩn. */
function filterAdminNav() {
  $$('#admin-nav .nav-item[data-admin-panel]').forEach(item => {
    const allowed = adminPanelAllowed(item.dataset.adminPanel);
    if (!allowed) {
      item.classList.add('hidden');
      item.dataset.roleHidden = '1';
    } else if (item.dataset.roleHidden) {
      item.classList.remove('hidden');
      delete item.dataset.roleHidden;
    }
  });
}

function loadAdminPanel(name) {
  if (!adminPanelAllowed(name)) return;
  if (name === 'overview') loadAdminOverview().catch(() => {});
  else if (name === 'users') {
    loadAdminUsers().catch(() => {});
    loadAdminWeeklyRewards().catch(() => {});
    loadAdminRoles().catch(() => {});
    loadAdminAccountBans().catch(() => {});
  } else if (name === 'products') loadAdminItems().catch(() => {});
  else if (name === 'plugins') loadAdminPlugins().catch(() => {});
  else if (name === 'services') {
    loadMeowsCookie().catch(() => {});
    loadHanamiWebCookie().catch(() => {});
    load2KKey().catch(() => {});
    loadCtvmKey().catch(() => {});
    loadUgKey().catch(() => {});
  } else if (name === 'discord') { loadDiscordStatus().catch(() => {}); loadServerLog().catch(() => {}); }
  else if (name === 'giftcode') { giftKindFields(); loadGiftEvents().catch(() => {}); loadGiftLimits().catch(() => {}); }
  else if (name === 'withdraw') loadAdminWithdraw().catch(err => toast(err.message, 'error'));
  else if (name === 'checkin') loadManagerCheckin().catch(err => toast(err.message, 'error'));
  else if (name === 'push') loadAdminPush().catch(err => toast(err.message, 'error'));
  else if (name === 'terminal') $('#admin-terminal-cmd')?.focus();
  else if (name === 'google') loadAdminGmail().catch(err => toast(err.message, 'error'));
  else if (name === 'market') loadAdminMarket().catch(() => {});
  else if (name === 'appearance') {
    loadAdminBackground().catch(() => {});
    loadAdminSocial().catch(() => {});
    loadAdminAds().catch(() => {});
  }
}

async function refreshUser() {
  const data = await api('/api/me');
  const user = data.user || data;
  if (!user) { showAuth(); return; }
  state.user = user;
  if (data.deviceCosts) state.deviceCosts = data.deviceCosts;
  if (data.googleReward) state.googleReward = data.googleReward;
  applyUser();
}

$$('[data-theme-choice]').forEach(btn => btn.addEventListener('click', async () => {
  const theme = btn.dataset.themeChoice;
  applyTheme(theme);
  try {
    const data = await api('/api/profile/theme', { method: 'POST', body: JSON.stringify({ theme }) });
    if (state.user) state.user.theme = data.theme;
    toast(t(data.theme === 'bubble' ? 'profile.themeBubbleToast' : 'profile.themeClassicToast'));
  } catch (err) { toast(err.message, 'error'); }
}));

$('#low-performance-toggle')?.addEventListener('change', e => applyPerformanceMode(e.currentTarget.checked));
syncPerformanceControl();

$$('[data-language-choice]').forEach(btn => btn.addEventListener('click', () => changeLanguage(btn.dataset.languageChoice)));
$('#lang-toggle').addEventListener('click', () => changeLanguage(getLanguage() === 'vi' ? 'en' : 'vi'));

window.addEventListener('asynctas:languagechange', () => {
  updateLanguageChrome();
  syncPerformanceControl();
  if (state.skipLangRefresh) return;
  renderIcons(document);
  renderProviderLogos(document);
  if (state.user) {
    applyUser();
    loadView(state.view);
  }
  renderChatContacts();
  renderChatMessages();
  renderOrders();
});

// ==================== NAVIGATION / SIDEBAR / AVATAR MENU ====================
const VIEW_TITLE_KEYS = {
  dashboard: 'nav.dashboard', shop: 'nav.shop', 'user-shop': 'nav.userShop',
  buydevice: 'nav.buydevice', cloudstatus: 'nav.cloudstatus', 'cloud-manager': 'nav.cloudManager', tasks: 'nav.tasks',
  'dev_api': 'nav.devApi',
  google: 'nav.google',
  giftcode: 'nav.giftcode', invite: 'nav.invite', topup: 'nav.topup', withdraw: 'nav.withdraw', bypass: 'nav.bypass', tempmail: 'tempmail.title',
  publisher: 'nav.publisher', advertisers: 'nav.advertisers',
  leaderboard: 'lb.coins', 'topup-leaderboard': 'nav.topupLeaderboard',
  'invite-leaderboard': 'nav.inviteLeaderboard', 'gmail-leaderboard': 'nav.gmailLeaderboard',
  transfer: 'nav.transfer',
  orders: 'nav.orders', seller: 'nav.seller', profile: 'nav.profile', ai: 'nav.ai',
  'bug-report': 'nav.bugReport', notepad: 'nav.notepad',
  admin: 'nav.admin', messages: 'chat.title',
};

function openSidebar() {
  $('.sidebar').classList.add('open');
  $('#sidebar-overlay').classList.remove('hidden');
  $('#menu-toggle').setAttribute('aria-expanded', 'true');
}

function closeSidebar() {
  $('.sidebar').classList.remove('open');
  $('#sidebar-overlay').classList.add('hidden');
  $('#menu-toggle').setAttribute('aria-expanded', 'false');
}

$('#menu-toggle').addEventListener('click', () => {
  if ($('.sidebar').classList.contains('open')) closeSidebar(); else openSidebar();
});
$('#sidebar-close').addEventListener('click', closeSidebar);
$('#sidebar-overlay').addEventListener('click', closeSidebar);

function closeAvatarMenu() {
  $('#avatar-dropdown').classList.add('hidden');
  $('#avatar-menu-btn').setAttribute('aria-expanded', 'false');
}

function toggleAvatarMenu() {
  const hidden = $('#avatar-dropdown').classList.toggle('hidden');
  $('#avatar-menu-btn').setAttribute('aria-expanded', String(!hidden));
  if (!hidden) {
    closeChatPanel();
    closeWalletMenu();
    closeNotificationMenu();
  }
}

$('#avatar-menu-btn').addEventListener('click', e => { e.stopPropagation(); toggleAvatarMenu(); });
document.addEventListener('click', e => {
  if (!e.target.closest('.avatar-menu-wrap')) closeAvatarMenu();
});

$('#avatar-profile').addEventListener('click', () => { closeAvatarMenu(); switchView('profile'); });
$('#avatar-orders').addEventListener('click', () => { closeAvatarMenu(); switchView('orders'); });
$('#avatar-seller').addEventListener('click', () => {
  closeAvatarMenu();
  if (isSeller()) switchView('seller');
  else requestSeller();
});
$('#avatar-ai')?.addEventListener('click', () => { closeAvatarMenu(); switchView('ai'); });
$('#avatar-admin').addEventListener('click', () => { closeAvatarMenu(); switchView('admin'); });
$('#avatar-manager')?.addEventListener('click', () => { closeAvatarMenu(); switchView('admin'); });
$('#avatar-publisher')?.addEventListener('click', () => { closeAvatarMenu(); switchView('publisher'); });
$('#avatar-advertisers')?.addEventListener('click', () => { closeAvatarMenu(); switchView('advertisers'); });

function switchView(view) {
  if (!VIEW_TITLE_KEYS[view]) view = 'dashboard';
  // Chặn mọi lối vào #admin: hashchange, avatar, data-goto hay init đều đi qua đây.
  if (view === 'admin' && !isAdmin() && !hasManagerRoles()) {
    view = 'dashboard';
    toast(t('admin.denied'), 'error');
  }
  state.view = view;
  syncSidebar(view);
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
  setText('#view-title', t(VIEW_TITLE_KEYS[view]));
  closeSidebar();
  closeAvatarMenu();
  closeWalletMenu();
  if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  if (view === 'cloudstatus' || view === 'buydevice') startCloudStatusPolling(); else stopCloudStatusPolling();
  if (view === 'tempmail') startTempmailPolling(); else stopTempmailPolling();
  loadView(view);
  checkServerNotification().catch(() => {}); // thông báo phải hiện khi vào view, không chờ lượt poll
}

$$('#nav .nav-item').forEach(item => item.addEventListener('click', () => {
  if (item.dataset.navGroup) {
    // Chỉ mở ngăn kéo, không gọi switchView(): switchView() đóng sidebar trên mobile.
    const sub = $(`#nav-sub-${item.dataset.navGroup}`);
    setNavGroupOpen(item.dataset.navGroup, sub && sub.classList.contains('hidden'));
    return;
  }
  switchView(item.dataset.view);
}));
$$('#nav .nav-subitem').forEach(item => item.addEventListener('click', () => switchView(item.dataset.view)));
$$('[data-goto]').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.goto)));
$$('[data-scroll-to]').forEach(btn => btn.addEventListener('click', () => {
  if (btn.dataset.sellerPanel) return; // nút seller chuyển panel ở handler bên dưới
  const target = $(btn.dataset.scrollTo);
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  closeSidebar();
}));

/** Sidebar seller và các nút quick action đều chuyển tab-panel, không scroll dài. */
function bindSellerPanelButtons() {
  $$('button[data-seller-panel]').forEach(btn => {
    if (btn.dataset.sellerPanelBound) return;
    btn.dataset.sellerPanelBound = '1';
    btn.addEventListener('click', () => {
      showSellerPanel(btn.dataset.sellerPanel);
      if (btn.dataset.scrollTo) {
        const target = $(btn.dataset.scrollTo);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  });
}
bindSellerPanelButtons();

/** Sidebar Admin: nút tab chuyển panel, nút "Quay về" đã bắt bởi [data-goto]. */
function bindAdminPanelButtons() {
  $$('#admin-nav .nav-item').forEach(btn => {
    if (!btn.dataset.adminPanel || btn.dataset.adminPanelBound) return;
    btn.dataset.adminPanelBound = '1';
    btn.addEventListener('click', () => showAdminPanel(btn.dataset.adminPanel));
  });
}
bindAdminPanelButtons();

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  closeSidebar();
  closeAvatarMenu();
  closeWalletMenu();
  closeNotificationMenu();
  if (state.chat.open) closeChatPanel();
});

// ==================== DEVELOPER API ====================
async function loadDevApiTokens() {
  try {
    const data = await api('/api/devapi/config');
    setText('#devapi-token', data.token || '—');
    $('#devapi-ips').value = (data.ips || []).join('\n');
  } catch (err) {
    setText('#devapi-token', err.message);
  }
}

/**
 * Docs Developer API: base URL động, bảng provider bypass lấy từ server,
 * và nút Copy cho code block / mục lục / tiêu đề endpoint (chỉ gắn 1 lần).
 */
async function renderDevApiDocs() {
  const base = window.location.origin;
  $$('[data-api-base]').forEach(el => { el.textContent = base; });

  const providerBox = $('#devapi-bypass-providers');
  if (providerBox && !providerBox.dataset.loaded) {
    providerBox.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
    try {
      const data = await api('/api/bypass/providers');
      const providers = data.providers || [];
      providerBox.dataset.loaded = '1';
      providerBox.innerHTML = providers.map(p => `
        <div class="devapi-provider">
          <b>${esc(p.label)}</b>
          <code>${esc(p.id)}</code>
          <span class="pill">${p.needsUrl ? 'Cần URL' : 'Không cần URL'}</span>
        </div>`).join('') || `<div class="empty">(trống)</div>`;
      setText('#devapi-bypass-count', `${providers.length} provider`);
    } catch (err) {
      providerBox.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }

  bindDevApiCopy();
}

/** Gắn nút Copy cho từng code block, mục lục và METHOD /path (idempotent). */
function bindDevApiCopy() {
  const root = $('#view-dev_api');
  if (!root) return;
  const addCopy = (host, text) => {
    if (!host || host.dataset.copyBound) return;
    host.dataset.copyBound = '1';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-ghost btn-sm devapi-copy-btn';
    btn.textContent = 'Copy';
    btn.addEventListener('click', () => copyText(text, btn));
    host.insertAdjacentElement('beforebegin', btn);
  };
  $$('pre.terminal-output', root).forEach(pre => addCopy(pre, pre.textContent));
  $$('.card-head code', root).forEach(code => addCopy(code, code.textContent));
  $$('[data-toc-copy]', root).forEach(btn => {
    if (btn.dataset.copyBound) return;
    btn.dataset.copyBound = '1';
    btn.addEventListener('click', () => copyText(btn.dataset.tocCopy, btn));
  });
}

$('#devapi-copy')?.addEventListener('click', async () => {
  const token = ($('#devapi-token').textContent || '').trim();
  if (!token || token === '—') return;
  try { await navigator.clipboard.writeText(token); toast('Đã copy token.', 'ok'); }
  catch { toast('Không copy được token.', 'warn'); }
});

$('#devapi-save').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#devapi-result');
  btn.disabled = true;
  try {
    const data = await api('/api/devapi/ips', { method: 'POST', body: JSON.stringify({ ips: $('#devapi-ips').value }) });
    box.className = 'result-box';
    box.textContent = (data.ips || []).length ? `Đã lưu IP: ${(data.ips || []).join(', ')}` : 'Đã lưu: cho phép mọi IP (0.0.0.0).';
    box.classList.remove('hidden');
  } catch (err) {
    box.className = 'result-box error';
    box.textContent = err.message;
    box.classList.remove('hidden');
  } finally { btn.disabled = false; }
});

$('#devapi-open-docs')?.addEventListener('click', () => switchView('dev_api'));
// Bấm vào card (trừ ô nhập/nút) cũng mở docs.
$('#devapi-card')?.addEventListener('click', e => {
  if (e.target.closest('input, textarea, button, a, select')) return;
  switchView('dev_api');
});

function loadView(view) {
  if (!state.user) return;
  if (view === 'dashboard') refreshDashboard();
  else if (view === 'shop') loadShop();
  else if (view === 'user-shop') loadUserShop();
  else if (view === 'bug-report') loadBugReports();
  else if (view === 'notepad') loadNotepad();
  else if (view === 'ai') loadAiView();
  else if (view === 'orders') loadOrders();
  else if (view === 'seller') loadSeller();
  else if (view === 'cloudstatus' || view === 'buydevice') loadCloudStatus();
  else if (view === 'cloud-manager') window.CloudManager?.init();
  else if (view === 'tasks') { loadTasks(); loadLinkHistory(); loadLuckySpin(); }
  else if (view === 'google') loadGoogle();
  else if (view === 'giftcode') $('#giftcode-input').focus();
  else if (view === 'profile') { loadDevApiTokens(); loadPinStatus(); }
  else if (view === 'dev_api') renderDevApiDocs();
  else if (view === 'invite') loadInvite();
  else if (view === 'topup') loadTopup();
  else if (view === 'withdraw') loadWithdraw();
  else if (view === 'bypass') loadBypass();
  else if (view === 'tempmail') loadTempmail();
  else if (view === 'publisher') loadPublisher();
  else if (view === 'advertisers') loadAdvertisers();
  else if (LEADERBOARD_VIEWS.includes(view)) loadLeaderboard(view);
  else if (view === 'transfer') { loadTransfers(); loadDonate(); }
  // Admin được nạp trong syncSidebar -> showAdminPanel (tránh fetch trùng).
  else if (view === 'messages') { /* panel được mở từ nút chat trên topbar */ }
}

$('#messages-open-chat').addEventListener('click', () => openChatPanel());

// ==================== DASHBOARD / EXCHANGE ====================
async function refreshDashboard() {
  try {
    await refreshUser();
    const [tasks, purchases] = await Promise.all([api('/api/tasks'), api('/api/purchases')]);
    const providers = tasks.providers || [];
    const daily = providers.reduce((sum, p) => sum + Number(p.used || tasks.daily[p.id] || 0), 0);
    const dailyTotal = providers.reduce((sum, p) => sum + Number(p.dailyMax || 0), 0);
    setText('#stat-weekly', num(tasks.weeklyCount));
    setText('#stat-daily', `${daily}/${dailyTotal || tasks.dailyMax * 2}`);
    setText('#stat-purchases', num(purchases.purchases.length));
    updateDailyCard(tasks);
    const lb = await api('/api/leaderboard/links');
    const me = state.user;
    const idx = lb.leaderboard.findIndex(r => r.userId === (me.discordId || `web_${me.id}`));
    setText('#stat-rank', idx >= 0 ? `#${idx + 1}` : '—');
  } catch (err) {
    if (isAuthError(err)) return showAuth();
    toast(err.message, 'error');
  }
}

function updateDailyCard(tasks) {
  const claimed = !!tasks.dailyClaimed;
  const vmosClaimed = !!tasks.freeVmosClaimed;
  const claimedAny = vmosClaimed || !!tasks.freeDeviceClaimed;
  // Phải vượt link lại mỗi ngày; link từ trước không còn đủ điều kiện.
  const unlocked = Number(tasks.linkCountToday || 0) > 0;
  setText('#daily-date', tasks.date || '—');
  const claimBtn = $('#daily-claim-btn');
  claimBtn.disabled = claimed;
  labelButton(claimBtn, claimed ? 'dashboard.claimedToday' : 'dashboard.claim');
  setText('#daily-claim-status', t(claimed ? 'dashboard.coinGiftClaimed' : 'dashboard.coinGiftPending'));

  const vmosBtn = $('#daily-vmos-btn');
  vmosBtn.disabled = claimedAny || !unlocked;
  labelButton(vmosBtn, vmosClaimed ? 'dashboard.takenToday' : claimedAny ? 'dashboard.otherFreeTaken' : 'dashboard.getVmos');
  setText('#daily-vmos-status', t(vmosClaimed ? 'dashboard.vmosTaken'
    : claimedAny ? 'dashboard.otherFreeTaken'
      : unlocked ? 'dashboard.vmosAvailable' : 'dashboard.vmosLocked'));
}

$('#daily-claim-btn').addEventListener('click', async () => {
  const btn = $('#daily-claim-btn');
  const box = $('#daily-result');
  btn.disabled = true;
  try {
    const data = await api('/api/daily/claim', { method: 'POST' });
    box.className = 'result-box';
    setText(box, t('dashboard.dailyReward', { amount: num(data.reward), balance: num(data.newBalance) }));
    box.classList.remove('hidden');
    await refreshDashboard();
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message);
    box.classList.remove('hidden');
    btn.disabled = false;
  }
});

/** Nhận VMOS free theo rule ngày. VSPhone thường/free đã bị loại bỏ. */
async function claimFreeDevice(btn, box) {
  btn.disabled = true;
  try {
    const data = await api('/api/device/vmos-free', { method: 'POST' });
    const label = t('dashboard.freeVmos', { count: num(data.linkCount) });
    const copyClass = 'js-free-vmos-copy';
    box.className = 'result-box';
    box.innerHTML = `<div>${esc(label)}</div>
      <div class="accounts-box">${esc(data.copyText)}</div>
      <div class="copy-row"><button class="btn btn-soft btn-sm ${copyClass}">${icon('copy', 14)}<span>${esc(t('shop.copyAll'))}</span></button></div>`;
    box.classList.remove('hidden');
    renderIcons(box);
    $$('.' + copyClass, box).forEach(copyBtn =>
      copyBtn.addEventListener('click', ev => copyText(data.copyText, ev.currentTarget)));
    await refreshDashboard();
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message);
    box.classList.remove('hidden');
    btn.disabled = false;
  }
}

async function claimVmosFree(btn, box) { return claimFreeDevice(btn, box); }

$('#daily-vmos-btn').addEventListener('click', () => claimVmosFree($('#daily-vmos-btn'), $('#daily-result')));
$$('[data-vmos-free]').forEach(btn => btn.addEventListener('click', () =>
  claimVmosFree(btn, $('#vmos-free-result'))));

$('#exchange-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  const amount = Math.floor(Number($('#exchange-amount').value) || 0);
  if (amount <= 0) { toast(t('dashboard.exchangeAmount'), 'error'); btn.disabled = false; return; }
  try {
    const data = await api('/api/exchange', {
      method: 'POST',
      body: JSON.stringify({ from: $('#exchange-from').value, amount }),
    });
    if (state.user) {
      state.user.balance = data.coin != null ? data.coin : data.newCoin;
      state.user.acoin = data.acoin != null ? data.acoin : data.newAcoin;
    }
    applyUser();
    toast(t('dashboard.exchangeSuccess', { coin: num(state.user.balance), acoin: num(state.user.acoin) }));
    if (state.view !== 'dashboard') loadView(state.view);
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

// ==================== SHOP ====================
const PENDING_SHOP_ORDER_KEY = 'asynctas_pending_shop_order';

/** Lưu orderId tạm trên client để reload vẫn poll tiếp đơn API. */
function savePendingShopOrder(orderId, itemName) {
  if (!orderId) return;
  try {
    localStorage.setItem(PENDING_SHOP_ORDER_KEY, JSON.stringify({ orderId, itemName: itemName || '', at: Date.now() }));
  } catch (e) { /* localStorage bị chặn */ }
}

function clearPendingShopOrder(orderId) {
  try {
    const pending = readPendingShopOrder();
    if (!pending || !orderId || pending.orderId === orderId) localStorage.removeItem(PENDING_SHOP_ORDER_KEY);
  } catch (e) { /* ignore */ }
}

function readPendingShopOrder() {
  try {
    const raw = localStorage.getItem(PENDING_SHOP_ORDER_KEY);
    if (!raw) return null;
    const pending = JSON.parse(raw);
    if (!pending || !pending.orderId) return null;
    // Đơn quá 24h coi như cũ, bỏ để không poll mãi.
    if (Date.now() - Number(pending.at || 0) > 24 * 60 * 60 * 1000) {
      localStorage.removeItem(PENDING_SHOP_ORDER_KEY);
      return null;
    }
    return pending;
  } catch (e) { return null; }
}

async function loadShop() {
  if (!state.shopResumeChecked) {
    state.shopResumeChecked = true;
    const pending = readPendingShopOrder();
    if (pending && !state.shopPolling) {
      toast(t('shop.processing'), 'notice');
      pollShopOrder(pending.orderId, pending.itemName || '');
    }
  }
  try {
    const [shopData, purchased] = await Promise.all([
      api('/api/shop'),
      api('/api/purchases').catch(() => ({ purchases: [] })),
    ]);
    state.shop = shopData.items;
    renderShop(shopData.items);
    renderPurchased(purchased.purchases || []);
  } catch (err) { toast(err.message, 'error'); }
}

function renderPurchased(purchases) {
  const root = $('#shop-purchased-list');
  if (!root) return;
  const list = purchases.slice(0, 20);
  if (!list.length) { root.innerHTML = `<div class="empty">${esc(t('orders.empty'))}</div>`; return; }
  root.innerHTML = list.map(p => {
    const accounts = Array.isArray(p.accounts) ? p.accounts : [];
    return `<div class="mini-row">
      <span>${esc(p.itemName)} ×${num(p.quantity)}${p.pending ? ` · <span class="pill">${esc(t('shop.processingLater'))}</span>` : ''}</span>
      <span>${accounts.length
        ? `<button class="btn btn-ghost btn-sm" type="button" data-purchased-view="${esc(p.id)}">${icon('eye', 14)}<span>${esc(t('orders.view'))}</span></button>`
        : `<b>${num(p.totalPrice)} xu</b>`}</span>
    </div>`;
  }).join('');
  $$('[data-purchased-view]', root).forEach(btn => btn.addEventListener('click', () => {
    const p = list.find(x => String(x.id) === String(btn.dataset.purchasedView));
    if (!p) return;
    const accounts = Array.isArray(p.accounts) ? p.accounts : [];
    openModal({
      title: t('shop.purchased'),
      body: `<pre class="accounts-box">${esc(p.itemName)} ×${num(p.quantity)} · ${num(p.totalPrice)} xu</pre>
        ${accounts.length ? `<div class="accounts-box">${esc(accounts.join('\n'))}</div>` : ''}`,
      actions: [
        ...(accounts.length ? [{ label: t('shop.copyAll'), onClick: b => copyText(accounts.join('\n'), b) }] : []),
        { label: t('shop.close'), className: 'btn-primary', onClick: closeModal },
      ],
    });
  }));
}

function renderShop(items) {
  const grid = $('#shop-grid');
  if (!items.length) { grid.innerHTML = `<div class="card empty">${esc(t('shop.empty'))}</div>`; return; }
  grid.innerHTML = items.map(item => {
    const logo = /^https?:\/\//i.test(item.logoUrl)
      ? `<img class="product-logo" src="${esc(item.logoUrl)}" alt="${esc(item.name)}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'product-logo placeholder',innerHTML:window.icons.icon('package',42)}))" />`
      : `<div class="product-logo placeholder">${icon('package', 42)}</div>`;
    const stockText = item.stock >= 9999 ? t('shop.unlimited') : num(item.stock);
    return `
      <div class="product">
        ${logo}
        <div class="product-body">
          <h4>${esc(item.name)}</h4>
          <p>${esc(item.description || t('shop.noDescription'))}</p>
          <div class="product-foot">
            <span class="price">${priceLabel(item.price, item.currency, item.priceText)}</span>
            <span class="stock-badge">${esc(t('shop.stock', { count: stockText }))}</span>
          </div>
          ${item.api ? `<span class="pill shop-api-pill">${icon('refresh', 12)} ${esc(t('shop.autoApi'))}</span>` : ''}
          <button class="btn btn-primary btn-block btn-sm" data-buy="${esc(item.id)}" ${item.stock < 1 ? 'disabled' : ''}>
            ${icon(item.stock < 1 ? 'warning' : 'cart', 15)}<span>${esc(t(item.stock < 1 ? 'shop.outOfStock' : 'shop.buy'))}</span>
          </button>
        </div>
      </div>`;
  }).join('');
  $$('[data-buy]', grid).forEach(btn => btn.addEventListener('click', () => buyItem(btn.dataset.buy)));
}

function buyItem(itemId) {
  const item = state.shop.find(i => i.id === itemId);
  if (!item) return;
  // Hàng API Meows có nhiều loại (subType); xếp loại mặc định của server lên đầu.
  const subTypes = (item.subTypes || [])
    .filter(s => Number(s.stock) > 0)
    .sort((a, b) => (a.serviceName === item.defaultSubType ? -1 : b.serviceName === item.defaultSubType ? 1 : 0));
  const subField = subTypes.length
    ? `<label style="margin-top:14px">${esc(t('shop.accountType'))}<select id="buy-subtype">${subTypes.map(s => `<option value="${esc(s.serviceName)}">${esc(s.serviceName)} · ${esc(t('shop.stock', { count: num(s.stock) }))}${s.price ? ` · giá ${num(s.price)}` : ''}</option>`).join('')}</select></label>`
    : '';
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="muted">${esc(item.name)} — <b class="price">${esc(priceLabel(item.price, item.currency, item.priceText))}</b> · ${esc(t('shop.stock', { count: num(item.stock) }))}</p>
    ${subField}
    <label style="margin-top:14px">${esc(t('shop.quantity'))}<input id="buy-qty" type="number" min="1" max="${item.stock}" value="1" /></label>
    <div class="fee-preview" id="buy-total"></div>`;
  const price = Number(item.price) || 0;
  const currency = item.currency;
  const totalEl = wrap.querySelector('#buy-total');
  const subEl = wrap.querySelector('#buy-subtype');
  const qtyEl = wrap.querySelector('#buy-qty');
  const maxQty = () => {
    const row = subEl && subTypes.find(s => s.serviceName === subEl.value);
    return Math.max(1, Math.min(item.stock, Number(row ? row.stock : item.stock) || 1));
  };
  const clampQty = () => Math.max(1, Math.min(maxQty(), parseInt(qtyEl.value, 10) || 1));
  const updateTotal = () => {
    qtyEl.max = String(maxQty());
    const q = clampQty();
    setText(totalEl, t('shop.total', { total: priceLabel(price * q, currency, item.priceText) }));
  };
  updateTotal();
  qtyEl.addEventListener('input', updateTotal);
  if (subEl) subEl.addEventListener('change', updateTotal);
  openModal({
    title: t('shop.confirm'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('dashboard.buyNow'), className: 'btn-primary', onClick: async btn => {
          const quantity = clampQty();
          btn.disabled = true;
          try {
            const body = { itemId, quantity };
            if (subEl) body.subType = subEl.value;
            const data = await api('/api/shop/buy', { method: 'POST', body: JSON.stringify(body) });
            closeModal();
            await refreshUser();
            if (data.pending) {
              savePendingShopOrder(data.orderId, item.name);
              toast(t('shop.processing'), 'notice');
              pollShopOrder(data.orderId, item.name);
              return;
            }
            toast(t('shop.success', { count: num(quantity) }));
            showAccountsModal(item.name, data.accounts || []);
            loadShop();
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

/** Đơn API trả tài khoản chậm: poll tới khi có mail|pass rồi mở bảng tài khoản. */
async function pollShopOrder(orderId, itemName) {
  if (state.shopPolling) return;
  state.shopPolling = true;
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="muted" id="shop-poll-status">${esc(t('shop.processing'))}</p>
    <p class="muted" style="font-size:12px;margin-top:6px">${esc(t('shop.processingHint'))}</p>`;
  const statusEl = wrap.querySelector('#shop-poll-status');
  openModal({
    title: t('shop.processingTitle'),
    body: wrap,
    actions: [{ label: t('shop.close'), onClick: closeModal }],
  });
  try {
    const deadline = Date.now() + 90 * 1000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      try {
        const data = await api(`/api/shop/order/${encodeURIComponent(orderId)}`);
        if (data.status === 'done') {
          clearPendingShopOrder(orderId);
          closeModal();
          toast(t('shop.success', { count: num(data.quantity || 1) }));
          showAccountsModal(itemName, data.accounts || []);
          await refreshUser();
          loadShop();
          return;
        }
        if (statusEl) setText(statusEl, t('shop.processing'));
      } catch (err) {
        if (statusEl) setText(statusEl, err.status === 404 ? t('shop.processingLater') : err.message);
      }
    }
    closeModal();
    toast(t('shop.processingLater'), 'notice');
    loadShop();
  } finally {
    state.shopPolling = false;
  }
}

function showAccountsModal(title, accounts) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="muted">${esc(t('shop.accountsDesc'))}</p>
    <div class="accounts-box">${esc((accounts || []).join('\n'))}</div>`;
  openModal({
    title: `${t('shop.accountsTitle')} — ${title}`,
    body: wrap,
    actions: [
      { label: t('shop.copyAll'), onClick: btn => copyText((accounts || []).join('\n'), btn) },
      { label: t('shop.close'), className: 'btn-primary', onClick: closeModal },
    ],
  });
}

// ==================== USER SHOP ====================
$('#user-shop-search-btn').addEventListener('click', () => {
  state.userShop.q = $('#user-shop-q').value.trim();
  state.userShop.page = 1;
  loadUserShop();
});
$('#user-shop-q').addEventListener('keydown', e => { if (e.key === 'Enter') $('#user-shop-search-btn').click(); });
$('#user-shop-filter').addEventListener('change', e => {
  state.userShop.filter = e.target.value;
  state.userShop.page = 1;
  loadUserShop();
});
$('#user-shop-back').addEventListener('click', () => {
  state.userShop.detail = null;
  $('#user-shop-detail').classList.add('hidden');
  $('#user-shop-list').classList.remove('hidden');
  loadUserShop();
});

async function loadUserShop() {
  const grid = $('#user-shop-grid');
  grid.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const params = new URLSearchParams({ q: state.userShop.q, filter: state.userShop.filter, page: String(state.userShop.page) });
    const data = await api(`/api/user-shop?${params}`);
    state.userShop.page = data.page || 1;
    renderUserShopCards(data.shops || []);
    setText('#user-shop-total', t('userShop.total', { count: num(data.total || 0) }));
    renderPagination(data.page || 1, data.totalPages || 1);
    $('#user-shop-filter').value = data.filter || state.userShop.filter;
  } catch (err) {
    grid.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    setText('#user-shop-total', '');
    $('#user-shop-pagination').innerHTML = '';
  }
}

function renderUserShopCards(shops) {
  const grid = $('#user-shop-grid');
  if (!shops.length) { grid.innerHTML = `<div class="empty">${esc(t('userShop.empty'))}</div>`; return; }
  grid.innerHTML = shops.map(shop => `
    <button class="product shop-card" data-shop="${esc(shop.id)}" type="button">
      <div class="shop-cover" style="${cssUrl(shop.backgroundUrl) ? `background-image:url("${cssUrl(shop.backgroundUrl)}")` : ''}">
        ${shop.logoUrl
          ? `<img class="shop-logo" src="${esc(shop.logoUrl)}" alt="${esc(shop.name)}" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'shop-logo placeholder',innerHTML:window.icons.icon('store',26)}))" />`
          : `<span class="shop-logo placeholder">${icon('store', 26)}</span>`}
      </div>
      <div class="product-body">
        <h4>${esc(shop.name)}</h4>
        <p>${esc(shop.description || t('shop.noDescription'))}</p>
        <div class="shop-meta">
          <span>${renderStars(shop.rating)} <small>${num(shop.rating)}</small></span>
          <span>${esc(t('userShop.reviewCount', { count: num(shop.reviewCount) }))}</span>
        </div>
        <div class="product-foot">
          <span class="price">${esc(t('userShop.fromPrice', { price: priceLabel(shop.minPrice, shop.currency) }))}</span>
          <span class="stock-badge">${esc(t('userShop.sales', { count: num(shop.sales) }))}</span>
        </div>
      </div>
    </button>`).join('');
  $$('[data-shop]', grid).forEach(card => card.addEventListener('click', () => openUserShop(card.dataset.shop)));
}

function renderPagination(page, totalPages) {
  const root = $('#user-shop-pagination');
  if (!totalPages || totalPages <= 1) { root.innerHTML = ''; return; }
  root.innerHTML = `
    <button class="btn btn-ghost btn-sm" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>${icon('chevron', 14)}<span>${esc(t('userShop.prev'))}</span></button>
    <span class="pill">${esc(t('userShop.page', { page: num(page), total: num(totalPages) }))}</span>
    <button class="btn btn-ghost btn-sm" data-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}><span>${esc(t('userShop.next'))}</span>${icon('chevron', 14)}</button>`;
  $$('[data-page]', root).forEach(btn => btn.addEventListener('click', () => {
    state.userShop.page = Number(btn.dataset.page);
    loadUserShop();
    $('.content').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

async function openUserShop(id) {
  try {
    const data = await api(`/api/user-shop/${encodeURIComponent(id)}`);
    state.userShop.detail = data;
    $('#user-shop-list').classList.add('hidden');
    $('#user-shop-detail').classList.remove('hidden');
    renderUserShopDetail();
    $('.content').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) { toast(err.message, 'error'); }
}

function renderUserShopDetail() {
  const d = state.userShop.detail;
  if (!d) return;
  const shop = d.shop || {};
  const seller = d.seller || {};
  const sellerId = seller.userId || seller.id || seller.discordId;
  const head = $('#user-shop-detail-head');
  head.innerHTML = `
    <div class="shop-detail-cover" style="${cssUrl(shop.backgroundUrl) ? `background-image:url("${cssUrl(shop.backgroundUrl)}")` : ''}">
      ${(() => {
        const box = () => `<span class="shop-detail-logo placeholder">${icon('store', 36)}</span>`;
        return shop.logoUrl
          ? `<img class="shop-detail-logo" src="${esc(shop.logoUrl)}" alt="${esc(shop.name)}" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'shop-detail-logo placeholder',innerHTML:window.icons.icon('store',36)}))" />`
          : box();
      })()}
      <div class="shop-detail-info">
        <h3>${esc(shop.name)}</h3>
        <p class="muted">${esc(shop.description || t('shop.noDescription'))}</p>
        <div class="shop-meta">
          <span>${renderStars(shop.rating)} <small>${num(shop.rating)}</small></span>
          <span>${esc(t('userShop.reviewCount', { count: num(shop.reviewCount || (d.reviews || []).length) }))}</span>
          <span>${esc(t('userShop.sales', { count: num(shop.sales) }))}</span>
          <span class="shop-seller">${icon('seller', 13)} ${esc(seller.display || seller.username || '')}${userBadgeHtml({ badge: seller.badge })}</span>
        </div>
      </div>
      <button class="btn btn-soft" id="shop-message-seller">${icon('chat', 16)}<span>${esc(t('userShop.messageSeller'))}</span></button>
    </div>`;
  $('#shop-message-seller').addEventListener('click', () => openChatWith(sellerId, seller.display || seller.username || shop.name, seller.badge));

  const products = d.products || [];
  const productRoot = $('#user-shop-products');
  productRoot.innerHTML = products.length ? products.map(p => {
    const img = p.logoUrl || p.imageUrl || '';
    const logo = /^https?:\/\//i.test(img)
      ? `<img class="product-logo" src="${esc(img)}" alt="${esc(p.name)}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'product-logo placeholder',innerHTML:window.icons.icon('package',42)}))" />`
      : `<div class="product-logo placeholder">${icon('package', 42)}</div>`;
    return `
    <div class="product">
      ${logo}
      <div class="product-body">
        <h4>${esc(p.name)}</h4>
        <p>${esc(p.description || t('shop.noDescription'))}</p>
        <div class="product-foot">
          <span class="price">${esc(priceLabel(p.price, p.currency, p.priceText))}</span>
          <span class="stock-badge">${esc(t('userShop.stock', { count: num(p.stock) }))}</span>
        </div>
        <button class="btn btn-primary btn-sm" data-buy-user-shop="${esc(p.id)}" ${Number(p.stock) < 1 ? 'disabled' : ''}>${icon('cart', 15)}<span>${esc(t('userShop.buy'))}</span></button>
      </div>
    </div>`;
  }).join('') : `<div class="empty">${esc(t('userShop.noProducts'))}</div>`;
  $$('[data-buy-user-shop]', productRoot).forEach(btn => btn.addEventListener('click', () => buyUserShopProduct(btn.dataset.buyUserShop)));

  renderShopReviews(d, shop, sellerId);
}

function renderShopReviews(d, shop, sellerId) {
  const root = $('#user-shop-reviews');
  const reviews = d.reviews || [];
  if (state.user && state.user.isAdmin) {
    state.adminReviews = state.adminReviews.filter(r => !reviews.some(x => x.id === r.id));
    state.adminReviews.push(...reviews.filter(r => r.status === 'pending' || r.appealed || r.status === 'appealed').map(r => ({ ...r, shopId: shop.id })));
  }
  root.innerHTML = reviews.length ? reviews.map(r => {
    const appealed = !!r.appealed || r.status === 'appealed';
    const canManage = state.user && (state.user.isAdmin || (isSeller() && String(sellerId) === String(state.user.id)));
    const actions = canManage ? `
      <div class="review-actions">
        <button class="btn btn-ghost btn-sm" data-review-reply="${esc(r.id)}">${icon('reply', 13)}<span>${esc(t('userShop.reply'))}</span></button>
        ${state.user.isAdmin ? `
          <button class="btn btn-soft btn-sm" data-review-decision="${esc(r.id)}" data-approve="1">${icon('check', 13)}<span>${esc(t('admin.approve'))}</span></button>
          <button class="btn btn-danger btn-sm" data-review-decision="${esc(r.id)}" data-approve="0">${icon('close', 13)}<span>${esc(t('admin.reject'))}</span></button>` : ''}
        ${!appealed && isSeller() ? `<button class="btn btn-ghost btn-sm" data-review-appeal="${esc(r.id)}">${icon('appeal', 13)}<span>${esc(t('userShop.appeal'))}</span></button>` : ''}
      </div>` : '';
    return `
      <div class="review-card${appealed ? ' appealed' : ''}">
        <div class="review-head">
          ${renderStars(r.stars, appealed)}
          <b>${esc(r.buyer || t('profile.member'))}${r.buyerIsAdmin ? adminCrown() : ''}${userBadgeHtml({ badge: r.buyerBadge })}</b>
          <span class="pill${appealed ? ' appealed-pill' : ''}">${esc(appealed ? t('userShop.appealed') : statusLabel(r.status))}</span>
        </div>
        <p>${esc(r.content)}</p>
        ${r.adminReply ? `<p class="muted">${icon('replyAll', 14)} ${esc(t('userShop.adminReply', { reply: r.adminReply }))}</p>` : ''}
        ${actions}
      </div>`;
  }).join('') : `<div class="empty">${esc(t('userShop.noReviews'))}</div>`;

  $$('[data-review-reply]', root).forEach(btn => btn.addEventListener('click', () => promptReviewText(t('userShop.replyTitle'), content => api(`/api/user-shop/${encodeURIComponent(shop.id)}/review/${encodeURIComponent(btn.dataset.reviewReply)}/reply`, { method: 'POST', body: JSON.stringify({ content }) }).then(() => { toast(t('userShop.replySent')); openUserShop(shop.id); }))));
  $$('[data-review-appeal]', root).forEach(btn => btn.addEventListener('click', () => promptReviewText(t('userShop.appealTitle'), reason => api(`/api/user-shop/${encodeURIComponent(shop.id)}/review/${encodeURIComponent(btn.dataset.reviewAppeal)}/appeal`, { method: 'POST', body: JSON.stringify({ reason }) }).then(() => { toast(t('userShop.appealSent')); openUserShop(shop.id); }))));
  $$('[data-review-decision]', root).forEach(btn => btn.addEventListener('click', async () => {
    try {
      await api(`/api/admin/reviews/${encodeURIComponent(btn.dataset.reviewDecision)}/decision`, {
        method: 'POST', body: JSON.stringify({ approve: btn.dataset.approve === '1' }),
      });
      toast(t('admin.approved'));
      openUserShop(shop.id);
    } catch (err) { toast(err.message, 'error'); }
  }));

  renderReviewForm(shop, d.products || []);
}

function promptReviewText(title, onConfirm, defaultValue = '') {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<label>${esc(t('orders.reason'))}<textarea id="dialog-text" rows="3" data-i18n-placeholder="userShop.replyPlaceholder" placeholder="${esc(t('userShop.replyPlaceholder'))}">${esc(defaultValue)}</textarea></label>`;
  openModal({
    title,
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('common.save'), className: 'btn-primary', onClick: async btn => {
          const text = wrap.querySelector('#dialog-text').value.trim();
          if (!text) { toast(t('orders.reasonRequired'), 'error'); return; }
          btn.disabled = true;
          try { await onConfirm(text); closeModal(); }
          catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

function renderReviewForm(shop, products) {
  const root = $('#user-shop-review-form');
  const intent = state.userShop.reviewIntent && String(state.userShop.reviewIntent.shopId) === String(shop.id)
    ? state.userShop.reviewIntent : null;
  const completed = state.orders.filter(o => /complete/i.test(String(o.status || '')) &&
    (!String(o.shopId || '') || String(o.shopId) === String(shop.id) || String(o.shopName || '') === String(shop.name || '')));
  if (!completed.length) { root.classList.add('hidden'); root.innerHTML = ''; return; }
  root.classList.remove('hidden');
  root.innerHTML = `
    <h4>${esc(t('userShop.reviewTitle'))}</h4>
    <p class="muted">${esc(t('userShop.reviewDesc'))}</p>
    <div class="grid two-col">
      <label>${esc(t('userShop.selectProduct'))}<select id="review-product">${products.map(p => `<option value="${esc(p.id)}" ${intent && String(intent.productId) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label>${esc(t('userShop.selectOrder'))}<select id="review-order">${completed.map(o => `<option value="${esc(o.id)}" ${intent && String(intent.orderId) === String(o.id) ? 'selected' : ''}>${esc(o.itemName)} · ${esc(o.id)}</option>`).join('')}</select></label>
    </div>
    <label>${esc(t('userShop.stars'))}<select id="review-stars"><option value="5">5</option><option value="4">4</option><option value="3">3</option><option value="2">2</option><option value="1">1</option></select></label>
    <label>${esc(t('userShop.reviewContent'))}<textarea id="review-content" rows="3" data-i18n-placeholder="userShop.reviewPlaceholder" placeholder="${esc(t('userShop.reviewPlaceholder'))}"></textarea></label>
    <button id="review-submit" class="btn btn-primary">${icon('check', 15)}<span>${esc(t('userShop.submitReview'))}</span></button>`;
  $('#review-submit').addEventListener('click', async e => {
    const productId = $('#review-product').value;
    const orderId = $('#review-order').value;
    const stars = Number($('#review-stars').value);
    const content = $('#review-content').value.trim();
    if (!productId || !orderId || !stars || !content) { toast(t('userShop.reviewRequired'), 'error'); return; }
    e.currentTarget.disabled = true;
    try {
      await api(`/api/user-shop/${encodeURIComponent(shop.id)}/review`, {
        method: 'POST', body: JSON.stringify({ productId, orderId, stars, content }),
      });
      toast(t('userShop.reviewSent'));
      state.userShop.reviewIntent = null;
      openUserShop(shop.id);
    } catch (err) { e.currentTarget.disabled = false; toast(err.message, 'error'); }
  });
}

function openOrderReviewModal(order) {
  const shopId = String(order.shopId || '');
  if (!shopId) { toast(t('orders.reviewNoShop'), 'error'); return; }

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="muted">${esc(t('userShop.reviewDesc'))}</p>
    <p class="review-order-context">${esc(t('userShop.reviewProduct', { name: order.itemName || '—' }))}</p>
    <label>${esc(t('userShop.stars'))}<select id="order-review-stars">
      <option value="5">5</option><option value="4">4</option><option value="3">3</option><option value="2">2</option><option value="1">1</option>
    </select></label>
    <label>${esc(t('userShop.reviewContent'))}<textarea id="order-review-content" rows="4" placeholder="${esc(t('userShop.reviewPlaceholder'))}"></textarea></label>`;
  openModal({
    title: t('userShop.reviewModalTitle'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('userShop.submitReview'), className: 'btn-primary', onClick: async btn => {
          const stars = Number(wrap.querySelector('#order-review-stars').value);
          const content = wrap.querySelector('#order-review-content').value.trim();
          if (!content) { toast(t('userShop.reviewRequired'), 'error'); return; }
          btn.disabled = true;
          try {
            await api(`/api/user-shop/${encodeURIComponent(shopId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ productId: String(order.productId || ''), orderId: String(order.id), stars, content }),
            });
            closeModal();
            toast(t('userShop.reviewSent'));
            await loadOrders();
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

function showUserShopReceipt(order) {
  const receipt = order || {};
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="muted">${esc(t('userShop.receiptSuccess'))}</p>
    <div class="accounts-box">${esc(t('userShop.receiptOrder', { id: receipt.id || '—' }))}\n${esc(t('userShop.receiptItem', { item: receipt.itemName || '—' }))}\n${esc(t('userShop.receiptShop', { shop: receipt.shopName || '—' }))}\n${esc(t('userShop.receiptQuantity', { count: num(receipt.quantity || 1) }))}\n${esc(t('userShop.receiptTotal', { total: priceLabel(receipt.total, receipt.currency) }))}</div>
    <p class="muted">${esc(t('userShop.receiptHistoryHint'))}</p>`;
  openModal({
    title: t('userShop.receiptTitle'),
    body: wrap,
    actions: [
      { label: t('orders.historyAction'), onClick: () => { closeModal(); switchView('orders'); } },
      { label: t('shop.close'), className: 'btn-primary', onClick: closeModal },
    ],
  });
}

function buyUserShopProduct(productId) {
  const d = state.userShop.detail;
  if (!d) return;
  const product = (d.products || []).find(p => p.id === productId);
  if (!product) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="muted">${esc(t('userShop.buyDesc', { name: product.name, price: priceLabel(product.price, product.currency, product.priceText) }))}</p>
    <label>${esc(t('shop.quantity'))}<input id="us-qty" type="number" min="1" max="${Number(product.stock) || 1}" value="1" /></label>`;
  openModal({
    title: t('userShop.buyTitle'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('userShop.buy'), className: 'btn-primary', onClick: async btn => {
          const quantity = Math.max(1, Number(wrap.querySelector('#us-qty').value) || 1);
          btn.disabled = true;
          try {
            const bought = await api(`/api/user-shop/${encodeURIComponent(d.shop.id)}/buy`, {
              method: 'POST', body: JSON.stringify({ productId, quantity }),
            });
            closeModal();
            showUserShopReceipt(bought.order || {
              itemName: product.name, shopName: d.shop.name, quantity,
              total: Number(product.price) * quantity, currency: product.currency,
              accounts: [],
            });
            await Promise.allSettled([refreshUser(), loadOrders()]);
            openUserShop(d.shop.id);
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

// ==================== ORDERS ====================
$('#orders-refresh').addEventListener('click', () => loadOrders());
$('#orders-download-all').addEventListener('click', () => downloadAllOrders());

/** Escape an toàn cho file text (không cần, text thuần) và format tiền theo currency đơn hàng. */
function orderExportTotal(o) {
  const total = Number(o.total) || 0;
  const unit = o.currency === 'acoin' ? 'ACOIN' : 'coin';
  return `${total} ${unit}`;
}

function orderExportAccounts(o) {
  const list = Array.isArray(o.accounts) ? o.accounts : String(o.accounts || '').split('\n').filter(Boolean);
  return list.length ? list.join('\n') : '(trống)';
}

/** Một đơn -> đoạn text dễ đọc. */
function orderToText(o) {
  const lines = [
    t('orders.exportOrder', { id: o.id }),
    t('orders.exportItem', { item: o.itemName || '—', qty: num(o.quantity) }),
    t('orders.exportShop', { shop: o.shopName || '—' }),
  ];
  if (o.sellerName) lines.push(t('orders.exportSeller', { seller: o.sellerName }));
  lines.push(
    t('orders.exportTotal', { total: orderExportTotal(o) }),
    t('orders.exportStatus', { status: statusLabel(String(o.status || 'completed')) }),
    t('orders.exportTime', { time: o.createdAt ? new Date(o.createdAt).toLocaleString('vi-VN') : '—' }),
    t('orders.exportAccounts'),
    orderExportAccounts(o),
  );
  return lines.join('\n');
}

function ordersToText(orders) {
  const stamp = new Date().toISOString().slice(0, 10);
  const body = (orders || []).map(orderToText).join('\n\n' + '-'.repeat(40) + '\n\n');
  return `${t('orders.exportTitle')}\n${t('orders.exportAllCount', { count: (orders || []).length })}\nNgày xuất: ${stamp}\n\n${body}\n`;
}

function downloadTextFile(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 0);
}

function safeFilename(name) {
  return String(name || 'don-hang').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'don-hang';
}

function downloadOrder(order) {
  if (!order) return;
  const content = `${t('orders.exportTitle')}\nNgày xuất: ${new Date().toISOString().slice(0, 10)}\n\n${orderToText(order)}\n`;
  downloadTextFile(`asynctas-${safeFilename(order.id)}.txt`, content);
}

function downloadAllOrders() {
  if (!state.orders || !state.orders.length) { toast(t('orders.empty'), 'error'); return; }
  downloadTextFile(`asynctas-lich-su-don-hang.txt`, ordersToText(state.orders));
}

// ==================== LUCKY SPIN ====================
// Không hiển thị % tỷ lệ trúng ở bất kỳ đâu (yêu cầu); trạng thái chỉ nói số lượt còn lại.
function renderLuckyPrize(prize) {
  if (!prize) return '';
  if (prize.type === 'token') {
    return `<b>${esc(t('lucky.congrats'))}</b>`
      + `<div class="lucky-prize">${esc(prize.label)}</div>`
      + `<div class="accounts-box" id="lucky-token-text">${esc(prize.token || '')}</div>`
      + `<p class="muted">${esc(t('lucky.tokenNote'))}</p>`
      + `<button class="btn btn-soft btn-sm" type="button" id="lucky-copy-token">${icon('copy', 14)}<span>${esc(t('lucky.copyToken'))}</span></button>`;
  }
  return `<b>${esc(t('lucky.congrats'))}</b><div class="lucky-prize">+${num(prize.coins)} coin</div>`;
}

function bindLuckyCopy(prize) {
  const copyBtn = $('#lucky-copy-token');
  if (copyBtn && prize && prize.token) {
    copyBtn.addEventListener('click', () => copyText(prize.token, copyBtn));
  }
}

function renderLuckyState(data) {
  const status = $('#lucky-status');
  const btn = $('#lucky-spin-btn');
  const result = $('#lucky-result');
  if (!btn) return;
  const spunToday = !!(data && data.spunToday);
  const linksOk = data && Number(data.linksToday) >= 1;
  if (spunToday) {
    if (status) status.textContent = t('lucky.doneToday');
    btn.disabled = true;
  } else if (!linksOk) {
    if (status) status.textContent = t('lucky.needLinks');
    btn.disabled = true;
  } else {
    if (status) status.textContent = t('lucky.ready');
    btn.disabled = false;
  }
  if (result && data && data.todayPrize) {
    result.innerHTML = renderLuckyPrize(data.todayPrize);
    result.classList.remove('hidden');
    bindLuckyCopy(data.todayPrize);
  }
}

async function loadLuckySpin() {
  const btn = $('#lucky-spin-btn');
  const status = $('#lucky-status');
  if (!btn) return;
  try {
    const data = await api('/api/lucky-spin');
    renderLuckyState(data);
  } catch (err) {
    if (status) status.textContent = '—';
    btn.disabled = true;
  }
}

$('#lucky-spin-btn')?.addEventListener('click', async () => {
  const btn = $('#lucky-spin-btn');
  const wheel = $('#lucky-wheel');
  const result = $('#lucky-result');
  const status = $('#lucky-status');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  if (wheel) wheel.classList.add('spinning');
  if (status) status.textContent = t('lucky.spinning');
  try {
    const data = await api('/api/lucky-spin/spin', { method: 'POST' });
    if (wheel) wheel.classList.remove('spinning');
    if (result) {
      result.innerHTML = renderLuckyPrize(data.prize);
      result.classList.remove('hidden');
    }
    bindLuckyCopy(data.prize);
    if (status) status.textContent = t('lucky.doneToday');
    refreshUser().catch(() => {});
  } catch (err) {
    if (wheel) wheel.classList.remove('spinning');
    if (result) {
      result.innerHTML = `<b class="danger">${esc(err.message || t('lucky.errorRetry'))}</b>`;
      result.classList.remove('hidden');
    }
    // Đồng bộ lại trạng thái thật (lượt quay được hoàn khi giao giải lỗi).
    loadLuckySpin().catch(() => {});
  }
});

async function loadOrders() {
  const root = $('#orders-list');
  if (!root) return;
  root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/orders/history');
    state.orders = data.orders || [];
    renderOrders();
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function renderOrders() {
  const root = $('#orders-list');
  if (!root) return;
  if (!state.orders.length) { root.innerHTML = `<div class="empty">${esc(t('orders.empty'))}</div>`; return; }
  root.innerHTML = state.orders.map(o => {
    const status = String(o.status || '');
    const isComplaint = /complain|appeal/i.test(status);
    // Đơn mua shop hệ thống chỉ xem/copy tài khoản, không có nút khiếu nại/duyệt của User Shop.
    const isShopPurchase = o.source === 'shop';
    const actions = isShopPurchase
      ? `<button class="btn btn-ghost btn-sm" type="button" data-order-download="${esc(o.id)}">${icon('download', 14)}<span>${esc(t('orders.download'))}</span></button>`
        + (Array.isArray(o.accounts) && o.accounts.length
          ? `<button class="btn btn-ghost btn-sm" type="button" data-order-shop-view="${esc(o.id)}">${icon('eye', 14)}<span>${esc(t('orders.view'))}</span></button>`
          : '')
      : `
          ${/pending/i.test(status) ? `<button class="btn btn-soft btn-sm" data-order-action="complete" data-id="${esc(o.id)}">${icon('check', 14)}<span>${esc(t('orders.complete'))}</span></button>` : ''}
          ${/complete|pending/i.test(status) ? `<button class="btn btn-soft btn-sm" data-order-action="review" data-id="${esc(o.id)}">${icon('star', 14)}<span>${esc(t('orders.review'))}</span></button>` : ''}
          ${o.sellerId ? `<button class="btn btn-ghost btn-sm" type="button" data-message-seller="${esc(o.sellerId)}" data-message-seller-name="${esc(o.shopName || '')}" data-message-seller-order="${esc(o.id)}">${icon('chat', 14)}<span>${esc(t('userShop.messageSeller'))}</span></button>` : ''}
          <button class="btn btn-ghost btn-sm" data-order-action="view" data-id="${esc(o.id)}">${icon('eye', 14)}<span>${esc(t('orders.view'))}</span></button>
          ${/pending/i.test(status) ? `<button class="btn btn-soft btn-sm" data-order-action="complain" data-id="${esc(o.id)}">${icon('complaint', 14)}<span>${esc(t('orders.complain'))}</span></button>` : ''}
          ${/pending/i.test(status) && !o.viewed ? `<button class="btn btn-danger btn-sm" data-order-action="return" data-id="${esc(o.id)}">${icon('refund', 14)}<span>${esc(t('orders.return'))}</span></button>` : ''}
          ${isComplaint && isSeller() ? `<button class="btn btn-soft btn-sm" data-order-action="appeal" data-id="${esc(o.id)}">${icon('appeal', 14)}<span>${esc(t('orders.appeal'))}</span></button>` : ''}
          <button class="btn btn-ghost btn-sm" type="button" data-order-download="${esc(o.id)}">${icon('download', 14)}<span>${esc(t('orders.download'))}</span></button>`;
    return `
      <div class="order-card">
        <div class="order-head">
          <span>${icon('package', 16)} ${esc(o.itemName)} ×${num(o.quantity)}</span>
          <b>${esc(priceLabel(o.total, o.currency))}</b>
        </div>
        <div class="order-meta">
          <span>${icon('store', 13)} ${esc(o.shopName || '—')}</span>
          ${o.sellerName ? `<span>${icon('seller', 13)} ${esc(o.sellerName)}${userBadgeHtml({ badge: o.sellerBadge })}</span>` : ''}
          <span class="pill">${esc(statusLabel(status))}</span>
          <span class="muted">${esc(o.createdAt ? new Date(o.createdAt).toLocaleString(getLanguage() === 'en' ? 'en-US' : 'vi-VN') : '—')}</span>
        </div>
        <div class="order-actions">${actions}</div>
      </div>`;
  }).join('');
  $$('[data-order-action]', root).forEach(btn => btn.addEventListener('click', () => handleOrderAction(btn.dataset.orderAction, btn.dataset.id)));
  $$('[data-order-download]', root).forEach(btn => btn.addEventListener('click', () => {
    const order = state.orders.find(x => String(x.id) === String(btn.dataset.orderDownload));
    downloadOrder(order);
  }));
  $$('[data-order-shop-view]', root).forEach(btn => btn.addEventListener('click', () => {
    const o = state.orders.find(x => String(x.id) === String(btn.dataset.orderShopView));
    if (!o) return;
    const accounts = Array.isArray(o.accounts) ? o.accounts : [];
    openModal({
      title: t('orders.viewTitle'),
      body: `<pre class="accounts-box">${esc(t('orders.viewBody', {
        id: o.id, item: o.itemName || '—', shop: o.shopName || '—', qty: num(o.quantity),
        total: priceLabel(o.total, o.currency), status: statusLabel(o.status || 'completed'),
      }))}</pre>
      ${accounts.length ? `<div class="accounts-box">${esc(accounts.join('\n'))}</div>` : ''}`,
      actions: [
        ...(accounts.length ? [{ label: t('shop.copyAll'), onClick: b => copyText(accounts.join('\n'), b) }] : []),
        { label: t('shop.close'), className: 'btn-primary', onClick: closeModal },
      ],
    });
  }));
  $$('[data-message-seller]', root).forEach(btn => btn.addEventListener('click', () => {
    const order = state.orders.find(x => String(x.id) === String(btn.dataset.messageSellerOrder));
    openChatWith(btn.dataset.messageSeller, btn.dataset.messageSellerName || t('userShop.messageSeller'), order && order.sellerBadge);
  }));
}

async function handleOrderAction(action, id) {
  const order = state.orders.find(o => o.id === id) || {};
  if (action === 'review') {
    // Đơn còn Chờ duyệt vẫn có nút Đánh giá: hoàn tất đơn trước rồi mở form.
    if (/pending/i.test(String(order.status || ''))) {
      try {
        await api(`/api/orders/${encodeURIComponent(id)}/complete`, { method: 'POST' });
        order.status = 'completed';
      } catch (err) {
        if (!/đã được xử lý/i.test(err.message || '')) { toast(err.message, 'error'); return; }
        order.status = 'completed';
      }
      renderOrders();
    }
    openOrderReviewModal(order);
    return;
  }
  if (action === 'view') {
    const accounts = order.accounts || [];
    try { await api(`/api/orders/${encodeURIComponent(id)}/view`, { method: 'POST' }); }
    catch (err) { toast(err.message, 'error'); return; }
    order.viewed = true;
    renderOrders();
    openModal({
      title: t('orders.viewTitle'),
      body: `<pre class="accounts-box">${esc(t('orders.viewBody', {
        id, item: order.itemName || '—', shop: order.shopName || '—', qty: num(order.quantity),
        total: priceLabel(order.total, order.currency), status: statusLabel(order.status),
      }))}</pre>
      ${accounts.length ? `<div class="accounts-box">${esc(accounts.join('\n'))}</div>` : ''}`,
      actions: [
        ...(accounts.length ? [{ label: t('shop.copyAll'), onClick: btn => copyText(accounts.join('\n'), btn) }] : []),
        { label: t('shop.close'), className: 'btn-primary', onClick: closeModal },
      ],
    });
    return;
  }
  if (action === 'complain' || action === 'appeal') {
    promptReviewText(action === 'appeal' ? t('orders.appeal') : t('orders.complain'), async reason => {
      await api(`/api/orders/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify({ reason }) });
      toast(t('orders.actionDone'));
      await loadOrders();
    });
    return;
  }
  if (action === 'return') {
    const refund = Math.floor((Number(order.total) || 0) * 0.9);
    const retained = Math.max(0, (Number(order.total) || 0) - refund);
    const wrap = document.createElement('div');
    wrap.innerHTML = `<p>${esc(t('orders.returnConfirm', {
      refund: priceLabel(refund, order.currency),
      retained: priceLabel(retained, order.currency),
    }))}</p>`;
    openModal({
      title: t('orders.returnConfirmTitle'),
      body: wrap,
      actions: [
        { label: t('auth.cancel'), onClick: closeModal },
        {
          label: t('orders.returnConfirmAction'), className: 'btn-danger', onClick: async btn => {
            btn.disabled = true;
            try {
              const result = await api(`/api/orders/${encodeURIComponent(id)}/return`, { method: 'POST' });
              await Promise.allSettled([loadOrders(), refreshUser()]);
              const refunded = Number(result.refund) || 0;
              const kept = Math.max(0, (Number(order.total) || 0) - refunded);
              const receipt = document.createElement('div');
              receipt.innerHTML = `<p>${esc(t('orders.returnResult', {
                refund: priceLabel(refunded, order.currency),
                retained: priceLabel(kept, order.currency),
                rate: Math.round(Number(result.refundRate || 0.9) * 100),
              }))}</p>`;
              closeModal();
              openModal({
                title: t('orders.returnResultTitle'),
                body: receipt,
                actions: [
                  { label: t('orders.historyAction'), className: 'btn-primary', onClick: () => { closeModal(); switchView('orders'); } },
                  { label: t('shop.close'), onClick: closeModal },
                ],
              });
            } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
          },
        },
      ],
    });
    return;
  }
  try {
    await api(`/api/orders/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    toast(t('orders.actionDone'));
    await Promise.all([loadOrders(), refreshUser()]);
  } catch (err) { toast(err.message, 'error'); }
}

// ==================== SELLER ====================
async function requestSeller() {
  try {
    const data = await api('/api/seller/request', { method: 'POST' });
    if (state.user) state.user.sellerStatus = data.status || 'pending';
    updateSellerChrome();
    toast(t('seller.requestSent'));
    if (state.view === 'seller') loadSeller();
  } catch (err) { toast(err.message, 'error'); }
}

$('#seller-request-btn').addEventListener('click', requestSeller);
$('#seller-refresh').addEventListener('click', () => loadSeller());
$$('#seller-revenue-tabs .tab').forEach(btn => btn.addEventListener('click', () => {
  state.seller.revenue = btn.dataset.revenue;
  $$('#seller-revenue-tabs .tab').forEach(x => x.classList.toggle('active', x === btn));
  if (state.seller.data) renderSellerDashboard(state.seller.data);
}));

async function loadSeller() {
  if (!state.user) return;
  const status = state.user.sellerStatus || 'none';
  const active = isSeller();
  const requestCard = $('#seller-request-card');
  const pending = $('#seller-pending-note');
  const content = $('#seller-dashboard-content');
  requestCard.classList.toggle('hidden', active);
  pending.classList.toggle('hidden', active || status !== 'pending');
  content.classList.toggle('hidden', !active);
  setText('#seller-status-pill', t(`seller.status.${status}`) || status);
  if (!active) return;
  try {
    const data = await api('/api/seller/dashboard');
    state.seller.data = data;
    renderSellerDashboard(data);
  } catch (err) {
    if (err.status === 403) {
      requestCard.classList.remove('hidden');
      pending.classList.remove('hidden');
      content.classList.add('hidden');
    } else toast(err.message, 'error');
  }
}

const SELLER_STATUS_KEYS = {
  pending: 'seller.statusPending', processing: 'seller.statusProcessing',
  completed: 'seller.statusCompleted', cancelled: 'seller.statusCancelled',
  complained: 'seller.statusComplained', returned: 'seller.statusReturned',
};

/** Card KPI đúng cấu trúc temp: icon/trend ở header, value+label ở body, footer riêng. */
function sellerKpi(type, iconName, label, value, sub, foot, tone, trend, extra = '') {
  return `<div class="card seller-kpi kpi-card kpi-${type}">
    <div class="kpi-header">
      <div class="kpi-icon-box ${tone || ''}"><span class="ico">${icon(iconName, 20)}</span></div>
      ${trend ? `<div class="kpi-trend ${trend}"><span class="ico">${icon(trend === 'up' ? 'arrowUp' : 'pending', 14)}</span></div>` : ''}
    </div>
    <div class="kpi-body">
      <div class="kpi-value">${value}</div>
      <div class="kpi-label">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</div>
    </div>
    ${foot ? `<div class="kpi-footer"><span class="kpi-gross">${foot}</span></div>` : ''}
    ${extra}
  </div>`;
}

function renderSellerDashboard(data) {
  const stats = data.stats || {};
  const orders = data.orders || {};
  const coin = `<span class="kpi-unit">${esc(t('topbar.coinShort'))}</span>`;
  const root = $('#seller-stats');
  if (root) root.innerHTML = [
    sellerKpi('revenue', 'wallet', t('seller.received'), `${num(stats.processedCoin)} <span class="kpi-unit">${esc(t('topbar.coinShort'))}</span>`,
      esc(t('seller.afterFee')), `${esc(t('seller.gross'))}: <strong>${num(stats.grossReceived)} ${coin}</strong>`, 'green', 'up'),
    sellerKpi('pending', 'pending', t('seller.pendingPayout'), `${num(stats.pendingCoin)} <span class="kpi-unit">${esc(t('topbar.coinShort'))}</span>`,
      esc(t('seller.payoutHold')), `${esc(t('seller.gross'))}: <strong>${num(stats.grossPending)} ${coin}</strong>`, 'orange', 'neutral'),
    sellerKpi('orders', 'receipt', t('seller.totalOrders'), num(stats.totalOrders), '',
      `<strong>${num(stats.pendingOrders)}</strong> ${esc(t('seller.pendingOrders'))}`, 'blue', 'up'),
    sellerKpi('products', 'package', t('seller.activeProducts'), num(stats.activeProducts), '',
      `<strong>${num(stats.inactiveProducts)}</strong> ${esc(t('seller.inactiveProducts'))}`, 'amber', 'up'),
    sellerKpi('stores', 'store', t('seller.totalShops'), num(stats.shops), '',
      esc(t('seller.allActive')), 'purple', 'up'),
    sellerKpi('quickactions', 'users', t('seller.stat.accountsImported'), num(stats.accountsImported), '', '', 'cyan', '', `
      <div class="quick-actions-grid">
        <button class="quick-action-btn" data-seller-modal="shop"><span data-i18n="seller.createShop">Tạo gian hàng</span></button>
        <button class="quick-action-btn" data-seller-modal="product"><span data-i18n="seller.addProduct">Thêm sản phẩm</span></button>
      </div>`),
  ].join('');
  const user = state.user || {};
  const displayName = user.displayName || user.username || user.name || '?';
  setText('#seller-user-name', displayName);
  const avatar = $('#seller-user-avatar');
  if (avatar) {
    const src = user.avatar || user.avatarUrl || user.photoURL;
    const seed = user.id || displayName;
    if (src) {
      avatar.innerHTML = `<img src="${esc(src)}" alt="" />`;
      fallbackAvatarOnError(avatar.querySelector('img'), seed, 32, avatar);
    } else {
      avatar.innerHTML = identiconHtml(seed, 32);
    }
  }
  setText('#seller-orders-summary', t('seller.ordersSummary', { total: num(orders.total), pending: num(orders.pending) }));
  renderRevenueChart(data.revenue || {}, state.seller.revenue);
  renderSellerStatusChart(orders.statusCounts || {});
  renderSellerLegacyStats(stats);
  renderSellerRecentOrders(orders.recent || []);
  renderSellerOrdersPanel();
  renderSellerProductsTable();
  renderSellerShops(data.shops || []);
  renderSellerShopFilter(data.shops || []);
  renderSellerDataSummary(data);
  bindSellerPanelButtons();
}

/** Giữ lại đủ 6 chỉ số thống kê cũ của Seller Dashboard. */
function renderSellerLegacyStats(stats) {
  const root = $('#seller-legacy-stats');
  if (!root) return;
  const keys = ['complainants', 'complaintPercent', 'completedOrders', 'completedPercent', 'returns', 'returnPercent'];
  root.innerHTML = keys.map(key => `<div class="seller-mini-stat">
    <b>${esc(stats[key] == null ? '0' : stats[key])}</b><small>${esc(t(`seller.stat.${key}`))}</small>
  </div>`).join('');
}

function renderRevenueChart(revenue, period) {
  const root = $('#seller-revenue-chart');
  if (!root) return;
  const rows = Array.isArray(revenue[period]) ? revenue[period] : [];
  if (!rows.length) { root.innerHTML = `<div class="empty">${esc(t('userShop.empty'))}</div>`; return; }
  const grossValues = rows.map(r => Number(r.value) || 0);
  const netValues = rows.map(r => Number(r.net) || 0);
  const max = Math.max(...grossValues, ...netValues, 1);
  const step = rows.length > 1 ? 520 / (rows.length - 1) : 0;
  const x = i => 40 + i * step;
  const y = v => 148 - (v / max) * 118;
  const line = values => values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
  const labelStep = Math.max(1, Math.ceil(rows.length / 8));
  const labels = rows.map((r, i) => (i % labelStep === 0 || i === rows.length - 1)
    ? `<text x="${x(i)}" y="174" text-anchor="middle">${esc(r.label)}</text>` : '').join('');
  const dots = grossValues.map((v, i) => `<circle cx="${x(i)}" cy="${y(v)}" r="3"><title>${esc(rows[i].label)}: ${num(v)}</title></circle>`).join('');
  root.innerHTML = `
    <svg viewBox="0 0 600 185" class="revenue-svg" role="img" aria-label="${esc(t('seller.revenueTitle'))}">
      <line x1="40" y1="148" x2="560" y2="148" class="chart-axis" />
      <polyline points="${line(grossValues)}" class="chart-line chart-gross" fill="none" />
      <polyline points="${line(netValues)}" class="chart-line chart-net" fill="none" />
      ${dots}${labels}
    </svg>`;
}

function renderSellerStatusChart(counts) {
  const root = $('#seller-status-chart');
  if (!root) return;
  const keys = ['pending', 'completed', 'complained', 'returned'];
  const values = keys.map(k => Number(counts[k]) || 0);
  const total = values.reduce((a, b) => a + b, 0);
  if (!total) { root.innerHTML = `<div class="empty">${esc(t('seller.noOrders'))}</div>`; return; }
  const circumference = 2 * Math.PI * 70;
  let offset = 0;
  const segments = keys.map((k, i) => {
    const length = (values[i] / total) * circumference;
    const seg = `<circle class="status-seg seg-${i}" cx="90" cy="90" r="70" fill="none" stroke-width="18"
      stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-offset}"
      transform="rotate(-90 90 90)"><title>${esc(t(SELLER_STATUS_KEYS[k]))}: ${values[i]}</title></circle>`;
    offset += length;
    return seg;
  }).join('');
  const legend = keys.map((k, i) => `<div class="status-legend-row"><i class="legend-dot seg-${i}"></i>
    <span>${esc(t(SELLER_STATUS_KEYS[k]))}</span><b>${num(values[i])}</b></div>`).join('');
  root.innerHTML = `<div class="donut-wrap">
    <svg viewBox="0 0 180 180" class="donut-svg" role="img" aria-label="${esc(t('seller.statusTitle'))}">
      <circle cx="90" cy="90" r="70" fill="none" class="donut-track" stroke-width="18" />
      ${segments}
      <text x="90" y="88" text-anchor="middle" class="donut-total">${num(total)}</text>
      <text x="90" y="106" text-anchor="middle" class="donut-caption">${esc(t('orders.total'))}</text>
    </svg>
    <div class="status-legend">${legend}</div>
  </div>`;
}

/** Bảng đơn gần đây trên tab tổng quan (đúng cột temp: ID / sản phẩm / giá / trạng thái). */
function sellerOrdersTableHtml(list) {
  if (!list.length) return `<div class="empty">${esc(t('seller.noOrders'))}</div>`;
  const rows = list.map(o => `<tr>
    <td class="order-id-cell">#${esc(String(o.id || '').slice(0, 6))}</td>
    <td class="product-name-cell">${esc(o.itemName)}</td>
    <td class="price-cell"><b>${num(o.sellerAmount || o.total)}</b> ${esc(t('topbar.coinShort'))}</td>
    <td><span class="status-pill ${esc(SELLER_STATUS_CLASS[o.status] || o.status)}">${esc(t(SELLER_STATUS_KEYS[o.status] || o.status))}</span></td>
  </tr>`).join('');
  return `<table class="data-table seller-table recent-orders-table"><thead><tr>
    <th>${esc(t('seller.orderId'))}</th><th>${esc(t('seller.productName'))}</th>
    <th>${esc(t('orders.total'))}</th><th>${esc(t('orders.status'))}</th>
  </tr></thead><tbody>${rows}</tbody></table>`;
}

function renderSellerRecentOrders(list) {
  const root = $('#seller-recent-orders');
  if (root) root.innerHTML = sellerOrdersTableHtml(list);
}

const SELLER_STATUS_CLASS = { pending: 'pending', processing: 'processing', completed: 'success', cancelled: 'cancelled', complained: 'warning', returned: 'warning' };

function sellerOrderCard(o) {
  const hold = Number(o.holdDays);
  const holdText = hold > 0 ? t('seller.holdDays', { days: num(hold) }) : '';
  return `<div class="order-card">
    <div class="order-card-header">
      <div class="order-id-group"><span class="order-id">#${esc(String(o.id || '').slice(0, 8))}</span>
        <span class="status-pill ${esc(SELLER_STATUS_CLASS[o.status] || o.status)}">${esc(t(SELLER_STATUS_KEYS[o.status] || o.status))}</span></div>
      <div class="order-date">${esc(sellerOrderDate(o.createdAt))}</div>
    </div>
    <div class="order-card-body">
      <div class="order-info-row">
        <div class="order-info-item"><span class="info-label">${esc(t('seller.productName'))}</span><span class="info-value">${esc(o.itemName)}</span></div>
        <div class="order-info-item"><span class="info-label">${esc(t('seller.buyer'))}</span><span class="info-value">${esc(o.buyer || '')}${userBadgeHtml({ badge: o.buyerBadge })}</span></div>
        <div class="order-info-item"><span class="info-label">${esc(t('seller.qty'))}</span><span class="info-value">${num(o.quantity || 1)}</span></div>
        <div class="order-info-item"><span class="info-label">${esc(t('seller.sellerReceived'))}</span><span class="info-value price-highlight">${num(o.sellerAmount || o.total)} ${esc(t('topbar.coinShort'))}</span></div>
        <div class="order-info-item"><span class="info-label">${esc(t('seller.gross'))}</span><span class="info-value">${num(o.total)} ${esc(t('topbar.coinShort'))}</span></div>
      </div>
      ${holdText ? `<div class="hold-time-bar"><span class="ico">${icon('pending', 14)}</span>${esc(holdText)}</div>` : ''}
      <button class="btn btn-ghost btn-sm btn-message" type="button"
        data-message-order="${esc(o.id || '')}" data-chat-user="${esc(o.buyerId || '')}" data-chat-name="${esc(o.buyer || '')}">
        <span class="ico">${icon('chat', 14)}</span><span>${esc(t('seller.messageBuyer'))}</span>
      </button>
    </div>
  </div>`;
}

function sellerOrderDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')} ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

/** Tab "Đơn hàng" — card đơn hàng theo temp, lọc theo mã/trạng thái. */
function renderSellerOrdersPanel() {
  const root = $('#seller-orders-panel-table');
  if (!root) return;
  const query = String($('#seller-order-search')?.value || '').trim().toLowerCase();
  const status = $('#seller-order-status')?.value || '';
  const list = (((state.seller.data || {}).orders || {}).recent || []).filter(o =>
    (!query || String(o.id || '').toLowerCase().includes(query) || String(o.itemName || '').toLowerCase().includes(query)) &&
    (!status || o.status === status));
  root.innerHTML = list.length ? list.map(sellerOrderCard).join('') : `<div class="empty">${esc(t('seller.noOrders'))}</div>`;
  $$('[data-message-order]', root).forEach(btn => btn.addEventListener('click', () => {
    const buyerId = String(btn.dataset.chatUser || '');
    if (!buyerId) { toast(t('chat.noContacts'), 'error'); return; }
    const order = list.find(x => String(x.id) === String(btn.dataset.messageOrder));
    openChatWith(buyerId, btn.dataset.chatName || t('seller.buyer'), order && order.buyerBadge);
  }));
}

/** Nạp danh sách sản phẩm của mọi shop seller cho bảng quản lý. */
async function loadSellerProductsTable() {
  const root = $('#seller-products');
  if (!root) return;
  const shops = ((state.seller.data || {}).shops) || [];
  if (!shops.length) { root.innerHTML = `<div class="empty">${esc(t('seller.noShops'))}</div>`; return; }
  try {
    const groups = await Promise.all(shops.map(async s => {
      const data = await api(`/api/seller/shop/${encodeURIComponent(s.id)}/products`);
      return (data.products || []).map(p => ({ ...p, shopId: s.id, shopName: s.name }));
    }));
    const soldByItem = (state.seller.data || {}).soldByItem || {};
    state.seller.products = groups.flat().map(p => ({ ...p, sold: Number(soldByItem[p.id]) || 0 }));
    renderSellerProductsTable();
  } catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

function renderSellerProductsTable() {
  const root = $('#seller-products');
  if (!root) return;
  const products = state.seller.products || [];
  const query = String($('#seller-product-search')?.value || '').trim().toLowerCase();
  const status = $('#seller-product-status')?.value || '';
  const shopId = $('#seller-product-shop-filter')?.value || '';
  const rowsData = products.filter(p =>
    (!query || String(p.name || '').toLowerCase().includes(query)) &&
    (!status || (status === 'active' ? p.active !== false : status === 'inactive' ? p.active === false : Number(p.sold) > 0)) &&
    (!shopId || p.shopId === shopId));
  const desc = $('#seller-products-desc');
  if (desc) setText(desc, t('seller.productsCount', { total: num(products.length), active: num(products.filter(p => p.active !== false).length) }));
  if (!rowsData.length) { root.innerHTML = `<div class="empty">${esc(t('seller.productEmpty'))}</div>`; return; }
  const rows = rowsData.map(p => `<tr>
    <td class="td-checkbox"><input type="checkbox" aria-label="${esc(p.name)}" /></td>
    <td class="product-info-cell">
      ${(() => { const img = p.logoUrl || p.imageUrl || ''; return `<div class="${img ? 'product-img-thumb' : 'product-img-placeholder'}">${img ? `<img src="${esc(img)}" alt="" onerror="this.style.display='none'" />` : `<span>${esc(String(p.name || '?').trim().charAt(0).toUpperCase())}</span>`}</div>`; })()}
      <div class="product-name-info"><strong>${esc(p.name)}</strong><small>${esc(p.description || '')}</small></div>
    </td>
    <td><span class="store-tag">${esc(p.shopName || '')}</span></td>
    <td class="price-cell">${esc(priceLabel(p.price, p.currency, p.priceText))}</td>
    <td><span class="${Number(p.stock) > 0 ? 'stock-ok' : 'stock-out'}">${num(p.stock)}</span></td>
    <td>${num(p.sold)}</td>
    <td><span class="status-pill ${Number(p.stock) <= 0 ? 'status-sold' : p.active === false ? 'status-inactive' : 'status-active'}">${esc(t(Number(p.stock) <= 0 ? 'seller.statusSold' : p.active === false ? 'seller.statusInactive' : 'seller.statusActive'))}</span></td>
    <td class="actions-cell">
      <button class="btn-icon-action edit" data-edit-product="${esc(p.id)}" title="${esc(t('seller.editProduct'))}"><span class="ico">${icon('settings', 16)}</span></button>
      <button class="btn-icon-action accounts" data-import-accounts="${esc(p.id)}" title="${esc(t('seller.importAccounts'))}"><span class="ico">${icon('plus', 16)}</span></button>
      <button class="btn-icon-action toggle ${p.active === false ? 'resume' : ''}" data-toggle-product="${esc(p.id)}" title="${esc(t(p.active === false ? 'seller.resumeSelling' : 'seller.stopSelling'))}"><span class="ico">${icon(p.active === false ? 'check' : 'close', 16)}</span></button>
      <button class="btn-icon-action danger" data-delete-product="${esc(p.id)}" title="${esc(t('seller.deleteProduct'))}"><span class="ico">${icon('trash', 16)}</span></button>
    </td>
  </tr>`).join('');
  root.innerHTML = `<table class="data-table products-table"><thead><tr>
    <th class="th-checkbox"><input type="checkbox" id="seller-products-check-all" /></th>
    <th>${esc(t('seller.productName'))}</th><th>${esc(t('seller.navShops'))}</th>
    <th>${esc(t('seller.priceText'))}</th><th>${esc(t('seller.stock'))}</th>
    <th>${esc(t('seller.sold'))}</th><th>${esc(t('orders.status'))}</th>
    <th>${esc(t('seller.actions'))}</th>
  </tr></thead><tbody>${rows}</tbody></table>`;
  $$('[data-import-accounts]', root).forEach(btn => btn.addEventListener('click', () => showImportAccountsModal(btn.dataset.importAccounts)));
  $$('[data-edit-product]', root).forEach(btn => btn.addEventListener('click', () => showEditProductModal(btn.dataset.editProduct)));
  $$('[data-toggle-product]', root).forEach(btn => btn.addEventListener('click', () => updateSellerProduct(btn.dataset.toggleProduct, '/toggle')));
  $$('[data-delete-product]', root).forEach(btn => btn.addEventListener('click', () => {
    const p = products.find(x => x.id === btn.dataset.deleteProduct);
    if (!p || !window.confirm(t('seller.confirmDeleteProduct', { name: p.name }))) return;
    updateSellerProduct(p.id, '/delete', 'seller.productDeleted');
  }));
}

async function updateSellerProduct(productId, suffix, successKey) {
  try {
    await api(`/api/seller/product/${encodeURIComponent(productId)}${suffix}`, { method: 'POST', body: '{}' });
    toast(t(successKey || 'seller.productUpdated'));
    await loadSellerProductsTable();
    await loadSeller();
  } catch (err) { toast(err.message, 'error'); }
}

function showEditProductModal(productId) {
  const p = (state.seller.products || []).find(x => x.id === productId);
  if (!p) return;
  const wrap = document.createElement('div');
  wrap.className = 'edit-product-form';
  wrap.innerHTML = `
    <label class="form-group"><span>${esc(t('seller.productName'))}</span><input id="edit-product-name" class="form-control" value="${esc(p.name)}" /></label>
    <label class="form-group"><span>${esc(t('seller.productLogo'))}</span><input id="edit-product-logo" class="form-control" type="url" value="${esc(p.logoUrl || '')}" placeholder="https://..." /></label>
    <label class="form-group"><span>${esc(t('seller.productDesc'))}</span><textarea id="edit-product-desc" class="form-control" rows="3">${esc(p.description || '')}</textarea></label>
    <label class="form-group"><span>${esc(t('seller.priceText'))}</span><input id="edit-product-price" class="form-control" value="${esc(priceLabel(p.price, p.currency, p.priceText))}" /></label>`;
  openModal({
    title: t('seller.editProduct'),
    body: wrap,
    actions: [
      { label: t('shop.close'), className: 'btn-ghost', onClick: closeModal },
      { label: t('admin.save'), className: 'btn-primary', onClick: async btn => {
        btn.disabled = true;
        try {
          await api(`/api/seller/product/${encodeURIComponent(p.id)}`, {
            method: 'POST',
            body: JSON.stringify({
              name: wrap.querySelector('#edit-product-name').value,
              description: wrap.querySelector('#edit-product-desc').value,
              logoUrl: wrap.querySelector('#edit-product-logo').value.trim(),
              priceText: wrap.querySelector('#edit-product-price').value,
            }),
          });
          toast(t('seller.productUpdated'));
          closeModal();
          await loadSellerProductsTable();
          await loadSeller();
        } catch (err) { toast(err.message, 'error'); }
        finally { btn.disabled = false; }
      } },
    ],
  });
}

function renderSellerShopFilter(shops) {
  const select = $('#seller-product-shop-filter');
  if (!select) return;
  const previous = select.value;
  const all = `<option value="">${esc(t('seller.allShops'))}</option>`;
  select.innerHTML = all + shops.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  if (previous && shops.some(s => s.id === previous)) select.value = previous;
}

/** Modal "Nhập tài khoản" giống temp: dán nhiều dòng, nạp vào kho hiện tại. */
function showImportAccountsModal(productId) {
  const product = (state.seller.products || []).find(p => p.id === productId);
  if (!product) return;
  const wrap = document.createElement('div');
  wrap.className = 'import-accounts-form';
  wrap.innerHTML = `<p class="muted">${esc(t('seller.importHint'))}</p>
    <label class="form-group"><span>${esc(t('seller.accountsText'))}</span>
      <textarea id="import-accounts-text" class="form-control" rows="6" placeholder="mail|pass"></textarea></label>
    <div id="import-accounts-count" class="pill"></div>`;
  const field = wrap.querySelector('#import-accounts-text');
  const maxLines = Math.min(2000, Math.max(1, Number(product.maxLines) || 2000));
  const updateCount = () => {
    const count = String(field.value || '').split('\n').filter(x => x.trim()).length;
    setText('#import-accounts-count', t('seller.linesCount', { count: num(count), max: num(maxLines) }), wrap);
  };
  field.addEventListener('input', updateCount);
  updateCount();
  openModal({
    title: `${t('seller.importAccounts')} — ${product.name}`,
    body: wrap,
    actions: [
      { label: t('shop.close'), className: 'btn-ghost', onClick: closeModal },
      { label: t('seller.importAccountsBtn'), className: 'btn-primary', onClick: async btn => {
        const accountsText = String(field.value || '');
        const lines = accountsText.split('\n').filter(x => x.trim()).length;
        if (!lines) { toast(t('seller.noAccounts'), 'error'); return; }
        if ((Number(product.stock) || 0) + lines > maxLines) { toast(t('seller.tooManyLines', { max: num(maxLines) }), 'error'); return; }
        btn.disabled = true;
        try {
          await api(`/api/seller/product/${encodeURIComponent(productId)}/accounts`, {
            method: 'POST', body: JSON.stringify({ accountsText }),
          });
          toast(t('seller.accountsImported'));
          closeModal();
          await loadSeller();
          await loadSellerProductsTable();
        } catch (err) { toast(err.message, 'error'); }
        finally { btn.disabled = false; }
      } },
    ],
  });
  field.focus();
}

/** Modal tạo/sửa gian hàng — thay thế form inline để giống temp (chỉ còn nút trong panel). */
function showCreateShopModal(shop) {
  const editing = !!(shop && shop.id);
  const wrap = document.createElement('div');
  wrap.className = 'seller-create-form';
  wrap.innerHTML = `
    <label class="form-group"><span>${esc(t('seller.shopName'))}</span><input id="cp-shop-name" class="form-control" value="${esc(shop?.name || '')}" /></label>
    <label class="form-group"><span>${esc(t('seller.shopDesc'))}</span><textarea id="cp-shop-desc" class="form-control" rows="2">${esc(shop?.description || '')}</textarea></label>
    <div class="form-row">
      <label class="form-group"><span>${esc(t('seller.logoUrl'))}</span><input id="cp-shop-logo" class="form-control" type="url" value="${esc(shop?.logoUrl || '')}" placeholder="https://..." /></label>
      <label class="form-group"><span>${esc(t('seller.backgroundUrl'))}</span><input id="cp-shop-bg" class="form-control" type="url" value="${esc(shop?.backgroundUrl || '')}" placeholder="https://..." /></label>
    </div>`;
  openModal({
    title: t(editing ? 'seller.editShop' : 'seller.createShopNew'),
    className: 'seller-modal',
    body: wrap,
    actions: [
      { label: t('seller.cancel'), className: 'btn-ghost', onClick: closeModal },
      { label: t(editing ? 'seller.saveShopBtn' : 'seller.createShopBtn'), className: 'btn-primary', onClick: async btn => {
        const name = wrap.querySelector('#cp-shop-name').value.trim();
        if (name.length < 2) { toast(t('seller.shopName'), 'error'); return; }
        btn.disabled = true;
        try {
          await api(editing ? `/api/seller/shop/${encodeURIComponent(shop.id)}` : '/api/seller/shop', {
            method: 'POST',
            body: JSON.stringify({
              name,
              description: wrap.querySelector('#cp-shop-desc').value.trim(),
              logoUrl: wrap.querySelector('#cp-shop-logo').value.trim(),
              backgroundUrl: wrap.querySelector('#cp-shop-bg').value.trim(),
            }),
          });
          toast(t(editing ? 'seller.shopUpdated' : 'seller.shopCreated'));
          closeModal();
          await loadSeller();
          await loadSellerProductsTable();
        } catch (err) { toast(err.message, 'error'); }
        finally { btn.disabled = false; }
      } },
    ],
  });
}

/** Modal “Thêm sản phẩm” đúng(temp): bấm nút là mở form, không cuộn xuống cuối trang. */
function showCreateProductModal() {
  const shops = ((state.seller.data || {}).shops) || [];
  const wrap = document.createElement('div');
  wrap.className = 'seller-create-form';
  if (!shops.length) {
    wrap.innerHTML = `<div class="empty">${esc(t('seller.noShopsForProduct'))}</div>`;
    openModal({
      title: t('seller.addProductModalTitle'), className: 'seller-modal', body: wrap,
      actions: [
        { label: t('seller.cancel'), className: 'btn-ghost', onClick: closeModal },
        { label: t('seller.createShopNew'), className: 'btn-primary', onClick: () => { closeModal(); showCreateShopModal(); } },
      ],
    });
    return;
  }
  wrap.innerHTML = `
    <label class="form-group"><span>${esc(t('seller.selectShop'))}</span>
      <select id="cp-product-shop" class="form-control">${shops.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></label>
    <div class="form-row">
      <label class="form-group"><span>${esc(t('seller.productName'))}</span><input id="cp-product-name" class="form-control" /></label>
      <label class="form-group"><span>${esc(t('seller.priceText'))}</span><input id="cp-product-price" class="form-control" placeholder="$100" />
        <small class="muted">${esc(t('seller.priceHint'))}</small></label>
    </div>
    <label class="form-group"><span>${esc(t('seller.productLogo'))}</span><input id="cp-product-logo" class="form-control" type="url" placeholder="https://..." /></label>
    <label class="form-group"><span>${esc(t('seller.productDesc'))}</span><textarea id="cp-product-desc" class="form-control" rows="2"></textarea></label>
    <label class="form-group"><span>${esc(t('seller.accountsText'))}</span><textarea id="cp-product-accounts" class="form-control" rows="5" data-i18n-placeholder="seller.accountsPlaceholder" placeholder="mail|pass"></textarea></label>
    <div class="two-inline">
      <label class="form-group"><span>${esc(t('seller.maxLines'))}</span><input id="cp-product-maxlines" class="form-control" type="number" min="1" max="2000" value="2000" /></label>
      <span id="cp-product-count" class="pill"></span>
    </div>`;
  const accounts = wrap.querySelector('#cp-product-accounts');
  const maxInput = wrap.querySelector('#cp-product-maxlines');
  const updateCount = () => {
    const count = String(accounts.value || '').split('\n').filter(x => x.trim()).length;
    const max = Math.min(2000, Math.max(1, Number(maxInput.value) || 2000));
    setText(wrap.querySelector('#cp-product-count'), t('seller.linesCount', { count: num(count), max: num(max) }));
  };
  accounts.addEventListener('input', updateCount);
  maxInput.addEventListener('input', updateCount);
  updateCount();
  openModal({
    title: t('seller.addProductModalTitle'), className: 'seller-modal', body: wrap,
    actions: [
      { label: t('seller.cancel'), className: 'btn-ghost', onClick: closeModal },
      { label: t('seller.createProductBtn'), className: 'btn-primary', onClick: async btn => {
        const name = wrap.querySelector('#cp-product-name').value.trim();
        const priceText = wrap.querySelector('#cp-product-price').value.trim();
        const accountsText = accounts.value;
        const lines = String(accountsText).split('\n').filter(x => x.trim()).length;
        const maxLines = Math.min(2000, Math.max(1, Number(maxInput.value) || 2000));
        if (name.length < 2) { toast(t('seller.productName'), 'error'); return; }
        if (!priceText) { toast(t('seller.priceText'), 'error'); return; }
        if (!lines) { toast(t('seller.noAccounts'), 'error'); return; }
        if (lines > maxLines) { toast(t('seller.tooManyLines', { max: num(maxLines) }), 'error'); return; }
        btn.disabled = true;
        try {
          await api(`/api/seller/shop/${encodeURIComponent(wrap.querySelector('#cp-product-shop').value)}/product`, {
            method: 'POST',
            body: JSON.stringify({
              name, priceText, accountsText, maxLines,
              logoUrl: wrap.querySelector('#cp-product-logo').value.trim(),
              description: wrap.querySelector('#cp-product-desc').value.trim(),
            }),
          });
          toast(t('seller.productCreated'));
          closeModal();
          await loadSeller();
          await loadSellerProductsTable();
        } catch (err) { toast(err.message, 'error'); }
        finally { btn.disabled = false; }
      } },
    ],
  });
}

/** Nút “Thêm sản phẩm / Tạo gian hàng” ở panel lẫn quick-action đều mở modal. */
document.addEventListener('click', e => {
  const trigger = e.target.closest('[data-seller-modal]');
  if (!trigger) return;
  e.preventDefault();
  if (trigger.dataset.sellerModal === 'shop') showCreateShopModal();
  if (trigger.dataset.sellerModal === 'product') showCreateProductModal();
});

function renderSellerShops(shops) {
  const root = $('#seller-shops');
  const select = $('#seller-product-shop');
  const previous = select.value;
  select.innerHTML = shops.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  if (previous && shops.some(s => s.id === previous)) select.value = previous;
  if (!shops.length) { root.innerHTML = `<div class="empty">${esc(t('seller.noShops'))}</div>`; return; }
  root.innerHTML = shops.map(s => `
    <div class="store-card">
      <div class="store-banner" style="${cssUrl(s.backgroundUrl) ? `background-image:url("${cssUrl(s.backgroundUrl)}")` : ''}"></div>
      <div class="store-card-body">
        <div class="store-card-top">
          ${s.logoUrl
            ? `<img class="store-logo" src="${esc(s.logoUrl)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'store-logo placeholder',innerHTML:window.icons.icon('store',22)}))" />`
            : `<span class="store-logo placeholder"><span class="ico">${icon('store', 22)}</span></span>`}
          <span class="status-badge active"><span></span>${esc(t('seller.statusActive'))}</span>
        </div>
        <h3 class="store-name">${esc(s.name)}</h3>
        <p class="store-desc">${esc(s.description || t('seller.noShops'))}</p>
        <div class="store-metrics">
          <div class="metric-item"><b>${num(s.productCount)}</b><small>${esc(t('seller.navProducts'))}</small></div>
          <div class="metric-item"><b>${num((state.seller.data || {}).soldByItem ? Object.values((state.seller.data || {}).soldByItem).reduce((a, b) => a + (Number(b) || 0), 0) : 0)}</b><small>${esc(t('seller.sold'))}</small></div>
        </div>
        <div class="store-actions">
          <button class="btn btn-ghost btn-sm btn-action edit" data-shop-edit="${esc(s.id)}">${icon('settings', 14)}<span>${esc(t('admin.edit'))}</span></button>
          <button class="btn btn-primary btn-sm btn-action primary" data-shop-products="${esc(s.id)}">${icon('eye', 14)}<span>${esc(t('seller.viewProducts'))}</span></button>
          <button class="btn btn-ghost btn-sm btn-action danger" data-shop-delete="${esc(s.id)}">${icon('trash', 14)}</button>
        </div>
      </div>
    </div>`).join('');
  $$('[data-bg]', root).forEach(el => {
    if (el.dataset.bg) el.style.backgroundImage = `url("${String(el.dataset.bg).replace(/"/g, '%22')}")`;
  });
  $$('[data-shop-products]', root).forEach(btn => btn.addEventListener('click', () => showSellerProducts(btn.dataset.shopProducts)));
  $$('[data-shop-delete]', root).forEach(btn => btn.addEventListener('click', async () => {
    const shop = shops.find(s => s.id === btn.dataset.shopDelete);
    if (!shop || !window.confirm(t('seller.confirmDeleteShop', { name: shop.name }))) return;
    try {
      await api(`/api/seller/shop/${encodeURIComponent(shop.id)}/delete`, { method: 'POST', body: '{}' });
      toast(t('seller.shopDeleted'));
      await loadSeller();
      await loadSellerProductsTable();
    } catch (err) { toast(err.message, 'error'); }
  }));
  $$('[data-shop-edit]', root).forEach(btn => btn.addEventListener('click', () => {
    const shop = shops.find(s => s.id === btn.dataset.shopEdit);
    if (shop) showCreateShopModal(shop);
  }));
}

/** Nút “Xem sản phẩm” trên store card: chuyển sang tab Sản phẩm và lọc theo shop đó. */
function showSellerProducts(shopId) {
  const filter = $('#seller-product-shop-filter');
  if (filter) filter.value = shopId;
  const search = $('#seller-product-search');
  if (search) search.value = '';
  const status = $('#seller-product-status');
  if (status) status.value = '';
  showSellerPanel('products');
  renderSellerProductsTable();
}

$('#seller-shop-form').addEventListener('submit', async e => {
  e.preventDefault();
  const id = $('#seller-shop-id').value;
  const shops = (state.seller.data && state.seller.data.shops) || [];
  if (!id && shops.length >= 3) { toast(t('seller.shopLimit'), 'error'); return; }
  const payload = {
    name: $('#seller-shop-name').value.trim(),
    description: $('#seller-shop-desc').value.trim(),
    logoUrl: $('#seller-shop-logo').value.trim(),
    backgroundUrl: $('#seller-shop-bg').value.trim(),
  };
  if (!payload.name) return;
  const btn = $('#seller-shop-submit');
  btn.disabled = true;
  try {
    await api(id ? `/api/seller/shop/${encodeURIComponent(id)}` : '/api/seller/shop', {
      method: 'POST', body: JSON.stringify(payload),
    });
    toast(t(id ? 'seller.shopUpdated' : 'seller.shopCreated'));
    e.target.reset();
    $('#seller-shop-id').value = '';
    labelButton($('#seller-shop-submit'), 'seller.createShopBtn');
    labelButton($('#seller-shop-form-title'), 'seller.createShop');
    loadSeller();
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

$('#seller-product-accounts').addEventListener('input', updateSellerLinesCount);
$('#seller-product-maxlines').addEventListener('input', updateSellerLinesCount);

function updateSellerLinesCount() {
  const lines = $('#seller-product-accounts').value.split('\n').filter(x => x.trim()).length;
  const max = Math.min(2000, Math.max(1, Number($('#seller-product-maxlines').value) || 2000));
  setText('#seller-lines-count', t('seller.linesCount', { count: num(lines), max: num(max) }));
}

$('#seller-product-form').addEventListener('submit', async e => {
  e.preventDefault();
  const shopId = $('#seller-product-shop').value;
  const accountsText = $('#seller-product-accounts').value;
  const lines = accountsText.split('\n').filter(x => x.trim()).length;
  const maxLines = Math.min(2000, Math.max(1, Number($('#seller-product-maxlines').value) || 2000));
  if (!lines) { toast(t('seller.noAccounts'), 'error'); return; }
  if (lines > maxLines) { toast(t('seller.tooManyLines', { max: num(maxLines) }), 'error'); return; }
  const btn = $('#seller-product-submit');
  btn.disabled = true;
  try {
    await api(`/api/seller/shop/${encodeURIComponent(shopId)}/product`, {
      method: 'POST',
      body: JSON.stringify({
        name: $('#seller-product-name').value.trim(),
        description: $('#seller-product-desc').value.trim(),
        priceText: $('#seller-product-price').value.trim(),
        accountsText,
        maxLines,
      }),
    });
    toast(t('seller.productCreated'));
    $('#seller-product-name').value = '';
    $('#seller-product-desc').value = '';
    $('#seller-product-price').value = '';
    $('#seller-product-accounts').value = '';
    updateSellerLinesCount();
    await loadSeller();
    await loadSellerProductsTable();
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

// Bộ lọc bảng sản phẩm theo đúng giao diện temp.
['#seller-product-search', '#seller-product-status', '#seller-product-shop-filter'].forEach(sel => {
  const el = $(sel);
  if (el) el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', renderSellerProductsTable);
});

/** 6 ô tổng hợp dữ liệu trong tab "Xuất dữ liệu" của temp. */
function renderSellerDataSummary(data) {
  const root = $('#seller-data-summary');
  if (!root) return;
  const stats = data.stats || {};
  const orders = data.orders || {};
  const shops = data.shops || [];
  const items = [
    [t('seller.summaryProducts'), num((state.seller.products || []).length || stats.activeProducts), ''],
    [t('seller.summaryOrders'), num(orders.total), ''],
    [t('seller.summaryRevenue'), `${num(stats.processedCoin)} ${t('topbar.coinShort')}`, 'highlight'],
    [t('seller.summaryPending'), `${num(stats.pendingCoin)} ${t('topbar.coinShort')}`, 'pending'],
    [t('seller.summaryActiveProducts'), num(stats.activeProducts), ''],
    [t('seller.summaryActiveShops'), num(shops.length), ''],
  ];
  root.innerHTML = `<h3 class="summary-title">${esc(t('seller.dataSummary'))}</h3>
    <div class="summary-cards">${items.map(([label, value, tone]) => `<div class="summary-item ${tone}">
      <span class="summary-label">${esc(label)}</span><span class="summary-value">${esc(value)}</span>
    </div>`).join('')}</div>`;
  const hints = [
    ['#export-products-hint', 'seller.exportProductsHint', (state.seller.products || []).length],
    ['#export-orders-hint', 'seller.exportOrdersHint', (orders.recent || []).length],
    ['#export-shops-hint', 'seller.exportShopsHint', shops.length],
  ];
  hints.forEach(([sel, key, count]) => {
    const el = $(sel);
    if (el) setText(el, `${t(key)} · ${num(count)}`);
  });
}

['#seller-order-search', '#seller-order-status'].forEach(sel => {
  const el = $(sel);
  if (el) el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', renderSellerOrdersPanel);
});

/** Xuất CSV dùng chung cho 4 nút trong tab "Xuất dữ liệu". */
function downloadSellerCsv(filename, rows) {
  const csv = '\uFEFF' + rows.map(row => row.map(v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
  toast(t('seller.exported'));
}

$('#export-products-btn').addEventListener('click', async () => {
  if (!(state.seller.products || []).length) await loadSellerProductsTable();
  const rows = [['ID', 'Product', 'Shop', 'Price', 'Stock', 'Status'], ...(state.seller.products || []).map(p => [
    p.id, p.name, p.shopName, priceLabel(p.price, p.currency, p.priceText), p.stock,
    t(p.active === false ? 'seller.statusInactive' : 'seller.statusActive'),
  ])];
  downloadSellerCsv('seller-products.csv', rows);
});

$('#export-orders-btn').addEventListener('click', () => {
  const orders = ((state.seller.data || {}).orders || {}).recent || [];
  const rows = [['ID', 'Product', 'Buyer', 'Total', 'Status'], ...orders.map(o => [
    o.id, o.itemName, o.buyer, o.total, t(SELLER_STATUS_KEYS[o.status] || o.status),
  ])];
  downloadSellerCsv('seller-orders.csv', rows);
});

$('#export-shops-btn').addEventListener('click', () => {
  const shops = ((state.seller.data || {}).shops) || [];
  const rows = [['ID', 'Shop', 'Description', 'Products'], ...shops.map(s => [
    s.id, s.name, s.description, s.productCount,
  ])];
  downloadSellerCsv('seller-shops.csv', rows);
});

$('#export-revenue-btn').addEventListener('click', () => {
  const revenue = ((state.seller.data || {}).revenue) || {};
  const rowsList = Array.isArray(revenue[state.seller.revenue]) ? revenue[state.seller.revenue] : [];
  const rows = [['Period', 'Gross', 'Net'], ...rowsList.map(r => [
    r.label, r.value, r.net == null ? Math.round((Number(r.value) || 0) * 0.9) : r.net,
  ])];
  downloadSellerCsv('seller-revenue.csv', rows);
});

// ==================== BUY DEVICE / TASKS / STATUS / GIFTS / LB / TRANSFER ====================
/** Tab Buy Cloud đang chọn: provider + backend (VM có CTVM/AutoBuy). */
function cloudSelection() {
  const tab = $('#cloud-provider-tabs .cloud-provider-tab.active');
  return {
    provider: String((tab && tab.dataset.cloudProvider) || 'VM').toUpperCase(),
    backend: String((tab && tab.dataset.cloudBackend) || 'hanami').toLowerCase(),
  };
}

function syncCloudMode() {
  const { provider, backend } = cloudSelection();
  const isUg = provider === 'UG';
  const isVm = provider === 'VM';
  const isCtvm = isVm && backend === 'ctvm';
  const isUgBackend = isUg && backend === 'ug';
  
  $('#cloud-server-wrap')?.classList.toggle('hidden', !isUg);
  // VM/VS lấy được link share; UGPhone dùng Local Storage nên không share.
  $('#cloud-share-wrap')?.classList.toggle('hidden', isUg);
  
  const input = $('#cloud-input');
  if (!input) return;
  
  // Update placeholder based on provider and backend
  if (isUgBackend) {
    input.setAttribute('data-i18n-placeholder', 'device.localStoragePlaceholder');
    input.placeholder = 'Dán chuỗi Local Storage UGPhone vào đây';
  } else if (isCtvm) {
    input.setAttribute('data-i18n-placeholder', 'device.dataPlaceholder');
    input.placeholder = 'email|password (tài khoản VMOS)';
  } else {
    input.setAttribute('data-i18n-placeholder', 'device.dataPlaceholder');
    input.placeholder = t('device.dataPlaceholder');
  }
  
  // Update label
  const label = $('#cloud-input-label');
  if (label) {
    if (isUgBackend) {
      setText(label, 'Local Storage (cookie) UGPhone');
    } else if (isCtvm) {
      setText(label, 'Tài khoản VMOS (email|password)');
    } else {
      setText(label, t('device.data'));
    }
  }
  
  // Update hint
  const hint = $('#cloud-input-hint');
  if (hint) {
    if (isUgBackend) {
      hint.textContent = 'Dán dữ liệu Local Storage từ UGPhone để lấy session cookie';
    } else if (isCtvm) {
      hint.textContent = 'Hỗ trợ tài khoản VMOS (email|password) và giải captcha thủ công khi cần.';
    } else {
      hint.textContent = 'Format: email|password cho VMOS/VSPhone, Local Storage data cho UGPhone';
    }
  }
}

$$('#cloud-provider-tabs .cloud-provider-tab').forEach(tab => tab.addEventListener('click', () => {
  $$('#cloud-provider-tabs .cloud-provider-tab').forEach(item => {
    item.classList.toggle('active', item === tab);
    item.setAttribute('aria-selected', String(item === tab));
  });
  syncCloudMode();
}));
syncCloudMode();

/**
 * Lưu link share AutoBuy vào Cloud Manager (localStorage dùng chung với
 * public/cloud-manager.js). Không có CloudManagerUtils thì tự ghi link tối thiểu.
 */
function saveShareToCloudManager({ provider, account, url, shareHours }) {
  if (!url) return false;
  try {
    const key = 'vsphone.links.v1';
    const list = JSON.parse(localStorage.getItem(key) || '[]');
    const rows = Array.isArray(list) ? list : [];
    const entry = (window.CloudManagerUtils && CloudManagerUtils.shareLinkEntry)
      ? CloudManagerUtils.shareLinkEntry({ provider, account, url, shareHours })
      : { id: 'sh_' + Math.random().toString(36).slice(2, 10), name: `${provider} share`, url, provider, account, shareHours, createdAt: Date.now() };
    if (!entry) return false;
    const next = (window.CloudManagerUtils && CloudManagerUtils.appendShareLink)
      ? CloudManagerUtils.appendShareLink(rows, entry)
      : (rows.some(row => row && row.url === url) ? rows : rows.concat(entry));
    localStorage.setItem(key, JSON.stringify(next));
    // CloudManager đang giữ vsLinks trong bộ nhớ: báo để nó đọc lại, không cần F5.
    window.dispatchEvent(new CustomEvent('vsphone-links-updated'));
    return true;
  } catch (err) { return false; }
}

/** Gọi lại /api/device/share khi mua máy thành công nhưng share lỗi. */
async function retryDeviceShare({ provider, account, shareHours }, box) {
  const button = box.querySelector('[data-retry-share]');
  if (button) button.disabled = true;
  try {
    const data = await api('/api/device/share', {
      method: 'POST',
      body: JSON.stringify({ provider, account, shareHours }),
    });
    const saved = saveShareToCloudManager({ provider, account, url: data.link, shareHours: data.shareHours });
    box.className = 'result-box';
    box.innerHTML = `<div>Link share: <a href="${esc(safeHttpUrl(data.link))}" target="_blank" rel="noopener">${esc(data.link)}</a></div>
      <div>${esc(saved ? 'Đã lưu vào Cloud Manager.' : 'Không lưu được vào Cloud Manager (localStorage đầy?). Link vẫn dùng được.')}</div>`;
  } catch (err) {
    box.className = 'result-box error';
    box.innerHTML = `<div>${esc(err.message)}</div>
      <button class="btn btn-soft btn-sm" type="button" data-retry-share>Thử lại</button>`;
    box.querySelector('[data-retry-share]')?.addEventListener('click', () => retryDeviceShare({ provider, account, shareHours }, box));
  }
}

$('#cloud-buy-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  const box = $('#cloud-result');
  const { provider, backend } = cloudSelection();
  if (blockIfOutOfStock(provider, box)) { btn.disabled = false; return; }
  const inputData = $('#cloud-input').value;
  const share = provider !== 'UG' && !!$('#cloud-share')?.checked;
  const shareHours = 12;
  try {
    const data = await api('/api/device/buycloud', {
      method: 'POST',
      body: JSON.stringify({ provider, backend, server: $('#cloud-server')?.value || '', inputData, share, shareHours }),
    });
    box.className = 'result-box';
    let html = `<div>${esc(t('device.success', { provider: data.provider, message: `${data.message} (-${num(data.cost)} xu)` }))}</div>`;
    if (data.share && !data.share.skipped) {
      if (data.share.ok && data.share.link) {
        const saved = saveShareToCloudManager({ provider: data.share.provider, account: inputData, url: data.share.link, shareHours: data.share.shareHours });
        html += `<div>Link share: <a href="${esc(safeHttpUrl(data.share.link))}" target="_blank" rel="noopener">${esc(data.share.link)}</a></div>
          <div>${esc(saved ? 'Đã lưu vào Cloud Manager.' : 'Không lưu được vào Cloud Manager (localStorage đầy?). Link vẫn dùng được.')}</div>`;
      } else {
        html += `<div class="warn-line">Máy đã mua thành công nhưng chưa lấy được link share: ${esc(data.share.message || 'lỗi không rõ')}</div>
          <button class="btn btn-soft btn-sm" type="button" data-retry-share>Thử lại</button>`;
      }
    }
    box.innerHTML = html;
    box.querySelector('[data-retry-share]')?.addEventListener('click', () => retryDeviceShare({ provider, account: inputData, shareHours }, box));
    await refreshUser();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); }
  finally { box.classList.remove('hidden'); btn.disabled = false; }
});

$$('[data-reg]').forEach(btn => btn.addEventListener('click', async () => {
  const box = $('#reg-result');
  if (blockIfOutOfStock(btn.dataset.reg === 'vmos' ? 'vm' : btn.dataset.reg, box)) return;
  btn.disabled = true;
  try {
    const data = await api('/api/device/reg', { method: 'POST', body: JSON.stringify({ service: btn.dataset.reg, backend: btn.dataset.backend || '' }) });
    box.className = 'result-box';
    box.innerHTML = `
      <div>${esc(data.service.toUpperCase())} · ${esc(t('topbar.coinShort'))} 10 ${esc(t('common.yes'))}</div>
      ${data.token ? `<div>${esc(t('device.tokenLabel'))}: <code>${esc(data.token)}</code></div>` : ''}
      ${data.userId ? `<div>${esc(t('device.userIdLabel'))}: <code>${esc(data.userId)}</code></div>` : ''}
      <div class="accounts-box">${esc(data.copyText)}</div>
      <div class="copy-row">
        <button class="btn btn-soft btn-sm" id="reg-copy">${icon('copy', 14)}<span>${esc(t('shop.copyAll'))}</span></button>
      </div>`;
    box.classList.remove('hidden');
    $('#reg-copy').addEventListener('click', ev => copyText(data.copyText, ev.currentTarget));
    await refreshUser();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
}));

/** Redeem token từ Shop: tự nhận provider từ tiền tố vm/vs/ug, kiểm tra Cloud Status, giao tài khoản. */
$('#redeem-token-btn').addEventListener('click', async () => {
  const input = $('#redeem-token-input');
  const box = $('#redeem-result');
  if (!input || !box) return;
  const token = String(input.value || '').trim();
  if (!/^(vm|vs|ug)-[A-Za-z0-9]{23}$/.test(token)) {
    box.className = 'result-box error';
    setText(box, 'Token không hợp lệ (ví dụ vm-XXXXXXXXXXXXXXXXXXXXXXX).');
    box.classList.remove('hidden');
    return;
  }
  const btn = $('#redeem-token-btn');
  btn.disabled = true;
  try {
    const data = await api('/api/device/redeem', { method: 'POST', body: JSON.stringify({ token }) });
    const providerName = { vm: 'VMOS', vs: 'VSPhone', ug: 'UGPhone' }[data.provider] || data.provider;
    box.className = 'result-box';
    box.innerHTML = `
      <div>${esc(providerName)} · ${esc(data.message || 'Đã giao tài khoản.')}</div>
      ${data.account ? `<div style="word-break:break-all">${esc(data.account)}</div>` : ''}
      ${data.password ? `<div>${esc(t('device.passwordLabel', { password: data.password }))}</div>` : ''}
      <div style="margin-top:8px" class="muted small-text">Token ${esc(token)} chỉ dùng 1 lần, không hạn ngày. Nếu Cloud Status của nhà cung cấp hiện chưa có máy, token vẫn được giữ để dùng sau.</div>
      <div class="copy-row"><button class="btn btn-soft btn-sm" id="redeem-copy">${icon('copy', 14)}<span>Copy tài khoản</span></button></div>`;
    box.classList.remove('hidden');
    $('#redeem-copy')?.addEventListener('click', ev => copyText(data.copyText || data.account || token, ev.currentTarget));
    input.value = '';
    await refreshUser();
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message);
    box.classList.remove('hidden');
  } finally { btn.disabled = false; }
});

/** Khung chọn provider giống card shop: có logo, thưởng, giới hạn và nút lấy link riêng. */
function renderProviderCards(providers, daily) {
  const grid = $('#task-provider-grid');
  const input = $('#task-provider');
  if (!grid || !providers.length) return;
  const chosen = providers.some(p => p.id === (input && input.value)) ? input.value : providers[0].id;
  const selectCard = (id) => {
    if (input) input.value = id;
    $$('.provider-card', grid).forEach(el => {
      const active = el.dataset.provider === id;
      el.classList.toggle('selected', active);
      el.setAttribute('aria-pressed', String(active));
    });
  };
  grid.innerHTML = providers.map(p => {
    const used = Number(p.used || daily[p.id] || 0);
    const left = Math.max(0, Number(p.dailyMax) - used);
    const logo = p.logo || LINK_PROVIDER_LOGOS[p.id];
    const logoHtml = logo
      ? `<img class="product-logo provider-logo-img" src="${esc(logo)}" alt="${esc(p.name)}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'product-logo placeholder',innerHTML:window.icons.icon('link',42)}))" />`
      : `<div class="product-logo placeholder">${icon('link', 42)}</div>`;
    return `
      <div class="product shop-card provider-card${p.id === chosen ? ' selected' : ''}" data-provider="${esc(p.id)}" role="button" tabindex="0" aria-pressed="${p.id === chosen}">
        ${logoHtml}
        <div class="product-body">
          <h4>${esc(p.name)}</h4>
          <p>${esc(t('tasks.rewardPerLink', { reward: num(p.reward) }))}</p>
          <div class="product-foot">
            <span class="price">+${num(p.reward)} ${esc(t('topbar.coinShort'))}</span>
            <span class="stock-badge">${num(used)}/${num(p.dailyMax)}</span>
          </div>
          <span class="pill provider-status">${esc(t(p.ready === false ? 'tasks.providerNotReady' : 'tasks.providerReady'))}</span>
          <button type="button" class="btn btn-primary btn-block btn-sm provider-get" data-get-link="${esc(p.id)}" ${left < 1 ? 'disabled' : ''}>
            ${icon('link', 13)}<span>${esc(t('tasks.getLinkShort'))}</span>
          </button>
        </div>
      </div>`;
  }).join('');
  selectCard(chosen);
  $$('.provider-card', grid).forEach(card => {
    card.addEventListener('click', () => selectCard(card.dataset.provider));
    card.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectCard(card.dataset.provider); }
    });
  });
  $$('[data-get-link]', grid).forEach(btn => btn.addEventListener('click', ev => {
    ev.stopPropagation();
    const id = btn.dataset.getLink;
    if (input) input.value = id;
    $$('.provider-card', grid).forEach(el => {
      const active = el.dataset.provider === id;
      el.classList.toggle('selected', active);
      el.setAttribute('aria-pressed', String(active));
    });
    getTaskLink(id, btn);
  }));
}

/** Lấy link theo đúng provider của card được bấm. */
async function getTaskLink(providerId, btn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  const box = $('#task-result');
  try {
    const data = await api('/api/tasks/link', {
      method: 'POST',
      body: JSON.stringify({
        provider: providerId,
        theme: document.documentElement.dataset.theme === 'classic' ? 'classic' : 'bubble',
        browserId: getDeviceId(),
      }),
    });
    if (box) {
      box.className = 'result-box';
      box.innerHTML = `${icon('check', 15)} ${esc(t('tasks.created', { reward: num(data.reward), remaining: num(data.remaining) }))}<br>
        <a href="${esc(safeHttpUrl(data.url))}" target="_blank" rel="noopener" style="color:var(--accent);font-weight:700">${esc(data.url)}</a>`;
      box.classList.remove('hidden');
    }
    loadTasks();
    loadLinkHistory();
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
    else toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function loadTasks() {
  try {
    const data = await api('/api/tasks');
    const providers = data.providers || [];
    const daily = data.daily || {};
    renderProviderCards(providers, daily);
    const dailyBox = $('#task-daily');
    if (dailyBox) {
      dailyBox.innerHTML = providers.map(p => {
        const used = Number(p.used || daily[p.id] || 0);
        return `<span class="pill">${esc(p.name)}: ${used}/${p.dailyMax} · +${p.reward} xu</span>`;
      }).join('') + `<span class="pill">${esc(t('tasks.weekly', { count: num(data.weeklyCount) }))}</span>`;
    }
    const periodEl = $('#task-period') || $('.period-box[data-i18n="tasks.period"]');
    if (periodEl) {
      periodEl.id = 'task-period';
      periodEl.setAttribute('data-vars', JSON.stringify({ period: data.period || '—' }));
      if (typeof applyTranslations === 'function') applyTranslations(periodEl);
      else setText(periodEl, t('tasks.period', { period: data.period || '—' }));
    }
    const rewardList = $('#reward-list');
    if (rewardList) {
      const labels = Array.from({ length: 10 }, (_, i) => `Top ${i + 1}`);
      rewardList.innerHTML = (data.rewards || []).map((r, i) => `<li><span>${labels[i] || `#${i + 1}`}</span><b>+${num(r)} coin</b></li>`).join('');
    }
  } catch (err) { toast(err.message, 'error'); }
}

/** Lịch sử link trong ngày: vẫn hiện dù chưa vượt xong, tự mất lúc 00:00. */
async function loadLinkHistory() {
  const box = $('#link-history');
  if (!box) return;
  try {
    const data = await api('/api/tasks/link-history');
    const rows = data.history || [];
    if (!rows.length) {
      box.innerHTML = `<div class="empty">${esc(t('tasks.linkHistoryEmpty'))}</div>`;
      return;
    }
    box.innerHTML = rows.map(row => {
      const statusKey = row.status === 'claimed' ? 'tasks.linkHistoryClaimed' : 'tasks.linkHistoryPending';
      const created = row.createdAt ? new Date(row.createdAt).toLocaleString() : '—';
      const until = row.expiresAt ? new Date(row.expiresAt).toLocaleString() : '—';
      return `<div class="mini-row link-history-row">
        <span><b>${esc(row.providerName || row.provider || '—')}</b> · ${esc(t(statusKey))}
          <small class="muted">${esc(created)} · ${esc(t('tasks.linkHistoryUntil', { at: until }))}</small></span>
        <a href="${esc(safeHttpUrl(row.url))}" target="_blank" rel="noopener">${esc(t('tasks.openLink'))}</a>
      </div>`;
    }).join('');
  } catch (err) {
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$('#link-history-refresh')?.addEventListener('click', () => loadLinkHistory());

/** Mục Invite riêng: làm mới code/link và hiển thị mini BXH invite. */
async function loadInvite() {
  try {
    const info = await api('/api/invite/me');
    if (state.user) state.user.invite = info;
    renderInviteCard(info);
  } catch (err) { toast(err.message, 'error'); }
  const mini = $('#invite-mini-leaderboard');
  if (!mini) return;
  try {
    const data = await api('/api/leaderboard/invite');
    renderLb(mini, (data.leaderboard || []).slice(0, 5), t('lb.inviteUnit'));
  } catch (err) { mini.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

/** Mục "Tạo tài khoản Google" — tách riêng khỏi "Vượt link". */
async function loadGoogle() {
  try {
    const data = await api('/api/tasks');
    // Ưu tiên BXH tuần; server cũ không có field này thì dùng BXH tổng.
    renderGmailTasks(data.gmail || {}, data.gmailTopWeek || data.gmailTop || []);
  } catch (err) { toast(err.message, 'error'); }
}

function gmailStatusKey(status) {
  return status === 'approved' ? 'gmail.statusApproved' : status === 'rejected' ? 'gmail.statusRejected' : 'gmail.statusPending';
}

function renderGmailTasks(gmail, top) {
  const pill = $('#gmail-reward-pill');
  if (pill) setText(pill, t('gmail.rewardPill', { reward: num(gmail.reward || state.googleReward || 2000) }));
  const count = $('#gmail-task-count');
  if (count) {
    setText(count, t('gmail.countPill', {
      pending: num(gmail.pending || 0), approved: num(gmail.approved || 0), rejected: num(gmail.rejected || 0),
    }));
  }
  const history = $('#gmail-task-history');
  if (history) {
    const rows = gmail.submissions || [];
    history.innerHTML = rows.length ? rows.map(task => `
      <div class="gmail-history-row">
        <div><b>${esc(task.email)}</b><small class="muted">${esc(String(task.createdAt || '').slice(0, 10))}</small></div>
        <span class="gmail-status ${esc(task.status)}">${esc(t(gmailStatusKey(task.status)))}</span>
        ${task.rejectReason ? `<small class="gmail-reject-note">${esc(task.rejectReason)}</small>` : ''}
      </div>`).join('') : `<div class="empty">${esc(t('gmail.noSubmissions'))}</div>`;
  }
  const topBox = $('#gmail-task-top');
  if (topBox) {
    if (!top || !top.length) topBox.innerHTML = `<div class="empty">${esc(t('lb.empty'))}</div>`;
    else topBox.innerHTML = top.map(r => `
      <div class="lb-row ${r.rank <= 3 ? `top${r.rank}` : ''}">
        <span class="lb-rank">${num(r.rank)}</span>
        <span class="lb-avatar">${identiconHtml(r.userId || r.display, 24)}</span>
        <span class="lb-name">${esc(r.display)}${r.isAdmin ? adminCrown() : ''}</span>
        <span class="lb-value">${num(r.value)} ${esc(t('lb.gmailUnit'))}</span>
      </div>`).join('');
    renderIcons(topBox);
  }
}

const gmailTaskBtn = $('#gmail-task-submit');
if (gmailTaskBtn) gmailTaskBtn.addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#gmail-task-result');
  const input = $('#gmail-task-input');
  btn.disabled = true;
  try {
    const data = await api('/api/tasks/gmail', {
      method: 'POST', body: JSON.stringify({ account: input ? input.value : '' }),
    });
    if (input) input.value = '';
    if (box) {
      box.className = 'result-box';
      setText(box, t('gmail.submitted', { email: data.task.email, reward: num(data.reward) }));
      box.classList.remove('hidden');
    }
    await Promise.all([loadGoogle(), refreshUser()]);
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  } finally { btn.disabled = false; }
});

function startCloudStatusPolling() {
  if (cloudStatusTimer) clearInterval(cloudStatusTimer);
  const interval = lowPerformanceEnabled() ? 60000 : 30000;
  cloudStatusTimer = setInterval(() => {
    if (!document.hidden && state.user && (state.view === 'cloudstatus' || state.view === 'buydevice')) {
      loadCloudStatus().catch(() => {});
    }
  }, interval);
}
function stopCloudStatusPolling() {
  if (!cloudStatusTimer) return;
  clearInterval(cloudStatusTimer);
  cloudStatusTimer = null;
}

function setDeviceStatus(sel, device) {
  const el = $(sel);
  if (!el) return;
  const unconfigured = !!(device && device.unconfigured);
  const retrying = !!(device && device.retryable);
  const online = device && device.status === 'online' && !retrying;
  el.className = `status-badge ${online ? 'online' : 'offline'}`;
  if (retrying) el.className = 'status-badge retrying';
  el.title = device && device.message ? String(device.message) : '';
  const label = t(online ? 'status.hasMachine'
    : unconfigured ? 'status.unconfigured'
      : retrying ? 'status.retrying' : 'status.noMachine');
  el.innerHTML = icon(online ? 'dot-online' : 'dot-offline', 12) + `<span>${esc(label)}</span>`;
}

const UG_REGION_LABELS = { SG: 'Singapore', HK: 'Hong Kong', JP: 'Japan', DE: 'Germany', US: 'US' };

/** 5 chỉ báo vùng UGPhone: xanh = vùng còn máy, xám = hết. */
function renderUgRegions(device) {
  const root = $('#status-meows-ugphone-regions');
  if (!root) return;
  const regions = device && device.regions ? device.regions : null;
  if (!regions) { root.innerHTML = ''; return; }
  root.innerHTML = Object.keys(UG_REGION_LABELS).map(code => `
    <span class="region-chip ${regions[code] ? 'on' : 'off'}" title="${esc(UG_REGION_LABELS[code])}">
      <i class="region-dot"></i>${esc(code)} <small>${esc(UG_REGION_LABELS[code])}</small>
    </span>`).join('');
}

/** Số acc còn lại hiển thị ngay trên nút Mua nhanh (UGPhone). */
function updateStockCounts(data) {
  const map = {
    UG: data.ugphone,
  };
  $$('[data-stock]').forEach(el => {
    const device = map[el.dataset.stock];
    const ready = device && device.readyCount != null ? Number(device.readyCount) : null;
    el.textContent = Number.isFinite(ready) ? num(ready) : '—';
    el.classList.toggle('out', Number.isFinite(ready) && ready <= 0);
  });
}

// Cloud Status mới nhất đã tải - dùng cho chấm xanh/đỏ và chặn mua ở client.
let latestCloudStatus = null;

/**
 * Chấm tròn cạnh mỗi nút mua: xanh = provider có máy, đỏ = hết máy.
 * Mapping dùng chung file cloud-stock.js với server để không lệch nhau.
 */
function renderStockDots(data) {
  latestCloudStatus = data && typeof data === 'object' ? data : null;
  const stock = window.CloudStock;
  if (!stock) return;
  $$('[data-stock-provider]').forEach(el => {
    const provider = el.dataset.stockProvider;
    let dot = el.querySelector('.stock-dot');
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'stock-dot';
      dot.setAttribute('aria-hidden', 'true');
      el.appendChild(dot);
    }
    const state = stock.dotState(data, provider);
    dot.classList.toggle('on', state === 'on');
    dot.classList.toggle('off', state === 'off');
    const item = stock.stockState(data, provider);
    dot.title = state === 'on'
      ? t('status.hasMachine')
      : state === 'off'
        ? String((item && item.message) || stock.outOfStockMessage(provider))
        : t('status.retrying');
  });
}

/** Thông điệp chặn mua ('' nếu được mua) - đúng câu quy ước, khớp server. */
function providerStockBlock(provider) {
  const stock = window.CloudStock;
  if (!stock || !latestCloudStatus) return '';
  return stock.isOutOfStock(latestCloudStatus, provider) ? stock.outOfStockMessage(provider) : '';
}

/** Hiện lỗi hết máy vào ô kết quả và trả true nếu bị chặn (không gọi API/provider). */
function blockIfOutOfStock(provider, box) {
  const message = providerStockBlock(provider);
  if (!message) return false;
  if (box) {
    box.className = 'result-box error';
    setText(box, message);
    box.classList.remove('hidden');
  } else {
    toast(message, 'error');
  }
  return true;
}

async function loadCloudStatus(force = false) {
  try {
    const data = await api(`/api/status/cloud${force ? '?force=1' : ''}`);
    const locale = getLanguage() === 'en' ? 'en-US' : 'vi-VN';
    setText('#cloud-status-time', t('status.updated', { time: new Date(data.checkedAt).toLocaleTimeString(locale) }));
    setDeviceStatus('#status-meows-vmos', data.vmos);
    setDeviceStatus('#status-meows-vsphone', data.vsphone);
    setDeviceStatus('#status-meows-ugphone', data.ugphone);
    renderUgRegions(data.ugphone);
    updateStockCounts(data);
    renderStockDots(data);
  } catch (err) { toast(err.message, 'error'); }
}

$('#cloud-status-refresh').addEventListener('click', async e => {
  e.currentTarget.disabled = true;
  try { await loadCloudStatus(true); toast(t('status.refreshed')); }
  catch (err) { toast(err.message, 'error'); }
  finally { e.currentTarget.disabled = false; }
});

$('#giftcode-create-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#giftcode-create-result');
  const amount = Number($('#giftcode-create-amount').value);
  btn.disabled = true;
  try {
    const data = await api('/api/giftcode/create', { method: 'POST', body: JSON.stringify({ amount }) });
    box.className = 'result-box';
    box.innerHTML = `Đã tạo mã <b>${esc(data.code)}</b> trị giá ${num(data.amount)} xu (phí ${num(data.fee)} xu). Số dư: ${num(data.newBalance)} xu.`;
    box.classList.remove('hidden');
  } catch (err) {
    box.className = 'result-box error';
    box.textContent = err.message;
    box.classList.remove('hidden');
  } finally { btn.disabled = false; }
});

$('#giftcode-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#giftcode-result');
  const code = $('#giftcode-input').value.trim();
  if (!code) { toast(t('giftcode.empty'), 'error'); return; }
  btn.disabled = true;
  try {
    const data = await api('/api/giftcode', { method: 'POST', body: JSON.stringify({ code }) });
    box.className = 'result-box';
    setText(box, t('giftcode.success', { code, amount: num(data.amount), balance: num(data.newBalance) }));
    $('#giftcode-input').value = '';
    await refreshUser();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); }
  finally { box.classList.remove('hidden'); btn.disabled = false; }
});

// ==================== CARD2K — NẠP COIN (THẺ CÀO / NGÂN HÀNG) ====================
function topupStatusLabel(status) {
  const map = {
    pending: 'topup.statusPending', success: 'topup.statusSuccess', wrong_value: 'topup.statusWrong',
    invalid: 'topup.statusInvalid', failed: 'topup.statusFailed', needs_review: 'topup.statusReview',
  };
  return map[status] ? t(map[status]) : status;
}

function bankStatusLabel(status) {
  const map = {
    pending: 'topup.bankStatusPending', success: 'topup.bankStatusSuccess',
    expired: 'topup.bankStatusExpired', needs_review: 'topup.bankStatusReview',
  };
  return map[status] ? t(map[status]) : status;
}

// ==================== TEMPMAIL ====================
const tempmailState = { providers: [], provider: 'inboxkitten', address: '', mails: [], timer: null };

function renderTempmailProviders() {
  const root = $('#tempmail-providers');
  if (!root) return;
  root.innerHTML = tempmailState.providers.map(p => `
    <button type="button" class="cloud-provider-tab${p.id === tempmailState.provider ? ' active' : ''}" data-tempmail-provider="${esc(p.id)}">${esc(p.label)} · ${p.cost ? `${num(p.cost)} xu` : 'free'}</button>`).join('');
  $$('[data-tempmail-provider]', root).forEach(btn => btn.addEventListener('click', () => {
    tempmailState.provider = btn.dataset.tempmailProvider;
    renderTempmailProviders();
  }));
}

function renderTempmailInbox() {
  const root = $('#tempmail-inbox');
  if (!root) return;
  root.innerHTML = tempmailState.mails.length ? tempmailState.mails.map(m => `
    <div class="mini-row"><span><b>${esc(m.subject || '(không tiêu đề)')}</b><br /><small class="muted">${esc(m.from || '')} · ${m.receivedAt ? esc(new Date(m.receivedAt).toLocaleString('vi-VN')) : ''}</small></span>
    <button class="btn btn-soft btn-sm" data-tempmail-open="${esc(m.id)}">${esc(t('tempmail.read'))}</button></div>`).join('') : `<div class="empty">${esc(t('tempmail.empty'))}</div>`;
  $$('[data-tempmail-open]', root).forEach(btn => btn.addEventListener('click', () => openTempmail(btn.dataset.tempmailOpen)));
}

async function loadTempmail() {
  try {
    const data = await api('/api/tempmail/providers');
    tempmailState.providers = data.providers || [];
    if (!tempmailState.providers.some(p => p.id === tempmailState.provider)) tempmailState.provider = (tempmailState.providers[0] || {}).id || 'inboxkitten';
    renderTempmailProviders();
    await refreshTempmailInbox();
  } catch (err) { setText('#tempmail-status', err.message); }
}

async function refreshTempmailInbox() {
  try {
    const data = await api('/api/tempmail/messages');
    tempmailState.address = data.address || '';
    tempmailState.mails = data.mails || [];
    setText('#tempmail-address', data.address || '—');
    setText('#tempmail-status', `${data.provider || ''} · ${tempmailState.mails.length} mail`);
    renderTempmailInbox();
  } catch (err) {
    // 400 = chưa tạo địa chỉ: chỉ là trạng thái, không phải lỗi dịch vụ.
    setText('#tempmail-status', err.message);
    tempmailState.mails = [];
    renderTempmailInbox();
  }
}

async function openTempmail(id) {
  const reader = $('#tempmail-reader');
  try {
    const mail = await api(`/api/tempmail/message/${encodeURIComponent(id)}`);
    reader.className = '';
    reader.innerHTML = `<h4>${esc(mail.subject || '(không tiêu đề)')}</h4><p class="muted">${esc(mail.from || '')}</p><pre class="terminal-output">${esc(mail.text || '')}</pre>`;
  } catch (err) { reader.className = 'result-box error'; setText(reader, err.message); }
}

$('#tempmail-create')?.addEventListener('click', async () => {
  try {
    const data = await api('/api/tempmail/create', { method: 'POST', body: JSON.stringify({ provider: tempmailState.provider }) });
    setText('#tempmail-address', data.address);
    setText('#tempmail-status', data.cost ? t('tempmail.createdPaid', { cost: num(data.cost) }) : t('tempmail.created'));
    await refreshUser();
    await refreshTempmailInbox();
  } catch (err) { setText('#tempmail-status', err.message); }
});
$('#tempmail-copy')?.addEventListener('click', e => copyText(tempmailState.address || '', e.currentTarget));
$('#tempmail-refresh')?.addEventListener('click', () => refreshTempmailInbox());

// ==================== PUBLISHER ====================
async function loadPublisher() {
  const stats = $('#publisher-stats');
  const list = $('#publisher-links');
  if (stats) stats.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  if (list) list.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/publisher/links');
    const links = (data && data.links) || [];
    const counts = (data && data.counts) || { total: 0, clicksTotal: 0 };
    if (stats) {
      stats.innerHTML = `
        <div class="mini-row"><span>${esc(t('publisher.statTotal'))}</span><b>${num(counts.total)}</b></div>
        <div class="mini-row"><span>${esc(t('publisher.statClicks'))}</span><b>${num(counts.clicksTotal)}</b></div>`;
    }
    setText('#publisher-remaining-pill', t('publisher.statClicks') + ': ' + num(counts.clicksTotal));
    setText('#publisher-status-pill', t('publisher.statTotal') + ': ' + num(counts.total));
    if (list) {
      if (!links.length) {
        list.innerHTML = `<div class="empty">${esc(t('publisher.empty'))}</div>`;
        return;
      }
      list.innerHTML = links.map(link => {
        const created = link.createdAt ? new Date(link.createdAt).toLocaleString() : '—';
        return `<div class="mini-row" data-link-id="${esc(link.id)}">
          <span><b>${esc(link.title || link.code)}</b>
            <small class="muted">${esc(link.url)} → ${esc(link.targetUrl)}</small>
            <small class="muted">${esc(t('publisher.clicksN', { count: num(link.clicks) }))} · ${esc(created)}</small></span>
          <span>
            <button class="btn btn-ghost btn-sm" type="button" data-copy-url="${esc(link.url)}">${esc(t('publisher.copyLink'))}</button>
            <a class="btn btn-ghost btn-sm" href="${esc(safeHttpUrl(link.url))}" target="_blank" rel="noopener">${esc(t('publisher.openLink'))}</a>
            <button class="btn btn-ghost btn-sm" type="button" data-delete-link="${esc(link.id)}">${esc(t('publisher.deleteBtn'))}</button>
          </span>
        </div>`;
      }).join('');
      list.querySelectorAll('[data-copy-url]').forEach(btn => {
        btn.addEventListener('click', e => copyText(btn.dataset.copyUrl || '', e.currentTarget));
      });
      list.querySelectorAll('[data-delete-link]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.deleteLink;
          if (!id) return;
          btn.disabled = true;
          try {
            await api(`/api/publisher/links/${encodeURIComponent(id)}`, { method: 'DELETE' });
            toast(t('publisher.deleted'), 'ok');
            await loadPublisher();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        });
      });
    }
  } catch (err) {
    if (stats) stats.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    if (list) list.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$('#publisher-check-btn')?.addEventListener('click', async () => {
  const box = $('#publisher-check-result');
  const value = ($('#publisher-check-sid')?.value || '').trim();
  if (!box) return;
  box.classList.remove('hidden');
  if (!value) { box.className = 'result-box error'; setText(box, t('publisher.sidRequired')); return; }
  box.className = 'result-box';
  setText(box, t('common.loading'));
  try {
    const data = await api('/api/publisher/check', { method: 'POST', body: JSON.stringify({ sid: value }) });
    if (!data.found) {
      box.className = 'result-box error';
      setText(box, t('publisher.notFound'));
    } else {
      box.className = 'result-box ok';
      box.innerHTML = `<b>${esc(data.targetUrl || '')}</b><br>${esc(t('publisher.clicksN', { count: num(data.clicks || 0) }))}`;
    }
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message);
  }
});
$('#publisher-check-sid')?.addEventListener('keydown', e => { if (e.key === 'Enter') $('#publisher-check-btn')?.click(); });
$('#publisher-refresh')?.addEventListener('click', () => loadPublisher());

$('#publisher-create-btn')?.addEventListener('click', async () => {
  const btn = $('#publisher-create-btn');
  const box = $('#publisher-create-result');
  if (!btn || !box) return;
  const targetUrl = ($('#publisher-target')?.value || '').trim();
  const title = ($('#publisher-title')?.value || '').trim();
  box.classList.remove('hidden');
  if (!/^https?:\/\//i.test(targetUrl)) {
    box.className = 'result-box error';
    setText(box, t('publisher.urlRequired'));
    return;
  }
  btn.disabled = true;
  box.className = 'result-box';
  setText(box, t('common.loading'));
  try {
    const data = await api('/api/publisher/links', { method: 'POST', body: JSON.stringify({ targetUrl, title }) });
    const link = (data && data.link) || {};
    box.className = 'result-box ok';
    box.innerHTML = `<b>${esc(t('publisher.createOk'))}</b>
      <div class="link-box" style="margin-top:8px"><span>${esc(link.url || '')}</span>
        <button class="btn btn-ghost btn-sm" type="button" id="publisher-copy-link">${esc(t('publisher.copyLink'))}</button>
        <a class="btn btn-ghost btn-sm" href="${esc(link.url || '#')}" target="_blank" rel="noopener">${esc(t('publisher.openLink'))}</a>
      </div>`;
    $('#publisher-copy-link')?.addEventListener('click', e => copyText(link.url || '', e.currentTarget));
    if ($('#publisher-target')) $('#publisher-target').value = '';
    if ($('#publisher-title')) $('#publisher-title').value = '';
    toast(t('publisher.createOk'), 'ok');
    await loadPublisher();
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message || t('publisher.createFail'));
  } finally {
    btn.disabled = false;
  }
});

// ==================== ADVERTISERS ====================
function updateAdvertisersCost() {
  const raw = Number($('#advertisers-limit')?.value);
  const limit = Number.isFinite(raw) ? Math.min(10000, Math.max(0, Math.floor(raw) || 0)) : 0;
  const cost = limit > 0 ? 1000 * limit : 0;
  setText('#advertisers-cost', t('advertisers.cost', { cost: num(cost), limit: num(limit) }));
  const vcoin = (state.user && state.user.vcoin) || 0;
  setText('#advertisers-vcoin-pill', t('advertisers.vcoinBalance', { vcoin: num(vcoin) }));
}

function renderAdvertisersList(tasks) {
  const box = $('#advertisers-list');
  if (!box) return;
  if (!tasks.length) { box.innerHTML = `<div class="empty">${esc(t('advertisers.empty'))}</div>`; return; }
  box.innerHTML = tasks.map(task => {
    const done = Number(task.completed) || 0;
    const limit = Number(task.userLimit) || 0;
    const full = limit > 0 && done >= limit;
    const at = task.expiresAt ? new Date(task.expiresAt).toLocaleString() : '—';
    const thumb = task.imageUrl ? `<img class="advertiser-thumb" src="${esc(task.imageUrl)}" alt="" />` : '';
    return `<div class="mini-row advertiser-row">
      ${thumb}
      <span><b>${esc(task.sid || task.id || '—')}</b>
        <small class="muted">${esc(t('advertisers.progress', { done: num(done), limit: num(limit), traffic: num(task.totalTraffic || 0) }))}</small>
        <small class="muted">${esc(t('advertisers.expires', { at }))}</small></span>
      <span><span class="pill">${esc(t(full ? 'advertisers.full' : 'advertisers.active'))}</span>
        <button class="btn btn-ghost btn-sm" type="button" data-copy-sid="${esc(task.sid || '')}">${esc(t('advertisers.copy'))}</button></span>
    </div>`;
  }).join('');
  $$('[data-copy-sid]', box).forEach(btn => btn.addEventListener('click', () => {
    const task = tasks.find(x => (x.sid || x.id) === btn.dataset.copySid);
    copyText(task ? task.sid : '', btn);
  }));
}

/** Tóm tắt task advertiser: tổng / đang chạy / đã hết hạn. */
function renderAdvertiserTaskSummary(data, boxId = '#advertisers-task-summary') {
  const box = $(boxId);
  if (!box) return;
  if (!data || !Array.isArray(data.tasks)) {
    box.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
    return;
  }
  const counts = data.counts || { total: data.tasks.length, active: data.tasks.length, expired: 0 };
  box.innerHTML = `
    <div class="mini-row"><span>${esc(t('advertisers.summaryTotal'))}</span><b>${num(counts.total)}</b></div>
    <div class="mini-row"><span>${esc(t('advertisers.summaryActive'))}</span><b>${num(counts.active)}</b></div>
    <div class="mini-row"><span>${esc(t('advertisers.summaryExpired'))}</span><b>${num(counts.expired)}</b></div>`;
}

async function loadAdvertisers() {
  updateAdvertisersCost();
  const box = $('#advertisers-list');
  if (box) box.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/advertisers/dash');
    renderAdvertiserTaskSummary(data, '#advertisers-task-summary');
    renderAdvertisersList(data.tasks || []);
  } catch (err) {
    if (box) box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$('#advertisers-limit')?.addEventListener('input', updateAdvertisersCost);
$('#advertisers-ttl')?.addEventListener('input', () => {
  const el = $('#advertisers-ttl');
  if (!el) return;
  const v = Math.min(15, Math.max(0, Math.floor(Number(el.value)) || 0));
  if (el.value !== '' && Number(el.value) !== v) el.value = v;
});
$('#advertisers-refresh')?.addEventListener('click', () => loadAdvertisers());
$('#advertisers-create-focus')?.addEventListener('click', () => { $('#advertisers-target')?.focus(); document.getElementById('advertisers-create-btn')?.scrollIntoView({behavior:'smooth', block:'center'}); });
$('#advertisers-create-btn')?.addEventListener('click', async () => {
  const box = $('#advertisers-result');
  const imageUrl = ($('#advertisers-image')?.value || '').trim();
  const targetUrl = ($('#advertisers-target')?.value || '').trim();
  const userLimit = Math.min(10000, Math.max(0, Math.floor(Number($('#advertisers-limit')?.value)) || 0));
  const ttlDays = Math.min(15, Math.max(0, Math.floor(Number($('#advertisers-ttl')?.value)) || 0));
  if (!box) return;
  if (!/^https?:\/\//i.test(targetUrl)) { box.className = 'result-box error'; setText(box, 'Link nhiệm vụ phải là link http(s).'); return; }
  box.className = 'result-box';
  setText(box, t('common.loading'));
  try {
    const data = await api('/api/advertisers/create', { method: 'POST', body: JSON.stringify({ imageUrl, targetUrl, userLimit, ttlDays }) });
    const at = data.expiresAt ? new Date(data.expiresAt).toLocaleString() : '—';
    box.className = 'result-box ok';
    box.innerHTML = `<b>${esc(t('advertisers.created'))}</b>
      <div class="link-box" style="margin-top:8px"><span>${esc(data.finalUrl || data.sid)}</span>
        <button class="btn btn-ghost btn-sm" type="button" id="advertisers-copy-code">${esc(t('advertisers.copy'))}</button></div>
      <small class="muted">${esc(t('advertisers.createdMeta', { cost: num(data.cost || 0), expires: at }))}</small>`;
    $('#advertisers-copy-code')?.addEventListener('click', e => copyText(data.finalUrl || data.sid, e.currentTarget));
    toast(t('advertisers.created'), 'ok');
    await refreshUser();
    updateAdvertisersCost();
    await loadAdvertisers();
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message);
  }
});

function startTempmailPolling() {
  if (tempmailState.timer) return;
  // Tự làm mới inbox mỗi ~10 giây khi view đang mở.
  tempmailState.timer = setInterval(() => {
    if ($('#view-tempmail')?.classList.contains('active')) refreshTempmailInbox();
  }, 10000);
}
function stopTempmailPolling() {
  if (tempmailState.timer) { clearInterval(tempmailState.timer); tempmailState.timer = null; }
}

// ==================== BYPASS LINK ====================
const bypassState = { providers: [], selected: '', cost: 10 };

function renderBypassProviders() {
  const root = $('#bypass-providers');
  if (!root) return;
  root.innerHTML = bypassState.providers.map(p => `
    <button type="button" class="cloud-provider-tab${p.id === bypassState.selected ? ' active' : ''}" data-bypass-provider="${esc(p.id)}">${esc(p.label)} · ${num(bypassState.cost)} xu</button>`).join('');
  $$('[data-bypass-provider]', root).forEach(btn => btn.addEventListener('click', () => {
    bypassState.selected = btn.dataset.bypassProvider;
    renderBypassProviders();
  }));
  const provider = bypassState.providers.find(p => p.id === bypassState.selected);
  const needsUrl = !!(provider && provider.needsUrl);
  $('#bypass-url-wrap')?.classList.toggle('hidden', !needsUrl);
  if (!needsUrl) { const input = $('#bypass-url'); if (input) input.value = ''; }
}

async function loadBypass() {
  try {
    const data = await api('/api/bypass/config');
    bypassState.providers = data.providers || [];
    bypassState.cost = Number(data.cost) || 10;
    if (!bypassState.providers.some(p => p.id === bypassState.selected)) {
      bypassState.selected = bypassState.providers[0] ? bypassState.providers[0].id : '';
    }
    setText('#bypass-balance', `${num(data.balance)} xu`);
    renderBypassProviders();
  } catch (err) { toast(err.message, 'error'); }
}

$('#bypass-submit')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#bypass-result');
  btn.disabled = true;
  try {
    const data = await api('/api/bypass', {
      method: 'POST',
      body: JSON.stringify({ provider: bypassState.selected, url: $('#bypass-url')?.value || '' }),
    });
    // Chỉ render text/link đã escape; chỉ link http(s) mới thành thẻ a.
    const safeUrl = /^https?:\/\//i.test(String(data.url || '')) ? String(data.url) : '';
    box.className = 'result-box';
    box.innerHTML = `
      <div>${esc(data.text || '')}</div>
      ${safeUrl ? `<div><a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(safeUrl)}</a></div>` : ''}
      <div class="muted">-${num(data.cost)} xu · ${esc(t('device.newBalance', { amount: num(data.newBalance) }))}</div>
      ${(data.text || safeUrl) ? `<div class="copy-row"><button class="btn btn-soft btn-sm" id="bypass-copy">${icon('copy', 14)}<span>${esc(t('shop.copyAll'))}</span></button></div>` : ''}`;
    box.classList.remove('hidden');
    $('#bypass-copy')?.addEventListener('click', ev => copyText(safeUrl || data.text || '', ev.currentTarget));
    await refreshUser();
    setText('#bypass-balance', `${num(data.newBalance)} xu`);
  } catch (err) {
    box.className = 'result-box error';
    setText(box, err.message);
    box.classList.remove('hidden');
  } finally { btn.disabled = false; }
});

// ==================== RÚT TIỀN ====================
const withdrawState = { config: null, amountVnd: 0 };
let adminWithdrawDenoms = [];

function withdrawPreview() {
  const config = withdrawState.config;
  if (!config || !withdrawState.amountVnd) return null;
  const value = Math.ceil(withdrawState.amountVnd / 10000 * (Number(config.rate) || 0));
  // Quản lý chưa vượt link có thể bị 20-30%: preview dùng mức cao nhất.
  const feePercent = config.isManager ? 30 : (Number(config.feePercent) || 0);
  const fee = Math.ceil(value * feePercent / 100);
  return { value, fee, coins: value + fee };
}

function renderWithdrawConfig() {
  const config = withdrawState.config || {};
  setText('#withdraw-balance', `${num(config.balance)} xu`);
  // Admin không được rút tiền (server vẫn chặn, đây chỉ là UI).
  const adminUser = !!(state.user && state.user.isAdmin);
  $('#withdraw-admin-note')?.classList.toggle('hidden', !adminUser);
  // Lưu ý riêng cho quản lý: chưa vượt link trong tuần có thể bị phí 20-30%.
  const managerUser = !!(config.isManager || hasManagerRoles());
  $('#withdraw-manager-note')?.classList.toggle('hidden', !managerUser);
  const submit = $('#withdraw-submit');
  if (submit) submit.disabled = adminUser;
  const root = $('#withdraw-denoms');
  if (root) {
    root.innerHTML = (config.denominations || []).map(v => `
      <button type="button" class="withdraw-denom${Number(v) === withdrawState.amountVnd ? ' active' : ''}" data-withdraw-denom="${Number(v)}">${Number(v).toLocaleString('vi-VN')}đ</button>`).join('');
    $$('[data-withdraw-denom]', root).forEach(btn => btn.addEventListener('click', () => {
      withdrawState.amountVnd = Number(btn.dataset.withdrawDenom) || 0;
      renderWithdrawConfig();
    }));
  }
  const preview = withdrawPreview();
  const box = $('#withdraw-preview');
  if (box) {
    box.innerHTML = preview ? `
      <div class="mini-row"><span>${esc(t('withdraw.value'))}</span><b>${num(preview.value)} coin</b></div>
      <div class="mini-row"><span>${esc(t('withdraw.fee', { percent: config.isManager ? '10 hoặc 20-30' : num(config.feePercent) }))}</span><b>${num(preview.fee)} coin</b></div>
      <div class="mini-row"><span>${esc(t('withdraw.total'))}</span><b>${num(preview.coins)} coin</b></div>`
      : `<div class="muted">${esc(t('withdraw.chooseAmount'))}</div>`;
  }
}

async function loadWithdraw() {
  try {
    withdrawState.config = await api('/api/withdraw/config');
    const list = withdrawState.config.denominations || [];
    if (!list.includes(withdrawState.amountVnd)) withdrawState.amountVnd = list[0] || 0;
    renderWithdrawConfig();
    await loadWithdrawHistory();
  } catch (err) { toast(err.message, 'error'); }
}

async function loadWithdrawHistory() {
  const root = $('#withdraw-history');
  if (!root) return;
  try {
    const data = await api('/api/withdraw/history');
    const rows = data.requests || [];
    root.innerHTML = rows.length ? rows.map(r => `
      <div class="mini-row">
        <span><b>${Number(r.amountVnd || 0).toLocaleString('vi-VN')}đ</b> · ${esc(r.email || '')}<br /><small class="muted">${esc(String(r.createdAt || '').slice(0, 16).replace('T', ' '))}</small></span>
        <span>${num(r.coins)} coin · <span class="pill">${esc(t(`withdraw.status.${r.status || 'pending'}`))}</span></span>
      </div>`).join('') : `<div class="empty">${esc(t('withdraw.noHistory'))}</div>`;
  } catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

$('#withdraw-submit')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#withdraw-result');
  btn.disabled = true;
  try {
    const data = await api('/api/withdraw/request', {
      method: 'POST',
      body: JSON.stringify({ amountVnd: withdrawState.amountVnd, email: $('#withdraw-email').value }),
    });
    box.className = 'result-box';
    setText(box, t('withdraw.submitted', { coins: num(data.request.coins), balance: num(data.newBalance) }));
    box.classList.remove('hidden');
    await Promise.all([refreshUser(), loadWithdraw()]);
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});
$('#withdraw-refresh')?.addEventListener('click', () => loadWithdrawHistory());

// Admin → Rút tiền
async function loadAdminWithdraw() {
  const data = await api('/api/admin/withdraw');
  const slots = $('#admin-withdraw-slots');
  if (slots) slots.value = Number(data.maxSlots || 0);
  renderAdminWithdrawDenoms(data.denominations || []);
  renderAdminWithdrawRequests(data.requests || []);
}

function renderAdminWithdrawDenoms(list) {
  adminWithdrawDenoms = list.slice();
  const root = $('#admin-withdraw-denoms');
  if (!root) return;
  root.innerHTML = list.length ? list.map(v => `
    <div class="mini-row"><span>${Number(v).toLocaleString('vi-VN')}đ</span>
      <button class="btn btn-ghost btn-sm" data-withdraw-denom-remove="${Number(v)}">${esc(t('admin.delete'))}</button>
    </div>`).join('') : `<div class="empty">${esc(t('admin.withdrawNoDenoms'))}</div>`;
  $$('[data-withdraw-denom-remove]', root).forEach(btn => btn.addEventListener('click', () => {
    saveWithdrawSettings({ denominations: adminWithdrawDenoms.filter(v => Number(v) !== Number(btn.dataset.withdrawDenomRemove)) });
  }));
}

/** 1 dòng yêu cầu rút: pending có nút Done/Từ chối, đã xong chỉ hiện trạng thái + thời gian. */
function adminWithdrawRow(r) {
  const done = r.status !== 'pending';
  const at = r.status === 'paid' ? (r.paidAt || r.createdAt)
    : r.status === 'rejected' ? (r.rejectedAt || r.createdAt)
      : r.createdAt;
  return `
    <div class="mini-row">
      <span><b>${esc(r.username || r.userId || '')}</b>${userBadgeHtml({ badge: r.badge })} · ${esc(r.email || '')}<br />
        <small class="muted">${Number(r.amountVnd || 0).toLocaleString('vi-VN')}đ · ${num(r.coins)} coin · ${esc(String(at || '').slice(0, 16).replace('T', ' '))}</small></span>
      <span><span class="pill">${esc(t(`withdraw.status.${r.status || 'pending'}`))}</span>
      ${done ? '' : `
        <button type="button" class="btn btn-soft btn-sm" data-withdraw-paid="${esc(r.id)}">${esc(t('admin.withdrawDone'))}</button>
        <button type="button" class="btn btn-danger btn-sm" data-withdraw-reject="${esc(r.id)}">${esc(t('admin.withdrawReject'))}</button>`}
      </span>
    </div>`;
}

function renderAdminWithdrawRequests(rows) {
  // 3 khu riêng theo thứ tự: chờ xử lý -> đã thanh toán -> đã từ chối.
  const list = rows || [];
  const groups = {
    pending: list.filter(r => r.status === 'pending'),
    paid: list.filter(r => r.status === 'paid'),
    rejected: list.filter(r => r.status === 'rejected'),
  };
  const empty = `<div class="empty">${esc(t('admin.withdrawEmpty'))}</div>`;
  const fill = (selector, items) => {
    const root = $(selector);
    if (root) root.innerHTML = items.length ? items.map(adminWithdrawRow).join('') : empty;
  };
  fill('#admin-withdraw-requests', groups.pending);
  fill('#admin-withdraw-paid', groups.paid);
  fill('#admin-withdraw-rejected', groups.rejected);
}

// Event delegation 1 lần: nút vẫn hoạt động sau mỗi lần render lại danh sách.
$('#admin-withdraw-requests')?.addEventListener('click', async e => {
  const paid = e.target.closest('[data-withdraw-paid]');
  const reject = e.target.closest('[data-withdraw-reject]');
  if (!paid && !reject) return;
  try {
    if (paid) {
      await api(`/api/admin/withdraw/${encodeURIComponent(paid.dataset.withdrawPaid)}/paid`, { method: 'POST' });
      toast(t('admin.withdrawPaidDone'));
    } else {
      await api(`/api/admin/withdraw/${encodeURIComponent(reject.dataset.withdrawReject)}/reject`, { method: 'POST', body: '{}' });
      toast(t('admin.withdrawRejectedDone'));
    }
    await loadAdminWithdraw();
  } catch (err) { toast(err.message, 'error'); }
});

async function saveWithdrawSettings(patch) {
  const box = $('#admin-withdraw-settings-result');
  try {
    await api('/api/admin/withdraw/settings', { method: 'POST', body: JSON.stringify(patch) });
    await loadAdminWithdraw();
    if (box) { box.className = 'result-box'; setText(box, t('admin.withdrawSettingsSaved')); box.classList.remove('hidden'); }
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  }
}

$('#admin-withdraw-slots-save')?.addEventListener('click', () => {
  saveWithdrawSettings({ maxSlots: Math.max(0, Number($('#admin-withdraw-slots').value) || 0) });
});
$('#admin-withdraw-denom-add')?.addEventListener('click', async () => {
  const input = $('#admin-withdraw-denom-input');
  const value = Math.floor(Number(input && input.value));
  if (!(value >= 20000)) return toast(t('admin.withdrawDenomInvalid'), 'error');
  await saveWithdrawSettings({ denominations: [...adminWithdrawDenoms, value] });
  if (input) input.value = '';
});
$('#admin-withdraw-refresh')?.addEventListener('click', () => loadAdminWithdraw().catch(err => toast(err.message, 'error')));

// ==================== LƯƠNG QUẢN LÝ / NHẬP GIFTCODE TRONG MANAGER DASHBOARD ====================
async function loadManagerCheckin() {
  const data = await api('/api/manager/checkin');
  setText('#manager-checkin-salary', t('manager.salaryPill', { amount: num(data.amount) }));
  setText('#manager-checkin-status', data.checkedInToday
    ? t('manager.checkedToday', { date: data.today })
    : t('manager.notChecked', { date: data.today, balance: num(data.balance) }));
  const btn = $('#manager-checkin-btn');
  if (btn) btn.disabled = !!data.checkedInToday;
}

$('#manager-checkin-btn')?.addEventListener('click', async () => {
  const box = $('#manager-checkin-result');
  try {
    const data = await api('/api/manager/checkin', { method: 'POST' });
    if (box) {
      box.className = 'result-box';
      setText(box, t('manager.checkinDone', { amount: num(data.amount), balance: num(data.newBalance) }));
      box.classList.remove('hidden');
    }
    await Promise.all([refreshUser(), loadManagerCheckin()]);
  } catch (err) {
    toast(err.message, 'error');
    await loadManagerCheckin().catch(() => {});
  }
});

async function loadManagerSalary() {
  const input = $('#admin-manager-salary');
  if (!input) return;
  const data = await api('/api/admin/manager-salary');
  input.value = Number(data.amount || 0);
}

$('#admin-manager-salary-save')?.addEventListener('click', async () => {
  const out = $('#admin-manager-salary-result');
  try {
    const data = await api('/api/admin/manager-salary', {
      method: 'POST', body: JSON.stringify({ amount: Number($('#admin-manager-salary').value) || 0 }),
    });
    if (out) { out.className = 'result-box'; setText(out, t('admin.managerSalarySaved', { amount: num(data.amount) })); out.classList.remove('hidden'); }
  } catch (err) {
    if (out) { out.className = 'result-box error'; setText(out, err.message); out.classList.remove('hidden'); }
  }
});

// Nhập giftcode trong Manager Dashboard: role giftcode_manager dùng như user thường.
$('#admin-giftcode-redeem-btn')?.addEventListener('click', async () => {
  const input = $('#admin-giftcode-redeem-input');
  const box = $('#admin-giftcode-redeem-result');
  const code = String((input && input.value) || '').trim();
  if (!code) return toast(t('giftcode.empty'), 'error');
  try {
    const data = await api('/api/giftcode', { method: 'POST', body: JSON.stringify({ code }) });
    if (input) input.value = '';
    if (box) {
      box.className = 'result-box';
      setText(box, t('giftcode.success', { code, amount: num(data.amount), balance: num(data.newBalance) }));
      box.classList.remove('hidden');
    }
    await refreshUser();
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  }
});

async function loadTopup() {
  try {
    topupConfig = await api('/api/topup/config');
    const cfg = topupConfig;
    const telcoSel = $('#topup-telco');
    const amountSel = $('#topup-amount');
    telcoSel.innerHTML = (cfg.telcos || []).map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('');
    amountSel.innerHTML = (cfg.amounts || []).map(x => `<option value="${x.amount}">${num(x.amount / 1000)}k — +${num(x.coins)} xu</option>`).join('');
    $('#topup-rate').innerHTML = (cfg.amounts || []).map(x =>
      `<div class="mini-row"><span>${num(x.amount / 1000)}k</span><b>+${num(x.coins)} xu</b></div>`).join('');
    setText('#topup-status', cfg.configured ? t('topup.ready') : t('topup.notConfigured'));
    setText('#bank-status', cfg.configured ? t('topup.ready') : t('topup.notConfigured'));
    $('#topup-submit').disabled = !cfg.configured;
    $('#bank-request').disabled = !cfg.configured;
    if (cfg.callbackUrl) $('#topup-status').title = cfg.callbackUrl;
    updateBankRate();
    await loadTopupHistory();
    await loadBankDeposit();
  } catch (err) { toast(err.message, 'error'); }
}

function updateBankRate() {
  const amount = Math.max(0, Number($('#bank-amount').value) || 0);
  const fee = topupConfig?.topupFees?.bank;
  const coins = Number.isFinite(Number(fee))
    ? Math.floor(amount * (100 - Number(fee)) / 100)
    : Math.floor(amount / 10000 * Number(topupConfig?.bankRate || 9000));
  $('#bank-rate').innerHTML = amount > 0
    ? `<div class="mini-row"><span>${num(amount)} VNĐ</span><b>+${num(Math.max(0, coins))} xu</b></div>`
    : '';
  if (bankDeposit) renderBankQr();
}

function renderBankQr() {
  const wrap = $('#bank-qr-wrap');
  const accounts = (bankDeposit && bankDeposit.accounts) || [];
  if (!wrap || !accounts.length) { if (wrap) wrap.classList.add('hidden'); return; }
  const sel = $('#bank-account');
  const acct = accounts.find(a => String(a.account_number) === sel.value) || accounts[0];
  const amount = Math.max(Number($('#bank-amount').value) || 0, Number(bankDeposit.minAmount) || 10000);
  const query = new URLSearchParams({
    amount: String(amount),
    addInfo: bankDeposit.transferContent || '',
    accountName: acct.account_name || '',
  });
  $('#bank-qr').src = `https://img.vietqr.io/image/${encodeURIComponent(acct.bin)}-${encodeURIComponent(acct.account_number)}-compact2.png?${query.toString()}`;
  wrap.classList.remove('hidden');
}

function renderBankDeposit() {
  const box = $('#bank-deposit');
  if (!bankDeposit) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const accounts = bankDeposit.accounts || [];
  $('#bank-deposit-info').innerHTML = `
    <div class="mini-row"><span>${esc(t('topup.bankTransferContent'))}</span><b>${esc(bankDeposit.transferContent || '—')} <button class="btn btn-ghost btn-sm" data-bank-copy="${esc(bankDeposit.transferContent || '')}">Copy</button></b></div>
    <div class="mini-row"><span>${esc(t('topup.bankCheck'))}</span><b>${esc(bankStatusLabel(bankDeposit.status))}${bankDeposit.coins ? ` +${num(bankDeposit.coins)} xu` : ''}</b></div>
    ${bankDeposit.expiresAt ? `<div class="mini-row"><span>${esc(t('topup.bankExpiry'))}</span><b>${esc(new Date(bankDeposit.expiresAt).toLocaleString())}</b></div>` : ''}
    ${bankDeposit.message ? `<div class="mini-row"><span>${esc(bankDeposit.message)}</span></div>` : ''}`;
  $('#bank-account').innerHTML = accounts.map(a =>
    `<option value="${esc(a.account_number)}">${esc(a.bank_label || a.bank || '')} · ${esc(a.account_number)}</option>`).join('');
  $$('[data-bank-copy]', $('#bank-deposit-info')).forEach(b =>
    b.addEventListener('click', () => copyText(b.dataset.bankCopy, b)));
  renderBankQr();
}

async function loadBankDeposit(refresh = false) {
  try {
    const data = await api(`/api/topup/bank/status${refresh ? '?refresh=1' : ''}`);
    bankDeposit = data.deposit || null;
    renderBankDeposit();
  } catch (err) { toast(err.message, 'error'); }
}

async function loadTopupHistory() {
  const root = $('#topup-history');
  try {
    const data = await api('/api/topup/history');
    root.innerHTML = (data.orders || []).length ? data.orders.map(o => `
      <div class="mini-row">
        <span>${esc(o.telco)} ${num(o.amount / 1000)}k · ${esc(o.serial)}</span>
        <b>${esc(topupStatusLabel(o.status))}${o.coins ? ` +${num(o.coins)}` : ''}</b>
      </div>`).join('') : `<div class="empty">${esc(t('topup.empty'))}</div>`;
    const bankRoot = $('#bank-history');
    bankRoot.innerHTML = (data.deposits || []).length ? data.deposits.map(d => `
      <div class="mini-row">
        <span>${esc(d.code)} · ${num(d.paidAmount || 0)}đ</span>
        <b>${esc(bankStatusLabel(d.status))}${d.coins ? ` +${num(d.coins)} xu` : ''}</b>
      </div>`).join('') : `<div class="empty">${esc(t('topup.bankEmpty'))}</div>`;
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    $('#bank-history').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$$('[data-topup-tab]').forEach(tab => tab.addEventListener('click', () => {
  currentTopupTab = tab.dataset.topupTab;
  $$('[data-topup-tab]').forEach(x => x.classList.toggle('active', x === tab));
  $$('[data-topup-panel]').forEach(p => p.classList.toggle('active', p.dataset.topupPanel === currentTopupTab));
  if (currentTopupTab === 'bank') { loadBankDeposit().catch(() => {}); renderBankQr(); }
}));

$('#bank-amount').addEventListener('input', updateBankRate);
$('#bank-account').addEventListener('change', renderBankQr);
$('#topup-refresh').addEventListener('click', () => loadTopupHistory().catch(err => toast(err.message, 'error')));
$('#bank-history-refresh').addEventListener('click', () => loadTopupHistory().catch(err => toast(err.message, 'error')));

$('#topup-submit').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#topup-result');
  btn.disabled = true;
  try {
    const data = await api('/api/topup/cards', {
      method: 'POST',
      body: JSON.stringify({
        telco: $('#topup-telco').value,
        amount: Number($('#topup-amount').value),
        serial: $('#topup-serial').value,
        code: $('#topup-code').value,
      }),
    });
    box.className = 'result-box';
    setText(box, data.message || t('topup.submitted'));
    $('#topup-serial').value = '';
    $('#topup-code').value = '';
    await refreshUser();
    await loadTopupHistory();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); }
  finally { box.classList.remove('hidden'); btn.disabled = false; }
});

$('#bank-request').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#bank-result');
  btn.disabled = true;
  try {
    const data = await api('/api/topup/bank/request', {
      method: 'POST',
      body: JSON.stringify({ amount: Number($('#bank-amount').value) || 10000 }),
    });
    bankDeposit = data.deposit || null;
    box.className = 'result-box';
    setText(box, data.message || t('topup.bankSubmitted'));
    renderBankDeposit();
    await refreshUser();
    await loadTopupHistory();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); }
  finally { box.classList.remove('hidden'); btn.disabled = false; }
});

$('#bank-refresh').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const before = bankDeposit && bankDeposit.status;
    await loadBankDeposit(true);
    if (bankDeposit && bankDeposit.status === 'success' && before !== 'success') {
      await refreshUser();
      await loadTopupHistory();
    }
  } finally { btn.disabled = false; }
});

// Tự kiểm tra mã nạp ngân hàng khi đang mở tab này; xu cập nhật tại chỗ, không reload.
setInterval(() => {
  if (state.view !== 'topup' || currentTopupTab !== 'bank' || !bankDeposit || bankDeposit.status === 'success') return;
  (async () => {
    const before = bankDeposit && bankDeposit.status;
    await loadBankDeposit(true);
    if (bankDeposit && bankDeposit.status === 'success' && before !== 'success') {
      await refreshUser();
      await loadTopupHistory();
    }
  })().catch(() => {});
}, 15000);

$$('[data-lb]').forEach(tab => tab.addEventListener('click', () => {
  const key = tab.dataset.lb;
  $$('[data-lb]').forEach(x => x.classList.remove('active'));
  tab.classList.add('active');
  state.lbTab = key;
  loadLeaderboard();
}));

async function renderTopupLeaderboard(root) {
  root.innerHTML = `<div class="lb-split">
    <div class="lb-group"><h4><span class="ico" data-icon="wallet" data-size="16"></span>${esc(t('lb.topupBank'))}</h4><div id="lb-topup-bank" class="lb-list"></div></div>
    <div class="lb-group"><h4><span class="ico" data-icon="receipt" data-size="16"></span>${esc(t('lb.topupCard'))}</h4><div id="lb-topup-card" class="lb-list"></div></div>
  </div>`;
  const [bankData, cardData] = await Promise.all([
    api('/api/leaderboard/topup?method=bank'),
    api('/api/leaderboard/topup?method=card'),
  ]);
  renderLb(root.querySelector('#lb-topup-bank'), bankData.leaderboard, t('lb.topupUnit'));
  renderLb(root.querySelector('#lb-topup-card'), cardData.leaderboard, t('lb.topupUnit'));
}

async function renderInviteLeaderboard(root, note) {
  const data = await api('/api/leaderboard/invite');
  if (note) {
    setText(note, t('lb.inviteNote'));
    note.classList.remove('hidden');
  }
  renderLb(root, data.leaderboard, t('lb.inviteUnit'));
}

async function loadLeaderboard(view = state.view) {
  if (view === 'topup-leaderboard') {
    const root = $('#lb-topup-root');
    root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
    try { await renderTopupLeaderboard(root); }
    catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
    return;
  }
  if (view === 'invite-leaderboard') {
    const root = $('#lb-invite-list');
    const note = $('#lb-invite-note');
    root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
    note.classList.add('hidden');
    try { await renderInviteLeaderboard(root, note); }
    catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
    return;
  }
  if (view === 'gmail-leaderboard') {
    const root = $('#lb-gmail-list');
    const note = $('#lb-gmail-note');
    root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
    note.classList.add('hidden');
    try {
      const data = await api('/api/leaderboard/gmail');
      setText(note, t('lb.gmailNote', {
        reward: num(data.weeklyReward || 2000),
        period: data.period || '—',
        minLinks: num(data.minLinks || 3),
        minMails: num(data.minMails || 2),
      }));
      note.classList.remove('hidden');
      renderLb(root, data.leaderboard, t('lb.gmailUnit'));
    } catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
    return;
  }

  const root = $('#lb-list');
  const note = $('#lb-note');
  const banner = $('#lb-rewards');
  // Top nạp / Giới thiệu đã có mục riêng: bảng tổng chỉ giữ Coin, ACOIN, Gmail, link.
  const MAIN_LB_TABS = ['coins', 'acoin', 'week', 'all'];
  if (!MAIN_LB_TABS.includes(state.lbTab)) state.lbTab = 'coins';
  root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  note.classList.add('hidden');
  banner.classList.add('hidden');
  $$('#view-leaderboard [data-lb]').forEach(x => x.classList.toggle('active', x.dataset.lb === state.lbTab));
  try {
    if (state.lbTab === 'coins') { const data = await api('/api/leaderboard/coins'); renderLb(root, data.leaderboard, t('lb.coins')); return; }
    if (state.lbTab === 'acoin') { const data = await api('/api/leaderboard/acoin'); renderLb(root, data.leaderboard, t('lb.acoinUnit')); return; }
    if (state.lbTab === 'week') {
      const data = await api('/api/leaderboard/links/week');
      setText(note, t('tasks.weekPeriod', { period: data.period || '—' }));
      note.classList.remove('hidden');
      banner.innerHTML = (data.rewards || []).slice(0, 10).map((r, i) => `<span class="reward-chip">Top ${i + 1}: +${num(r)} coin</span>`).join('');
      if ((data.rewards || []).length) banner.classList.remove('hidden');
      renderLb(root, data.leaderboard, t('nav.tasks'));
      return;
    }
    const data = await api('/api/leaderboard/links/all');
    setText(note, t('tasks.allNote'));
    note.classList.remove('hidden');
    renderLb(root, data.leaderboard, t('nav.tasks'));
  } catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

function renderLb(root, rows, unit) {
  if (!rows || !rows.length) { root.innerHTML = `<div class="empty">${esc(t('lb.empty'))}</div>`; return; }
  root.innerHTML = rows.map(r => `
    <div class="lb-row ${r.rank <= 3 ? `top${r.rank}` : ''}">
      <span class="lb-rank">${num(r.rank)}</span>
      <span class="lb-avatar">${identiconHtml(r.userId || r.display, 24)}</span>
      <span class="lb-name">${esc(r.display)}${r.isAdmin ? adminCrown() : ''}${userBadgeHtml(r)}</span>
      <span class="lb-value">${num(r.value)} ${esc(unit)}</span>
    </div>`).join('');
}

function updateFeePreview() {
  const amount = parseInt($('#transfer-amount').value, 10) || 0;
  const fee = Math.ceil(amount * 0.05);
  setText('#transfer-fee', amount >= 10
    ? t('transfer.preview', { amount: num(amount - fee), fee: num(fee) })
    : t('transfer.min'));
}
$('#transfer-amount').addEventListener('input', updateFeePreview);

$('#transfer-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const data = await api('/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ to: $('#transfer-to').value, amount: parseInt($('#transfer-amount').value, 10) || 0 }),
    });
    toast(t('transfer.success', { to: data.to, balance: num(data.newBalance) }));
    $('#transfer-to').value = '';
    await refreshUser();
    loadTransfers();
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

async function loadTransfers() {
  updateFeePreview();
  try {
    const data = await api('/api/transfers');
    const root = $('#transfer-history');
    root.innerHTML = data.transfers.length
      ? data.transfers.map(x => `
        <div class="mini-row">
          <span>${icon('transfer', 14)} ${esc(x.to_label)}${userBadgeHtml({ badge: x.to_badge })}</span>
          <span>${num(x.amount)} xu <small class="muted">(${esc(t('transfer.fee', { fee: num(x.fee) }))})</small></span>
        </div>`).join('')
      : `<div class="empty">${esc(t('transfer.empty'))}</div>`;
  } catch (err) { toast(err.message, 'error'); }
}

// ==================== DONATE (trong mục Chuyển tiền) ====================
async function loadDonate() {
  const root = $('#donate-list');
  if (!root) return;
  try {
    const data = await api('/api/donate');
    setText('#donate-balance', `${num(data.balance)} xu · phí ${num(data.feePercent)}% · tối đa ${num(data.maxOpen)} yêu cầu`);
    const rows = data.requests || [];
    root.innerHTML = rows.length ? rows.map(r => {
      const mine = String(r.userId) === String(state.user && state.user.id);
      return `
        <div class="mini-row">
          <span><b>${esc(r.username || r.userId)}</b>${userBadgeHtml({ badge: r.badge })} · ${num(r.donated)}/${num(r.amount)} coin
            ${r.message ? `<br /><small class="muted">${esc(r.message)}</small>` : ''}</span>
          <span>${mine
            ? `<button class="btn btn-danger btn-sm" data-donate-cancel="${esc(r.id)}">${esc(t('donate.cancel'))}</button>`
            : `<input type="number" min="1" max="${Number(r.remaining) || 0}" value="${Number(r.remaining) || 0}" data-donate-input="${esc(r.id)}" style="width:96px" />
               <button class="btn btn-soft btn-sm" data-donate-pay="${esc(r.id)}">${esc(t('donate.pay'))}</button>`}</span>
        </div>`;
    }).join('') : `<div class="empty">${esc(t('donate.empty'))}</div>`;

    $$('[data-donate-cancel]', root).forEach(btn => btn.addEventListener('click', async () => {
      try {
        await api(`/api/donate/${encodeURIComponent(btn.dataset.donateCancel)}/cancel`, { method: 'POST' });
        toast(t('donate.cancelled'));
        await loadDonate();
      } catch (err) { toast(err.message, 'error'); }
    }));
    $$('[data-donate-pay]', root).forEach(btn => btn.addEventListener('click', async () => {
      const id = btn.dataset.donatePay;
      const input = root.querySelector(`[data-donate-input="${id}"]`);
      const amount = Math.floor(Number(input && input.value));
      if (!(amount >= 1)) return toast(t('donate.amountInvalid'), 'error');
      btn.disabled = true;
      try {
        const result = await api(`/api/donate/${encodeURIComponent(id)}/pay`, { method: 'POST', body: JSON.stringify({ amount }) });
        toast(t('donate.paid', { amount: num(result.total - result.fee), fee: num(result.fee) }));
        await Promise.all([refreshUser(), loadDonate()]);
      } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
    }));
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$('#donate-create-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#donate-result');
  btn.disabled = true;
  try {
    const data = await api('/api/donate', {
      method: 'POST',
      body: JSON.stringify({ amount: $('#donate-amount').value, message: $('#donate-message').value }),
    });
    if (box) {
      box.className = 'result-box';
      setText(box, t('donate.created', { amount: num(data.request.amount) }));
      box.classList.remove('hidden');
    }
    $('#donate-message').value = '';
    await loadDonate();
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  } finally { btn.disabled = false; }
});
$('#donate-refresh')?.addEventListener('click', () => loadDonate());

// ==================== PROFILE ====================
$('#copy-token-btn').addEventListener('click', e => copyText(state.user?.linkToken || '', e.currentTarget));
$('#copy-invite-link-btn').addEventListener('click', e => copyText(state.user?.invite?.link || '', e.currentTarget));
$('#invite-redeem-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const code = ($('#invite-redeem-input').value || '').trim().toUpperCase();
  if (!code) { toast(t('profile.inviteRequired'), 'error'); return; }
  btn.disabled = true;
  try {
    await api('/api/invite/redeem', {
      method: 'POST',
      body: JSON.stringify({ inviteCode: code, fingerprint: getBrowserFingerprint(), deviceId: getDeviceId() }),
    });
    toast(t('profile.inviteRedeemed'));
    const data = await api('/api/invite/me');
    if (state.user) state.user.invite = data;
    renderInviteCard(data);
  } catch (err) {
    toast(err.message, 'error');
    btn.disabled = !(state.user && state.user.invite && state.user.invite.bound);
  }
});
$('#twofa-copy-btn').addEventListener('click', e => copyText($('#twofa-secret').textContent.trim(), e.currentTarget));
$('#regen-token-btn').addEventListener('click', () => {
  openModal({
    title: t('profile.regenerate'),
    body: `<p class="muted">${esc(t('profile.resetConfirm'))}</p>`,
    actions: [
      { label: t('common.cancel'), className: 'btn-ghost', onClick: closeModal },
      {
        label: t('profile.regenerate'),
        className: 'btn-primary',
        onClick: async btn => {
          btn.disabled = true;
          try {
            const data = await api('/api/profile/token', { method: 'POST' });
            if (state.user) {
              state.user.linkToken = data.linkToken;
              state.user.linkTokenExpiresAt = data.expiresAt;
              state.user.linkTokenExpired = false;
            }
            setText('#link-token', data.linkToken);
            setText('#link-token-expiry', data.expiresAt ? t('profile.tokenExpiry', { at: new Date(data.expiresAt).toLocaleString() }) : '');
            closeModal();
            toast(t('profile.tokenReset'));
          } catch (err) { toast(err.message, 'error'); }
          finally { btn.disabled = false; }
        },
      },
    ],
  });
});
$('#unlink-discord-btn')?.addEventListener('click', () => {
  if (!state.user || !state.user.linked) return;
  openModal({
    title: t('profile.unlinkTitle'),
    body: `<p class="muted">${esc(t('profile.unlinkDesc'))}</p>
      <label>${esc(t('profile.unlinkPassword'))}<input data-unlink-password type="password" autocomplete="current-password" placeholder="${esc(t('profile.unlinkPasswordPlaceholder'))}" /></label>`,
    actions: [
      { label: t('common.cancel'), className: 'btn-ghost', onClick: closeModal },
      {
        label: t('profile.unlinkConfirm'), className: 'btn-danger', onClick: async btn => {
          const password = document.querySelector('#modal-root [data-unlink-password]')?.value || '';
          if (!password) { toast(t('profile.unlinkPasswordRequired'), 'error'); return; }
          btn.disabled = true;
          try {
            await api('/api/profile/unlink-discord', { method: 'POST', body: JSON.stringify({ password }) });
            closeModal();
            await refreshUser();
            toast(t('profile.unlinkDone'));
          } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
        },
      },
    ],
  });
});
$('#twofa-toggle-btn').addEventListener('click', async e => {
  const enabled = !!(state.user && state.user.twofaEnabled);
  if (enabled) {
    openModal({
      title: t('profile.twofaDisable'),
      body: `<p class="muted">${esc(t('profile.twofaDisableDesc'))}</p>
        <label>${esc(t('auth.twofaCode'))}<input data-twofa-code inputmode="numeric" maxlength="6" placeholder="${esc(t('auth.twofaPlaceholder'))}" /></label>`,
      actions: [
        { label: t('common.cancel'), className: 'btn-ghost', onClick: closeModal },
        {
          label: t('profile.twofaDisable'),
          className: 'btn-primary',
          onClick: async btn => {
            const code = document.querySelector('#modal-root [data-twofa-code]')?.value.trim() || '';
            btn.disabled = true;
            try {
              await api('/api/2fa/disable', { method: 'POST', body: JSON.stringify({ code }) });
              if (state.user) state.user.twofaEnabled = false;
              closeModal();
              syncTwofaChrome();
              loadTwofaInfo().catch(() => {});
              toast(t('profile.twofaDisabled'));
            } catch (err) { toast(err.message, 'error'); }
            finally { btn.disabled = false; }
          },
        },
      ],
    });
    return;
  }

  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/2fa/setup', { method: 'POST' });
    openModal({
      title: t('profile.twofaEnable'),
      body: `<p class="muted">${esc(t('profile.twofaSetupDesc'))}</p>
        <div class="twofa-qr">${data.otpauthUrl && window.QrCode ? window.QrCode.toSvg(data.otpauthUrl, { size: 180, margin: 4, className: 'qr-code' }) : ''}</div>
        <div class="link-box"><code>${esc(data.secret)}</code><button type="button" class="btn btn-soft" data-twofa-copy>${esc(t('profile.copy'))}</button></div>
        <label>${esc(t('auth.twofaCode'))}<input data-twofa-code inputmode="numeric" maxlength="6" placeholder="${esc(t('auth.twofaPlaceholder'))}" /></label>`,
      actions: [
        { label: t('common.cancel'), className: 'btn-ghost', onClick: closeModal },
        {
          label: t('profile.twofaConfirm'),
          className: 'btn-primary',
          onClick: async btn => {
            const code = document.querySelector('#modal-root [data-twofa-code]')?.value.trim() || '';
            btn.disabled = true;
            try {
              await api('/api/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) });
              if (state.user) state.user.twofaEnabled = true;
              closeModal();
              syncTwofaChrome();
              loadTwofaInfo().catch(() => {});
              toast(t('profile.twofaEnabled'));
            } catch (err) { toast(err.message, 'error'); }
            finally { btn.disabled = false; }
          },
        },
      ],
    });
    const copyBtn = document.querySelector('#modal-root [data-twofa-copy]');
    if (copyBtn) copyBtn.onclick = () => copyText(data.secret, copyBtn);
  } catch (err) { toast(err.message, 'error'); }
  finally { e.currentTarget.disabled = false; }
});

$('#pw-btn').addEventListener('click', async e => {
  e.currentTarget.disabled = true;
  try {
    await api('/api/profile/password', {
      method: 'POST', body: JSON.stringify({ currentPassword: $('#pw-current').value, newPassword: $('#pw-new').value }),
    });
    $('#pw-current').value = '';
    $('#pw-new').value = '';
    toast(t('profile.passwordSuccess'));
  } catch (err) { toast(err.message, 'error'); }
  finally { e.currentTarget.disabled = false; }
});

// ==================== TÊN HIỂN THỊ / TÊN ĐĂNG NHẬP / PIN 2FA ====================
function showProfileResult(selector, message, error = false) {
  const box = $(selector);
  if (!box) return;
  box.className = `result-box${error ? ' error' : ''}`;
  setText(box, String(message || ''));
  box.classList.remove('hidden');
}

$('#display-name-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const data = await api('/api/profile/display-name', {
      method: 'POST', body: JSON.stringify({ displayName: $('#display-name-input').value }),
    });
    if (state.user) {
      state.user.displayName = data.displayName;
      state.user.displayNameChanges = { allowed: data.allowed, used: data.used, remaining: data.remaining, limit: data.limit };
    }
    setText('#profile-display-name', data.displayName);
    setText('#display-name-left', `${num(data.remaining)}/${num(data.limit)}`);
    $('#display-name-input').value = '';
    showProfileResult('#display-name-result', t('profile.displayNameChanged', { name: data.displayName, remaining: num(data.remaining) }));
  } catch (err) {
    showProfileResult('#display-name-result', err.message, true);
  } finally { btn.disabled = false; }
});

$('#avatar-save-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const data = await api('/api/profile/avatar', {
      method: 'POST', body: JSON.stringify({ url: $('#avatar-url-input').value }),
    });
    if (state.user) state.user.avatar = data.avatar;
    applyUser();
    $('#avatar-url-input').value = '';
    showProfileResult('#avatar-result', t('profile.avatarSaved'));
  } catch (err) {
    showProfileResult('#avatar-result', err.message, true);
  } finally { btn.disabled = false; }
});

$('#avatar-clear-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const data = await api('/api/profile/avatar', { method: 'DELETE' });
    if (state.user) state.user.avatar = data.avatar;
    applyUser();
    $('#avatar-url-input').value = '';
    showProfileResult('#avatar-result', t('profile.avatarCleared'));
  } catch (err) {
    showProfileResult('#avatar-result', err.message, true);
  } finally { btn.disabled = false; }
});

$('#username-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const data = await api('/api/profile/username', {
      method: 'POST',
      body: JSON.stringify({ username: $('#username-new').value, password: $('#username-password').value }),
    });
    if (state.user) state.user.username = data.username;
    setText('#profile-username', data.username);
    $('#username-password').value = '';
    $('#username-new').value = '';
    showProfileResult('#username-result', t('profile.loginNameChanged', { name: data.username, cost: num(data.cost), balance: num(data.newBalance) }));
    await refreshUser();
  } catch (err) {
    showProfileResult('#username-result', err.message, true);
  } finally { btn.disabled = false; }
});

async function loadPinStatus() {
  if (!state.user) return;
  try {
    const data = await api('/api/2fa/pin/status');
    setText('#pin-status', data.enabled ? t('profile.pinOn') : t('profile.pinOff'));
    $('#pin-disable-btn')?.classList.toggle('hidden', !data.enabled);
    $('#pin-totp-wrap')?.classList.toggle('hidden', !(state.user && state.user.twofaEnabled));
  } catch (e) { /* bỏ qua */ }
}

$('#pin-save-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api('/api/2fa/pin', {
      method: 'POST',
      body: JSON.stringify({ pin: $('#pin-value').value, password: $('#pin-password').value }),
    });
    $('#pin-value').value = '';
    $('#pin-password').value = '';
    showProfileResult('#pin-result', t('profile.pinSaved'));
    await loadPinStatus();
  } catch (err) {
    showProfileResult('#pin-result', err.message, true);
  } finally { btn.disabled = false; }
});

$('#pin-disable-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  if (!window.confirm(t('profile.pinConfirmDisable'))) return;
  btn.disabled = true;
  try {
    await api('/api/2fa/pin', {
      method: 'DELETE',
      body: JSON.stringify({ password: $('#pin-password').value, code: $('#pin-totp-code')?.value || '' }),
    });
    showProfileResult('#pin-result', t('profile.pinDisabled'));
    await loadPinStatus();
  } catch (err) {
    showProfileResult('#pin-result', err.message, true);
  } finally { btn.disabled = false; }
});

// ==================== ADMIN ====================
async function loadAdminOverview() {
  const data = await api('/api/admin/overview');
  const s = data.stats;
  $('#admin-stats').innerHTML = `
    <div class="card stat">${icon('users', 20)}<div><b>${num(s.users)}</b><small>${esc(t('admin.userCount', { count: num(s.linked) }))}</small></div></div>
    <div class="card stat">${icon('shop', 20)}<div><b>${num(s.items)}</b><small>${esc(t('admin.products'))}</small></div></div>
    <div class="card stat">${icon('orders', 20)}<div><b>${num(s.purchases)}</b><small>${esc(t('admin.orders'))}</small></div></div>
    <div class="card stat">${icon('coin', 20)}<div><b>${num(s.revenue)}</b><small>${esc(t('admin.coinSold', { source: s.gistEnabled ? 'Postgres' : 'Local' }))}</small></div></div>`;
  $('#admin-purchases').innerHTML = data.recentPurchases.length
    ? data.recentPurchases.map(p => `<div class="mini-row"><span>${esc(p.itemName)} ×${p.quantity}</span><b>${num(p.totalPrice)} xu</b></div>`).join('')
    : `<div class="empty">${esc(t('admin.noOrders'))}</div>`;
  $('#admin-payouts').innerHTML = data.payouts.length
    ? data.payouts.map(p => `<div class="mini-row"><span>${esc(t('admin.period', { period: p.period }))}</span><b>${num(p.total)} coin</b></div>`).join('')
    : `<div class="empty">${esc(t('admin.noPayouts'))}</div>`;
}

async function loadAdmin() {
  try {
    await loadAdminOverview();
    loadAdminPanel(state.adminTab);
  } catch (err) { toast(err.message, 'error'); }
}

$('#admin-refresh-overview').addEventListener('click', () => loadAdminOverview().catch(err => toast(err.message, 'error')));

async function loadAdminItems() {
  const data = await api('/api/admin/items');
  // Chỉ hàng hệ thống được phép xuất hiện trong mục Shop của admin.
  // Hàng seller/user-shop có shop_id đã bị BE lọc khỏi `items`.
  renderAdminItemTable($('#admin-items'), data.items || []);
}

function renderAdminItemTable(root, items) {
  if (!root) return;
  root.innerHTML = items.length ? `<table class="data-table products-table admin-products-table"><thead><tr>
    <th>${esc(t('seller.productName'))}</th>
    <th>${esc(t('admin.category'))}</th>
    <th>${esc(t('admin.priceCoin'))}</th><th>${esc(t('seller.stock'))}</th>
    <th>${esc(t('orders.status'))}</th><th>${esc(t('seller.actions'))}</th>
  </tr></thead><tbody>${items.map(item => `<tr>
    <td class="product-info-cell">
      ${(() => { const img = item.logoUrl; return `<div class="${img ? 'product-img-thumb' : 'product-img-placeholder'}">${img ? `<img src="${esc(img)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'product-img-placeholder',textContent:'?'}))" />` : `<span>${esc(String(item.name || '?').trim().charAt(0).toUpperCase())}</span>`}</div>`; })()}
      <div class="product-name-info"><strong>${esc(item.name)}</strong><small>${esc(item.description || '')}</small></div>
    </td>
    <td><span class="store-tag">${esc(item.category)}</span></td>
    <td class="price-cell">${esc(priceLabel(item.price, item.currency, item.priceText))}</td>
    <td><span class="${Number(item.stock) > 0 ? 'stock-ok' : 'stock-out'}">${num(item.stock)}</span></td>
    <td><span class="status-pill ${item.active === false ? 'status-inactive' : 'status-active'}">${esc(t(item.active === false ? 'seller.statusInactive' : 'seller.statusActive'))}</span></td>
    <td class="actions-cell">
      <button class="btn-icon-action accounts" data-addstock="${esc(item.id)}" title="${esc(t('admin.addStock'))}"><span class="ico">${icon('plus', 16)}</span></button>
      <button class="btn-icon-action edit" data-edititem="${esc(item.id)}" title="${esc(t('admin.edit'))}"><span class="ico">${icon('settings', 16)}</span></button>
      <button class="btn-icon-action danger" data-delitem="${esc(item.id)}" title="${esc(t('admin.delete'))}"><span class="ico">${icon('trash', 16)}</span></button>
    </td>
  </tr>`).join('')}</tbody></table>` : `<div class="empty">${esc(t('admin.noPending'))}</div>`;
  $$('[data-addstock]', root).forEach(b => b.addEventListener('click', () => addStockModal(b.dataset.addstock, items.find(i => i.id === b.dataset.addstock))));
  $$('[data-edititem]', root).forEach(b => b.addEventListener('click', () => editItemModal(items.find(i => i.id === b.dataset.edititem))));
  $$('[data-delitem]', root).forEach(b => b.addEventListener('click', () => deleteItem(b.dataset.delitem)));
}

let adminUsersCache = [];
/** Tăng mỗi request: kết quả cũ về muộn không ghi đè kết quả mới. */
let adminUsersRequest = 0;

function renderAdminUsers() {
  const root = $('#admin-users');
  if (!root) return;
  root.innerHTML = adminUsersCache.length ? adminUsersCache.map(u => {
    const lock = accountLockFor(u);
    const lockText = lock
      ? `Đã khoá · ${lock.until ? formatLockRemaining(Math.max(0, lock.until - Date.now())) : 'vĩnh viễn'}`
      : '';
    return `
    <div class="mini-row">
      <span>${esc(u.username)} ${u.isAdmin ? icon('admin', 13) : ''}${userBadgeHtml(u)} ${u.discordId ? `<small class="muted">Discord ${esc(u.discordId)}</small>` : ''}
        ${lock ? `<span class="pill">${esc(lockText)}</span>` : ''}</span>
      <span>
        <b>${num(u.balance)} xu</b> <button class="btn btn-ghost btn-sm" data-adjust="coin" data-target="${esc(u.username)}" title="${esc(t('admin.currencyCoin'))}">${esc(t('admin.edit'))}</button>
        · <b>${num(u.acoin || 0)} ACOIN</b> <button class="btn btn-ghost btn-sm" data-adjust="acoin" data-target="${esc(u.username)}" title="${esc(t('admin.currencyAcoin'))}">${esc(t('admin.edit'))}</button>
        <button class="btn btn-ghost btn-sm" data-ban-user="${esc(u.id)}" title="${esc(lock ? 'Quản lý khoá tài khoản' : 'Ban / khoá tài khoản')}">${icon('lock', 13)}</button>
      </span>
    </div>`;
  }).join('') : `<div class="empty">${esc(t('admin.noPending'))}</div>`;
  $$('[data-adjust]', root).forEach(b => b.addEventListener('click', () => coinsModal(b.dataset.target, b.dataset.adjust)));
  $$('[data-ban-user]', root).forEach(b => b.addEventListener('click', () => {
    openAdminBanModal(adminUsersCache.find(u => String(u.id) === String(b.dataset.banUser)));
  }));
}

/** Menu khoá/mở khoá tài khoản: 2 thẻ toggle dùng đúng style provider Buy Device. */
function openAdminBanModal(user) {
  if (!user) return;
  const lock = accountLockFor(user);
  if (lock) {
    const body = document.createElement('div');
    body.innerHTML = `<p class="muted">Đang khoá: <b>${esc(lock.until ? new Date(lock.until).toLocaleString('vi-VN') : 'vĩnh viễn')}</b> · Lý do: ${esc(lock.reason || 'Không có lý do')}</p>`;
    openModal({
      title: `Tài khoản ${user.username}`,
      body,
      actions: [
        { label: t('auth.cancel'), onClick: closeModal },
        {
          label: 'Mở khoá', className: 'btn-danger', onClick: async btn => {
            btn.disabled = true;
            try {
              await api(`/api/admin/account-bans/${encodeURIComponent(lock.key)}/unlock`, { method: 'POST' });
              toast('Đã mở khoá tài khoản.');
              closeModal();
              await Promise.all([loadAdminUsers($('#admin-user-search')?.value || ''), loadAdminAccountBans()]);
            } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
          },
        },
      ],
    });
    return;
  }

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="cloud-provider-tabs" id="ban-kind-tabs">
      <label class="cloud-provider-tab active"><input type="radio" name="ban-kind" value="permanent" class="hidden" checked />Ban</label>
      <label class="cloud-provider-tab"><input type="radio" name="ban-kind" value="temp" class="hidden" />Temp ban</label>
    </div>
    <div id="ban-duration-wrap" class="hidden">
      <label>Thời gian<input id="ban-duration" placeholder="10m, 2h, 3d" autocomplete="off" /></label>
    </div>
    <label>Lý do<input id="ban-reason" maxlength="300" autocomplete="off" /></label>`;
  const syncKind = () => {
    const kind = (wrap.querySelector('input[name="ban-kind"]:checked') || {}).value || 'permanent';
    $$('.cloud-provider-tab', wrap).forEach(tab => tab.classList.toggle('active', tab.querySelector('input').checked));
    wrap.querySelector('#ban-duration-wrap').classList.toggle('hidden', kind !== 'temp');
  };
  wrap.querySelectorAll('input[name="ban-kind"]').forEach(input => input.addEventListener('change', syncKind));
  syncKind();

  openModal({
    title: `Ban / khoá ${user.username}`,
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: 'Xác nhận', className: 'btn-danger', onClick: async btn => {
          const kind = (wrap.querySelector('input[name="ban-kind"]:checked') || {}).value || 'permanent';
          const duration = String((wrap.querySelector('#ban-duration') || {}).value || '').trim();
          if (kind === 'temp' && !duration) return toast('Nhập thời hạn (vd 10m, 2h, 3d).', 'error');
          btn.disabled = true;
          try {
            const data = await api('/api/admin/account-bans', {
              method: 'POST',
              body: JSON.stringify({
                id: user.id,
                permanent: kind === 'permanent',
                duration: kind === 'temp' ? duration : '',
                reason: (wrap.querySelector('#ban-reason') || {}).value || '',
              }),
            });
            closeModal();
            const discordNote = data.discord && data.discord.banned
              ? ` · đã ban Discord (${(data.discord.guilds || []).join(', ')})`
              : data.discord && data.discord.error ? ` · Discord lỗi: ${data.discord.error}` : '';
            toast(`Đã khoá ${user.username} · ${data.label} · ${data.reason}${discordNote}`, 'ok');
            await Promise.all([loadAdminUsers($('#admin-user-search')?.value || ''), loadAdminAccountBans()]);
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

async function loadAdminUsers(query = '') {
  const q = String(query || '').trim();
  const seq = ++adminUsersRequest;
  const data = await api(`/api/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  // Xoá hết query (q rỗng) cũng đi qua đây -> luôn render lại từ danh sách đầy đủ.
  if (seq !== adminUsersRequest) return; // bỏ kết quả của lần gõ trước
  adminUsersCache = data.users || [];
  renderAdminUsers();
}

let adminUsersTimer = null;
$('#admin-user-search')?.addEventListener('input', () => {
  clearTimeout(adminUsersTimer);
  adminUsersTimer = setTimeout(() => {
    loadAdminUsers($('#admin-user-search').value).catch(err => toast(err.message, 'error'));
  }, 250);
});

// ==================== USER PICKER (GỢI Ý KHI NHẬP ID) ====================
/**
 * Gắn dropdown gợi ý user cho input có `data-user-picker`.
 * Picker là optional: mọi lỗi đều bị bỏ qua để input vẫn nhập tay bình thường.
 */
function bindUserPicker(input) {
  if (!input || input.dataset.pickerBound || !input.parentElement) return;
  input.dataset.pickerBound = '1';
  try {
    input.parentElement.classList.add('user-picker-host');
    const dropdown = document.createElement('div');
    dropdown.className = 'user-picker-dropdown hidden';
    dropdown.setAttribute('role', 'listbox');
    input.parentElement.appendChild(dropdown);

    let items = [];
    let active = -1;
    let timer = null;
    let seq = 0;

    const close = () => {
      dropdown.classList.add('hidden');
      dropdown.innerHTML = '';
      items = [];
      active = -1;
    };

    const fill = item => {
      if (!item) return;
      input.value = item.id;
      // Chỉ báo change: tránh input event kích hoạt lại tìm kiếm và mở dropdown.
      input.dispatchEvent(new Event('change', { bubbles: true }));
      close();
    };

    const render = () => {
      if (!items.length) {
        dropdown.innerHTML = `<div class="user-picker-empty">${esc(t('admin.userPickerEmpty'))}</div>`;
      } else {
        dropdown.innerHTML = items.map((item, i) => `
          <div class="user-picker-item${i === active ? ' active' : ''}" role="option" data-index="${i}" aria-selected="${i === active}">
            <span class="user-picker-avatar">${identiconHtml(item.id || item.label, 28)}</span>
            <span class="user-picker-text"><b>${esc(item.label)}</b><small>${esc(item.sub || '')}</small></span>
            <span class="user-picker-meta"><span class="pill">${esc(item.kind)}</span><code>${esc(item.id)}</code></span>
          </div>`).join('');
      }
      dropdown.classList.remove('hidden');
      const activeEl = dropdown.querySelector('.user-picker-item.active');
      if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
      $$('.user-picker-item', dropdown).forEach(el => {
        el.addEventListener('mousedown', e => {
          e.preventDefault();
          fill(items[Number(el.dataset.index)]);
        });
      });
    };

    const search = async () => {
      const q = String(input.value || '').trim();
      const current = ++seq;
      // Cho phép từng input chọn nguồn gợi ý (admin dùng /api/admin/user-search,
      // mục Chuyển coin dùng /api/users/search cho user thường).
      const source = input.dataset.userPickerSource || '/api/admin/user-search';
      try {
        const data = await api(`${source}?q=${encodeURIComponent(q)}`);
        if (current !== seq) return; // bỏ kết quả của lần gõ trước
        items = data.results || [];
        active = items.length ? 0 : -1;
        render();
      } catch (e) { if (current === seq) close(); }
    };

    input.setAttribute('autocomplete', 'off');
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(search, 250);
    });
    input.addEventListener('focus', () => { if (!String(input.value || '').trim()) search(); });
    input.addEventListener('keydown', e => {
      if (dropdown.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!items.length) return;
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        render();
      } else if (e.key === 'Enter') {
        if (active >= 0 && items[active]) { e.preventDefault(); fill(items[active]); }
      } else if (e.key === 'Escape') {
        close();
      }
    });
    input.addEventListener('blur', () => setTimeout(close, 150));
  } catch (e) { /* picker lỗi: input vẫn dùng bình thường */ }
}

$$('[data-user-picker]').forEach(bindUserPicker);

// ==================== ADMIN: TÀI KHOẢN ĐANG KHOÁ ====================
/** Cache khoá tài khoản để hiện badge trên user list. */
let adminAccountLocks = [];

function accountLockFor(user) {
  if (!user) return null;
  return adminAccountLocks.find(lock => String(lock.key) === String(user.id)
    || (user.discordId && String(lock.key) === String(user.discordId))) || null;
}

async function loadAdminAccountBans() {
  const root = $('#admin-account-bans');
  if (!root) return;
  try {
    const data = await api('/api/admin/account-bans');
    const rows = data.locks || [];
    adminAccountLocks = rows;
    // Cập nhật badge "Đã khoá" trên user list.
    if (adminUsersCache.length) renderAdminUsers();
    root.innerHTML = rows.length ? rows.map(r => `
      <div class="mini-row">
        <span><b>${esc(r.key)}</b><br /><small class="muted">${esc(r.reason || 'Không có lý do')} · ${r.until ? new Date(r.until).toLocaleString('vi-VN') : 'vĩnh viễn'}</small></span>
        <button class="btn btn-soft btn-sm" data-account-unlock="${esc(r.key)}">Mở khoá</button>
      </div>`).join('') : `<div class="empty">Không có tài khoản nào bị khoá.</div>`;
    $$('[data-account-unlock]', root).forEach(btn => btn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/account-bans/${encodeURIComponent(btn.dataset.accountUnlock)}/unlock`, { method: 'POST' });
        toast('Đã mở khoá.');
        loadAdminAccountBans();
      } catch (err) { toast(err.message, 'error'); }
    }));
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}
$('#admin-account-bans-refresh')?.addEventListener('click', loadAdminAccountBans);

// ==================== ROLE QUẢN LÝ (chỉ admin thật gán) ====================
let adminRolesCache = [];
let adminRolesRegistry = {};

/** Nhãn role: ưu tiên i18n, thiếu thì lấy label từ registry server. */
function roleLabel(role) {
  const key = `admin.role_${role}`;
  const text = t(key);
  return text === key ? ((adminRolesRegistry[role] || {}).label || role) : text;
}

async function loadAdminRoles() {
  const list = $('#admin-roles-list');
  if (!list) return;
  const data = await api('/api/admin/roles');
  adminRolesCache = data.roles || [];
  adminRolesRegistry = data.registry || {};
  const valid = data.valid || Object.keys(adminRolesRegistry);
  const checks = $('#admin-roles-checks');
  if (checks) {
    // Thẻ toggle giống tab provider Buy Device; checkbox ẩn bên trong để đọc/submit.
    checks.innerHTML = valid.map(role => `
      <label class="role-toggle" data-role-toggle="${esc(role)}">
        <input type="checkbox" id="admin-role-${esc(role)}" value="${esc(role)}" />
        <span>${esc(roleLabel(role))}</span>
      </label>`).join('');
    $$('#admin-roles-checks input[type="checkbox"]').forEach(box => {
      box.addEventListener('change', () => box.closest('.role-toggle')?.classList.toggle('active', box.checked));
    });
  }
  const me = data.me || {};
  const mine = (me.roles || []).map(roleLabel).join(', ');
  setText('#admin-roles-me', `${me.id || '?'} · ${me.isAdmin
    ? t('admin.rolesMeAdmin')
    : mine ? t('admin.rolesMe', { roles: mine }) : t('admin.rolesMeNone')}`);
  renderAdminRoles();
}

function renderAdminRoles() {
  const list = $('#admin-roles-list');
  if (!list) return;
  list.innerHTML = adminRolesCache.length ? adminRolesCache.map(entry => `
    <div class="mini-row">
      <span><b>${esc(entry.id)}</b>${entry.name ? ` · ${esc(entry.name)}` : ''}<br /><small class="muted">${esc((entry.roles || []).map(roleLabel).join(', '))}</small></span>
      <span>
        <button class="btn btn-ghost btn-sm" data-role-edit="${esc(entry.id)}">${esc(t('admin.edit'))}</button>
        <button class="btn btn-danger btn-sm" data-role-remove="${esc(entry.id)}">${esc(t('admin.delete'))}</button>
      </span>
    </div>`).join('') : `<div class="empty">${esc(t('admin.rolesEmpty'))}</div>`;
  $$('[data-role-edit]', list).forEach(btn => btn.addEventListener('click', () => fillAdminRoleForm(btn.dataset.roleEdit)));
  $$('[data-role-remove]', list).forEach(btn => btn.addEventListener('click', () => removeAdminRole(btn.dataset.roleRemove)));
}

function fillAdminRoleForm(id) {
  const entry = adminRolesCache.find(item => item.id === id);
  if (!entry) return;
  const input = $('#admin-roles-id');
  if (input) input.value = entry.id;
  $$('#admin-roles-checks input[type="checkbox"]').forEach(box => {
    box.checked = (entry.roles || []).includes(box.value);
    box.closest('.role-toggle')?.classList.toggle('active', box.checked);
  });
}

async function saveAdminRole() {
  const id = String($('#admin-roles-id')?.value || '').trim();
  const roles = $$('#admin-roles-checks input[type="checkbox"]').filter(box => box.checked).map(box => box.value);
  const box = $('#admin-roles-result');
  if (!id) return toast(t('admin.rolesIdRequired'), 'error');
  try {
    await api('/api/admin/roles', { method: 'POST', body: JSON.stringify({ id, roles }) });
    await loadAdminRoles();
    if (box) {
      box.className = 'result-box';
      setText(box, roles.length ? t('admin.rolesSaved') : t('admin.rolesRemoved'));
      box.classList.remove('hidden');
    }
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  }
}

async function removeAdminRole(id) {
  try {
    await api(`/api/admin/roles/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast(t('admin.rolesRemoved'));
    await loadAdminRoles();
  } catch (err) { toast(err.message, 'error'); }
}

$('#admin-roles-save')?.addEventListener('click', saveAdminRole);

async function loadAdminWeeklyRewards() {
  const input = $('#admin-weekly-rewards');
  if (!input) return;
  const data = await api('/api/admin/weekly-rewards');
  input.value = (data.rewards || []).join(', ');
  input.placeholder = (data.defaults || []).join(', ');
  input.title = `Tối thiểu ${num(data.minLinks)} link để lên BXH.`;
}

let adminGmailCache = [];

function gmailAdminStatus(task) {
  return t(gmailStatusKey(task.status));
}

async function loadAdminGmail() {
  const list = $('#admin-gmail-list');
  if (!list) return;
  list.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  const data = await api('/api/admin/gmail');
  adminGmailCache = data.tasks || [];
  setText('#admin-gmail-stats', t('admin.gmailStats', {
    pending: num(data.pending || 0), approved: num(data.approved || 0), rejected: num(data.rejected || 0),
  }));
  renderAdminGmail();
}

$('#admin-gmail-copy-pending').addEventListener('click', async () => {
  try {
    if (!adminGmailCache.length) await loadAdminGmail();
    const emails = adminGmailCache.filter(task => task.status === 'pending').map(task => task.email).filter(Boolean);
    if (!emails.length) return toast('Không có Gmail chờ duyệt.', 'info');
    await navigator.clipboard.writeText(emails.join('\n'));
    toast(`Đã copy ${emails.length} Gmail chờ duyệt.`, 'ok');
  } catch (err) {
    toast(err.message || 'Không copy được.', 'error');
  }
});

function renderAdminGmail() {
  const list = $('#admin-gmail-list');
  if (!list) return;
  const q = String(($('#admin-gmail-search') || {}).value || '').trim().toLowerCase();
  const tasks = adminGmailCache.filter(task =>
    !q || String(task.email || '').toLowerCase().includes(q) || String(task.username || '').toLowerCase().includes(q));
  if (!tasks.length) {
    list.innerHTML = `<div class="empty">${esc(q ? t('admin.gmailNoMatch') : t('admin.gmailEmpty'))}</div>`;
    return;
  }
  list.innerHTML = tasks.map(task => `
    <div class="gmail-admin-row${task.pinned ? ' pinned' : ''}">
      <div class="gmail-admin-main">
        <div class="gmail-admin-title">
          <b>${esc(task.email)}</b>
          ${task.pinned ? `<span class="gmail-pin-badge">${icon('star-filled', 12)}</span>` : ''}
          <span class="gmail-status ${esc(task.status)}">${esc(gmailAdminStatus(task))}</span>
        </div>
        <small class="muted">${esc(task.username || '—')} · ${esc(String(task.createdAt || '').slice(0, 16).replace('T', ' '))}</small>
        ${task.rejectReason ? `<small class="gmail-reject-note">${esc(task.rejectReason)}</small>` : ''}
      </div>
      <div class="gmail-admin-actions">
        <button class="btn-icon-action" data-gmail-copy="${esc(task.id)}" title="${esc(t('gmail.copy'))}"><span class="ico">${icon('copy', 15)}</span></button>
        <button class="btn-icon-action${task.pinned ? ' active' : ''}" data-gmail-pin="${esc(task.id)}" title="${esc(t(task.pinned ? 'gmail.unpin' : 'gmail.pin'))}"><span class="ico">${icon(task.pinned ? 'star-filled' : 'star', 15)}</span></button>
        ${task.status === 'pending' ? `
          <button class="btn btn-soft btn-sm" data-gmail-approve="${esc(task.id)}">${esc(t('gmail.approve'))}</button>
          <button class="btn btn-ghost btn-sm" data-gmail-reject="${esc(task.id)}">${esc(t('gmail.reject'))}</button>` : ''}
      </div>
    </div>`).join('');
  renderIcons(list);
}

function gmailApproveModal(task) {
  openModal({
    title: t('gmail.approveTitle'),
    body: `<p class="muted">${esc(t('gmail.approveConfirm', { email: task.email, reward: num(task.reward || state.googleReward || 2000) }))}</p>`,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('gmail.approve'), className: 'btn-primary', onClick: async btn => {
          btn.disabled = true;
          try {
            await api(`/api/admin/gmail/${task.id}/approve`, { method: 'POST' });
            closeModal();
            toast(t('gmail.approvedToast', { email: task.email, reward: num(task.reward || state.googleReward || 2000) }));
            await Promise.all([loadAdminGmail(), loadAdminUsers()]);
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

function gmailRejectModal(task) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="muted">${esc(t('gmail.rejectConfirm', { email: task.email }))}</p>
    <label>${esc(t('gmail.rejectReason'))}<textarea id="gmail-reject-reason" rows="4" placeholder="${esc(t('gmail.rejectReasonPlaceholder'))}"></textarea></label>`;
  openModal({
    title: t('gmail.rejectTitle'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('gmail.reject'), className: 'btn-danger', onClick: async btn => {
          btn.disabled = true;
          try {
            await api(`/api/admin/gmail/${task.id}/reject`, {
              method: 'POST',
              body: JSON.stringify({ reason: wrap.querySelector('#gmail-reject-reason').value }),
            });
            closeModal();
            toast(t('gmail.rejectedToast', { email: task.email }));
            await loadAdminGmail();
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

$('#admin-gmail-refresh')?.addEventListener('click', () => loadAdminGmail().catch(err => toast(err.message, 'error')));
$('#admin-gmail-search')?.addEventListener('input', renderAdminGmail);
$('#admin-gmail-list')?.addEventListener('click', async e => {
  const copyBtn = e.target.closest('[data-gmail-copy]');
  if (copyBtn) {
    const task = adminGmailCache.find(t => t.id === copyBtn.dataset.gmailCopy);
    if (task) copyText(`${task.email}|${task.password || ''}`);
    return;
  }
  const pinBtn = e.target.closest('[data-gmail-pin]');
  if (pinBtn) {
    const task = adminGmailCache.find(t => t.id === pinBtn.dataset.gmailPin);
    if (!task) return;
    pinBtn.disabled = true;
    try {
      await api(`/api/admin/gmail/${task.id}/pin`, {
        method: 'POST', body: JSON.stringify({ pinned: !task.pinned }),
      });
      await loadAdminGmail();
    } catch (err) { pinBtn.disabled = false; toast(err.message, 'error'); }
    return;
  }
  const approveBtn = e.target.closest('[data-gmail-approve]');
  if (approveBtn) {
    const task = adminGmailCache.find(t => t.id === approveBtn.dataset.gmailApprove);
    if (task) gmailApproveModal(task);
    return;
  }
  const rejectBtn = e.target.closest('[data-gmail-reject]');
  if (rejectBtn) {
    const task = adminGmailCache.find(t => t.id === rejectBtn.dataset.gmailReject);
    if (task) gmailRejectModal(task);
  }
});

async function loadAdminExchangeRate() {
  try {
    const data = await api('/api/admin/exchange-rate');
    $('#admin-exchange-rate').value = data.coinPerAcoin || 1000;
  } catch (err) { /* giữ giá trị mặc định nếu route chưa sẵn */ }
}

$('#admin-exchange-rate-save').addEventListener('click', async e => {
  const box = $('#admin-exchange-rate-result');
  const coinPerAcoin = Math.max(1, Number($('#admin-exchange-rate').value) || 1000);
  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/admin/exchange-rate', {
      method: 'POST', body: JSON.stringify({ coinPerAcoin }),
    });
    if (state.user) state.user.exchangeRate = data.coinPerAcoin;
    applyUser();
    box.className = 'result-box';
    setText(box, t('admin.rateSaved', { rate: num(data.coinPerAcoin) }));
    box.classList.remove('hidden');
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { e.currentTarget.disabled = false; }
});

async function loadAdminEconomy() {
  try {
    const data = await api('/api/admin/economy');
    const c = data.config;
    $('#admin-reward-link4m').value = c.linkRewards.link4m;
    $('#admin-reward-layma').value = c.linkRewards.layma;
    $('#admin-reward-bbmkts').value = c.linkRewards.bbmkts;
    $('#admin-reward-2ktraffic').value = c.linkRewards['2ktraffic'];
    $('#admin-cost-vm').value = c.deviceCosts.VM;
    $('#admin-cost-vsa').value = c.deviceCosts.VSA;
    $('#admin-cost-vs').value = c.deviceCosts.VS;
    $('#admin-cost-ug').value = c.deviceCosts.UG;
    if ($('#admin-cost-ug2')) $('#admin-cost-ug2').value = c.deviceCosts.UG2;
    $('#admin-cost-buycloud').value = c.deviceCosts.BUYCLOUD;
    $('#admin-cost-bypass').value = c.deviceCosts.BYPASS;
    $('#admin-withdraw-rate').value = c.withdrawRate;
    $('#admin-withdraw-fee').value = c.withdrawFee;
    $('#admin-topup-fee-bank').value = c.topupFees.bank;
    $('#admin-topup-fee-card').value = c.topupFees.card;
    if ($('#admin-reward-google')) $('#admin-reward-google').value = c.googleReward;
    if (c.googleReward) {
      state.googleReward = c.googleReward;
      const pill = $('#gmail-reward-pill');
      if (pill) setText(pill, t('gmail.rewardPill', { reward: num(c.googleReward) }));
    }
    $('#admin-exchange-rate').value = c.coinPerAcoin;
    loadManagerSalary().catch(() => {});
  } catch (err) { /* giữ mặc định nếu route chưa sẵn */ }
}

function readEconomyForm() {
  const readFee = (sel, fallback) => {
    const raw = $(sel).value;
    const n = Number(raw);
    return raw === '' || !Number.isFinite(n) ? fallback : Math.min(99, Math.max(0, n));
  };
  return {
    linkRewards: {
      link4m: Math.max(1, Number($('#admin-reward-link4m').value) || 409),
      layma: Math.max(1, Number($('#admin-reward-layma').value) || 450),
      bbmkts: Math.max(1, Number($('#admin-reward-bbmkts').value) || 259),
      '2ktraffic': Math.max(1, Number($('#admin-reward-2ktraffic').value) || 250),
    },
    deviceCosts: {
      VM: Math.max(1, Number($('#admin-cost-vm').value) || 60),
      VSA: Math.max(1, Number($('#admin-cost-vsa').value) || 150),
      VS: Math.max(1, Number($('#admin-cost-vs').value) || 100),
      UG: Math.max(1, Number($('#admin-cost-ug').value) || 490),
      UG2: Math.max(1, Number($('#admin-cost-ug2')?.value) || 300),
      BUYCLOUD: Math.max(1, Number($('#admin-cost-buycloud').value) || 10),
      BYPASS: Math.max(1, Number($('#admin-cost-bypass').value) || 10),
    },
    withdrawRate: Math.max(1, Number($('#admin-withdraw-rate').value) || 9000),
    withdrawFee: Math.min(99, Math.max(0, Number($('#admin-withdraw-fee').value) || 0)),
    topupFees: {
      bank: readFee('#admin-topup-fee-bank', economyDefaults.topupFees.bank),
      card: readFee('#admin-topup-fee-card', economyDefaults.topupFees.card),
    },
    googleReward: Math.max(1, Number($('#admin-reward-google')?.value) || state.googleReward || 2000),
    coinPerAcoin: Math.max(1, Number($('#admin-exchange-rate').value) || 1000),
  };
}

const economyDefaults = {
  topupFees: { bank: 10, card: 20 },
};

$('#admin-economy-save').addEventListener('click', async e => {
  const box = $('#admin-economy-result');
  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/admin/economy', { method: 'POST', body: JSON.stringify(readEconomyForm()) });
    if (state.user) state.user.exchangeRate = data.config.coinPerAcoin;
    if (data.config.googleReward) state.googleReward = data.config.googleReward;
    applyUser();
    box.className = 'result-box';
    setText(box, t('admin.economySaved'));
    box.classList.remove('hidden');
    await loadAdminEconomy();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { e.currentTarget.disabled = false; }
});

$('#admin-economy-reset').addEventListener('click', async e => {
  const box = $('#admin-economy-result');
  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/admin/economy/reset', { method: 'POST' });
    if (state.user) state.user.exchangeRate = data.config.coinPerAcoin;
    applyUser();
    box.className = 'result-box';
    setText(box, t('admin.economyResetDone'));
    box.classList.remove('hidden');
    await loadAdminEconomy();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { e.currentTarget.disabled = false; }
});

async function loadAdminMigration() {
  try {
    const data = await api('/api/admin/economy/migration');
    const pill = $('#admin-migration-status');
    setText(pill, data.running ? t('admin.migrationRunning')
      : data.done ? t('admin.migrationDone', { users: num(data.users) })
        : t('admin.migrationIdle'));
    $('#admin-migration-btn').disabled = !!(data.done || data.running);
  } catch (err) { /* giữ trạng thái mặc định */ }
}

$('#admin-migration-btn').addEventListener('click', async e => {
  if (!confirm(t('admin.migrationConfirm'))) return;
  const box = $('#admin-migration-result');
  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/admin/economy/migrate-x10', {
      method: 'POST', body: JSON.stringify({ confirm: true }),
    });
    box.className = 'result-box';
    setText(box, data.skipped ? t('admin.migrationSkipped') : t('admin.migrationDone', { users: num(data.users) }));
    box.classList.remove('hidden');
    await loadAdminMigration();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { e.currentTarget.disabled = false; }
});

async function loadAdminHanamiAccounts() {
  try {
    const data = await api('/api/admin/hanami/test-accounts');
    $('#admin-hanami-accounts').value = data.raw || '';
  } catch (err) { /* giữ trống nếu route chưa sẵn */ }
}

$('#admin-hanami-accounts-save').addEventListener('click', async e => {
  const box = $('#admin-hanami-accounts-result');
  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/admin/hanami/test-accounts', {
      method: 'POST', body: JSON.stringify({ accounts: $('#admin-hanami-accounts').value }),
    });
    box.className = 'result-box';
    setText(box, t('admin.hanamiAccountsSaved', { count: num(data.count) }));
    box.classList.remove('hidden');
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { e.currentTarget.disabled = false; }
});

/** Ẩn/hiện cả card chứa phần tử; dùng cho Manager Dashboard lọc theo quyền. */
function toggleAdminCard(selector, visible) {
  const card = $(selector)?.closest('.card');
  if (card) card.classList.toggle('hidden', !visible);
}

async function loadAdminTopupOrders() {
  const root = $('#admin-topup-orders');
  if (!root) return;
  root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/admin/topup/orders?limit=20');
    const orders = data.orders || [];
    root.innerHTML = orders.length ? orders.map(o => `
      <div class="mini-row">
        <span>${esc(o.telco || '')} ${num(o.amount / 1000)}k · ${esc(o.username || o.userKey || '')}${userBadgeHtml({ badge: o.badge })} <span class="pill">${esc(topupStatusLabel(o.status))}</span>${o.coins ? ` +${num(o.coins)}` : ''}</span>
        ${o.status === 'success' ? '' : `<span class="form-row">
          <input type="number" min="1" style="width:96px" value="${Number(o.coins) || 0}" data-topup-coins="${esc(o.id)}" />
          <button class="btn btn-soft btn-sm" data-topup-credit="${esc(o.id)}">${icon('check', 13)}<span>${esc(t('admin.topupCredit'))}</span></button>
        </span>`}
      </div>`).join('') : `<div class="empty">${esc(t('topup.empty'))}</div>`;
    $$('[data-topup-credit]', root).forEach(btn => btn.addEventListener('click', async () => {
      const id = btn.dataset.topupCredit;
      const input = root.querySelector(`[data-topup-coins="${id}"]`);
      const coins = Number(input && input.value);
      if (!(coins > 0)) return toast(t('admin.topupCoinsRequired'), 'error');
      btn.disabled = true;
      try {
        await api(`/api/admin/topup/orders/${encodeURIComponent(id)}/credit`, { method: 'POST', body: JSON.stringify({ coins }) });
        toast(t('admin.topupCredited'));
        loadAdminTopupOrders();
      } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
    }));
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$('#admin-topup-refresh')?.addEventListener('click', () => loadAdminTopupOrders());

async function loadSellerSettings() {
  const input = $('#admin-seller-limit');
  if (!input) return;
  const data = await api('/api/admin/sellers/settings');
  input.value = Number(data.maxSellers || 0);
}

$('#admin-seller-limit-save')?.addEventListener('click', async () => {
  const box = $('#admin-seller-limit-result');
  try {
    const maxSellers = Math.max(0, Number($('#admin-seller-limit').value) || 0);
    const data = await api('/api/admin/sellers/settings', { method: 'POST', body: JSON.stringify({ maxSellers }) });
    if (box) {
      box.className = 'result-box';
      setText(box, t('admin.sellerLimitSaved', { count: num(data.maxSellers) }));
      box.classList.remove('hidden');
    }
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  }
});

async function loadAdminComplaints() {
  const root = $('#admin-complaints');
  if (!root) return;
  root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/admin/complaints');
    renderAdminComplaints(data.complaints || []);
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

/** Danh sách khiếu nại: huy hiệu cạnh tên người mua/người bán + nút duyệt/từ chối. */
function renderAdminComplaints(rows) {
  const root = $('#admin-complaints');
  if (!root) return;
  if (!rows.length) { root.innerHTML = `<div class="empty">${esc(t('admin.noPending'))}</div>`; return; }
  root.innerHTML = rows.map(c => `
    <div class="mini-row">
      <span>${icon('warning', 14)} <b>${esc(c.buyerName || c.buyerId)}</b>${userBadgeHtml({ badge: c.buyerBadge })}
        <small class="muted">→ ${esc(t('admin.complaintSeller'))}: ${esc(c.sellerName || c.sellerId)}</small>${userBadgeHtml({ badge: c.sellerBadge })}
        <span class="pill">${esc(statusLabel(c.status))}</span><br />
        <small class="muted">${esc(c.reason || '')}</small></span>
      <span>
        <button type="button" class="btn btn-soft btn-sm" data-admin-complaint="${esc(c.id)}" data-approve="1">${icon('check', 13)}</button>
        <button type="button" class="btn btn-danger btn-sm" data-admin-complaint="${esc(c.id)}" data-approve="0">${icon('close', 13)}</button>
      </span>
    </div>`).join('');
  $$('[data-admin-complaint]', root).forEach(btn => btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await api(`/api/admin/complaints/${encodeURIComponent(btn.dataset.adminComplaint)}/decision`, {
        method: 'POST', body: JSON.stringify({ approve: btn.dataset.approve === '1' }),
      });
      toast(t('admin.complaintHandled'));
      loadAdminMarket();
    } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
  }));
}

async function loadAdminMarket() {
  const perms = managerPermissions();
  const full = isAdmin();
  // Cấu hình kinh tế/tỷ giá/migration chỉ dành cho admin thật.
  if (full) {
    loadAdminExchangeRate().catch(() => {});
    loadAdminEconomy().catch(() => {});
    loadAdminMigration().catch(() => {});
    loadAdminHanamiAccounts().catch(() => {});
  }
  const canSeller = full || perms.has('seller');
  const canAppeal = full || perms.has('appeal');
  const canTopup = full || perms.has('topup');
  toggleAdminCard('#admin-sellers', canSeller);
  toggleAdminCard('#admin-reviews', canAppeal);
  toggleAdminCard('#admin-complaints', canAppeal);
  toggleAdminCard('#admin-topup-orders', canTopup);

  if (canSeller) {
    const sellersRoot = $('#admin-sellers');
    sellersRoot.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
    try {
      const data = await api('/api/admin/sellers');
      const sellers = data.sellers || [];
      sellersRoot.innerHTML = sellers.length ? sellers.map(s => `
        <div class="mini-row">
          <span>${icon('seller', 14)} ${esc(s.display || s.username || s.userId || s.id)}${userBadgeHtml({ badge: s.badge })} <span class="pill">${esc(statusLabel(s.status))}</span></span>
          <span>
          ${s.status === 'pending' ? `<button class="btn btn-soft btn-sm" data-approve-seller="${esc(s.id || s.userId || s.discordId)}">${icon('check', 13)}<span>${esc(t('admin.approve'))}</span></button>` : ''}
          ${s.status === 'pending' ? `<button class="btn btn-danger btn-sm" data-reject-seller="${esc(s.id || s.userId || s.discordId)}">${icon('close', 13)}<span>${esc(t('admin.reject'))}</span></button>` : ''}
          </span>
        </div>`).join('') : `<div class="empty">${esc(t('admin.noPending'))}</div>`;
      $$('[data-approve-seller]', sellersRoot).forEach(btn => btn.addEventListener('click', async () => {
        try {
          await api(`/api/admin/sellers/${encodeURIComponent(btn.dataset.approveSeller)}/approve`, { method: 'POST' });
          toast(t('admin.approved'));
          loadAdminMarket();
        } catch (err) { toast(err.message, 'error'); }
      }));
      $$('[data-reject-seller]', sellersRoot).forEach(btn => btn.addEventListener('click', async () => {
        const reason = window.prompt(t('admin.sellerRejectReason'), '');
        if (reason === null) return;
        try {
          await api(`/api/admin/sellers/${encodeURIComponent(btn.dataset.rejectSeller)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
          toast(t('admin.sellerRejected'));
          loadAdminMarket();
        } catch (err) { toast(err.message, 'error'); }
      }));
      loadSellerSettings().catch(() => {});
    } catch (err) { sellersRoot.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
  }

  if (canAppeal) {
    const reviewsRoot = $('#admin-reviews');
    reviewsRoot.innerHTML = state.adminReviews.length ? state.adminReviews.map(r => `
      <div class="mini-row">
        <span>${icon('star', 13)} ${esc(r.buyer || r.content || r.id)}${r.buyerIsAdmin ? adminCrown() : ''}${userBadgeHtml({ badge: r.buyerBadge })}</span>
        <span><button class="btn btn-soft btn-sm" data-admin-review="${esc(r.id)}" data-approve="1">${icon('check', 13)}</button>
        <button class="btn btn-danger btn-sm" data-admin-review="${esc(r.id)}" data-approve="0">${icon('close', 13)}</button></span>
      </div>`).join('') : `<div class="empty">${esc(t('admin.noPending'))}</div>`;
    $$('[data-admin-review]', reviewsRoot).forEach(btn => btn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/reviews/${encodeURIComponent(btn.dataset.adminReview)}/decision`, {
          method: 'POST', body: JSON.stringify({ approve: btn.dataset.approve === '1' }),
        });
        state.adminReviews = state.adminReviews.filter(r => r.id !== btn.dataset.adminReview);
        toast(t('admin.approved'));
        loadAdminMarket();
      } catch (err) { toast(err.message, 'error'); }
    }));
    await loadAdminComplaints();
  }

  if (canTopup) loadAdminTopupOrders();
}

async function loadAdminBackground() {
  const data = await api('/api/admin/background');
  $('#admin-background-url').value = data.url || '';
  const preview = $('#admin-background-preview');
  preview.style.backgroundImage = data.url ? `url("${data.url.replace(/"/g, '%22')}")` : 'none';
  preview.title = data.url || '';
}

async function loadAdminSocial() {
  const data = await api('/api/admin/social-links');
  $('#admin-youtube-url').value = data.youtubeUrl === data.defaultYoutubeUrl ? '' : data.youtubeUrl;
  $('#admin-discord-url').value = data.discordUrl === data.defaultDiscordUrl ? '' : data.discordUrl;
  $('#admin-youtube-url').placeholder = data.defaultYoutubeUrl;
  $('#admin-discord-url').placeholder = data.defaultDiscordUrl;
}

function applySocialLinks(youtubeUrl, discordUrl) {
  if (!state.user) return;
  state.user.youtubeUrl = youtubeUrl;
  state.user.discordUrl = discordUrl;
  applyUser(state.user);
}

$('#admin-social-save-btn').addEventListener('click', async () => {
  const box = $('#admin-social-result');
  try {
    const youtubeUrl = $('#admin-youtube-url').value.trim();
    const discordUrl = $('#admin-discord-url').value.trim();
    const data = await api('/api/admin/social-links', { method: 'POST', body: JSON.stringify({ youtubeUrl, discordUrl }) });
    applySocialLinks(data.youtubeUrl, data.discordUrl);
    await loadAdminSocial();
    box.className = 'result-box';
    setText(box, t('admin.socialSaved'));
    box.classList.remove('hidden');
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
});

$('#admin-social-default-btn').addEventListener('click', async () => {
  try {
    const data = await api('/api/admin/social-links', { method: 'DELETE' });
    applySocialLinks(data.youtubeUrl, data.discordUrl);
    await loadAdminSocial();
    toast(t('admin.socialDefault'));
  } catch (err) { toast(err.message, 'error'); }
});

$('#admin-background-save-btn').addEventListener('click', async () => {
  const box = $('#admin-background-result');
  try {
    const url = $('#admin-background-url').value.trim();
    const data = await api('/api/admin/background', { method: 'POST', body: JSON.stringify({ url }) });
    applyBackground(data.url);
    await loadAdminBackground();
    box.className = 'result-box';
    setText(box, t('admin.backgroundSaved'));
    box.classList.remove('hidden');
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
});

$('#admin-background-default-btn').addEventListener('click', async () => {
  try {
    const data = await api('/api/admin/background', { method: 'DELETE' });
    applyBackground(data.url);
    await loadAdminBackground();
    toast(t('admin.backgroundDefault'));
  } catch (err) { toast(err.message, 'error'); }
});

async function loadMeowsCookie() {
  const data = await api('/api/admin/meows/cookie');
  $('#admin-meows-cookie').value = data.cookie || '';
  const status = $('#meows-status');
  setText(status, data.configured ? t('admin.savedCookie') : t('admin.noCookie'));
  status.title = data.updatedAt ? `${t('status.updated')} ${data.updatedAt}` : '';
  await loadStatusProxy();
}

async function loadHanamiWebCookie() {
  const data = await api('/api/admin/hanami-web/cookie');
  $('#admin-hanami-web-cookie').value = data.cookie || '';
  const status = $('#hanami-web-status');
  setText(status, data.configured ? t('admin.savedCookie') : t('admin.hanamiWebCookieMissing'));
  status.title = data.updatedAt ? `${t('status.updated')} ${data.updatedAt}` : '';
}

async function load2KKey() {
  const data = await api('/api/admin/2ktraffic/key');
  $('#admin-2k-key').value = data.key || '';
  const status = $('#twok-key-status');
  setText(status, !data.configured ? t('admin.twokKeyMissing')
    : data.source === 'env' ? t('admin.twokKeySourceEnv') : t('admin.twokKeySourceAdmin'));
  status.title = data.updatedAt ? `${t('status.updated')} ${data.updatedAt}` : '';
}

async function loadAdminPush() {
  const data = await api('/api/admin/push');
  const status = $('#admin-push-status');
  const configured = !!data.configured;
  setText(status, configured
    ? `${t('admin.pushStatusConfigured', { project: data.projectId || '', email: data.clientEmail || '' })} · ${t('admin.pushTokens', { count: num(data.totalTokens || 0) })}`
    : t('admin.pushStatusMissing'));
  status.className = 'result-box' + (configured ? '' : ' error');
}

async function loadCtvmKey() {
  const data = await api('/api/admin/ctvm/key');
  $('#admin-ctvm-key').value = data.key || '';
  const status = $('#ctvm-key-status');
  setText(status, !data.configured ? t('admin.ctvmKeyMissing')
    : data.source === 'env' ? t('admin.ctvmKeySourceEnv') : t('admin.ctvmKeySourceAdmin'));
  status.title = data.updatedAt ? `${t('status.updated')} ${data.updatedAt}` : '';
}

async function loadStatusProxy() {
  const data = await api('/api/admin/status-proxy');
  $('#admin-status-proxy').value = data.proxy || '';
  // Công tắc gọi API dev Hanami qua proxy.
  try {
    const hp = await api('/api/admin/hanami-proxy');
    const toggle = $('#admin-hanami-proxy-toggle');
    if (toggle) toggle.checked = !!hp.enabled;
  } catch (e) { /* bỏ qua: giữ trạng thái hiện tại */ }
  try {
    const tor = await api('/api/admin/meows-tor');
    const toggle = $('#admin-meows-tor-toggle');
    if (toggle) toggle.checked = !!tor.enabled;
  } catch (e) { /* bỏ qua: giữ trạng thái hiện tại */ }
  const pill = $('#status-proxy-source');
  const active = data.envProxy || data.proxy;
  setText(pill, active ? active : t('admin.noProxy'));
  const ip = data.publicIp || {};
  setText('#admin-host-ip', t('admin.hostPublicIp', {
    ip: ip.ip || '—',
    source: ip.source ? ` (${ip.source})` : '',
  }));
}

$('#admin-meows-save-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-meows-result');
  btn.disabled = true;
  try {
    await api('/api/admin/meows/cookie', { method: 'POST', body: JSON.stringify({ cookie: $('#admin-meows-cookie').value }) });
    box.className = 'result-box';
    setText(box, t('admin.cookieSaved'));
    box.classList.remove('hidden');
    await loadMeowsCookie();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});

$('#admin-meows-clear-btn').addEventListener('click', async e => {
  if (!window.confirm(t('admin.cookieConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try { await api('/api/admin/meows/cookie', { method: 'DELETE' }); toast(t('admin.cookieCleared')); await loadMeowsCookie(); }
  catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

$('#admin-hanami-web-save-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-hanami-web-result');
  btn.disabled = true;
  try {
    await api('/api/admin/hanami-web/cookie', {
      method: 'POST',
      body: JSON.stringify({ cookie: $('#admin-hanami-web-cookie').value }),
    });
    box.className = 'result-box';
    setText(box, t('admin.hanamiWebCookieSaved'));
    box.classList.remove('hidden');
    await loadHanamiWebCookie();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});

$('#admin-hanami-web-clear-btn').addEventListener('click', async e => {
  if (!window.confirm(t('admin.hanamiWebCookieConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api('/api/admin/hanami-web/cookie', { method: 'DELETE' });
    toast(t('admin.hanamiWebCookieCleared'));
    await loadHanamiWebCookie();
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

$('#admin-2k-save-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-2k-result');
  btn.disabled = true;
  try {
    await api('/api/admin/2ktraffic/key', { method: 'POST', body: JSON.stringify({ key: $('#admin-2k-key').value }) });
    box.className = 'result-box';
    setText(box, t('admin.twokKeySaved'));
    box.classList.remove('hidden');
    await load2KKey();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});

$('#admin-2k-clear-btn').addEventListener('click', async e => {
  if (!window.confirm(t('admin.twokKeyConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try { await api('/api/admin/2ktraffic/key', { method: 'DELETE' }); toast(t('admin.twokKeyCleared')); await load2KKey(); }
  catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

$('#admin-ctvm-save-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-ctvm-result');
  btn.disabled = true;
  try {
    await api('/api/admin/ctvm/key', { method: 'POST', body: JSON.stringify({ key: $('#admin-ctvm-key').value }) });
    box.className = 'result-box';
    setText(box, t('admin.ctvmKeySaved'));
    box.classList.remove('hidden');
    await loadCtvmKey();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});

$('#admin-ctvm-clear-btn').addEventListener('click', async e => {
  if (!window.confirm(t('admin.ctvmKeyConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try { await api('/api/admin/ctvm/key', { method: 'DELETE' }); toast(t('admin.ctvmKeyCleared')); await loadCtvmKey(); }
  catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

// ==================== ADMIN: UG KEY ====================
async function loadUgKey() {
  try {
    const status = $('#ug-key-status');
    const res = await api('/api/admin/ug/key');
    if (res.ok) {
      status.textContent = t('admin.ugKeyOk');
      status.className = 'pill success';
    } else {
      status.textContent = t('admin.ugKeyMissing');
      status.className = 'pill';
    }
  } catch (err) {
    console.error('Failed to load UG key:', err);
  }
}

$('#admin-ug-save-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-ug-result');
  btn.disabled = true;
  try {
    await api('/api/admin/ug/key', { method: 'POST', body: JSON.stringify({ key: $('#admin-ug-key').value }) });
    box.className = 'result-box';
    setText(box, t('admin.ugKeySaved'));
    box.classList.remove('hidden');
    await loadUgKey();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});

$('#admin-ug-clear-btn').addEventListener('click', async e => {
  if (!window.confirm(t('admin.ugKeyConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try { await api('/api/admin/ug/key', { method: 'DELETE' }); toast(t('admin.ugKeyCleared')); await loadUgKey(); }
  catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

// ==================== ADMIN: TERMINAL ====================
async function runAdminTerminal() {
  const input = $('#admin-terminal-cmd');
  const out = $('#admin-terminal-output');
  const command = input.value.trim();
  if (!command) return;
  const btn = $('#admin-terminal-run');
  btn.disabled = true;
  out.textContent += `\n$ ${command}\n`;
  out.scrollTop = out.scrollHeight;
  try {
    const data = await api('/api/admin/terminal', { method: 'POST', body: JSON.stringify({ command }) });
    out.textContent += `${data.output || '(không có output)'}\n`;
  } catch (err) {
    out.textContent += `[loi] ${err.message}\n`;
  } finally {
    btn.disabled = false;
    out.scrollTop = out.scrollHeight;
  }
}

// ==================== ADMIN TERMINAL: GỢI Ý USER ====================
// Chỉ thay token cuối (vd "op " + chọn = "op 123..."), không thay cả dòng lệnh.
const terminalSuggest = { items: [], active: -1, open: false, timer: null, seq: 0, dropdown: null };

function terminalSuggestClose() {
  terminalSuggest.open = false;
  terminalSuggest.items = [];
  terminalSuggest.active = -1;
  if (terminalSuggest.dropdown) {
    terminalSuggest.dropdown.classList.add('hidden');
    terminalSuggest.dropdown.innerHTML = '';
  }
}

function terminalSuggestRender() {
  const box = terminalSuggest.dropdown;
  if (!box) return;
  if (!terminalSuggest.items.length) {
    box.innerHTML = `<div class="user-picker-empty">${esc(t('admin.noPending'))}</div>`;
  } else {
    box.innerHTML = terminalSuggest.items.map((item, i) => `
      <div class="user-picker-item${i === terminalSuggest.active ? ' active' : ''}" data-index="${i}">
        <span class="user-picker-avatar">${identiconHtml(item.id || item.label, 28)}</span>
        <span class="user-picker-text"><b>${esc(item.label || '')}</b><small>${esc(item.sub || '')}</small></span>
        <span class="user-picker-meta"><code>${esc(item.id)}</code></span>
      </div>`).join('');
    $$('.user-picker-item', box).forEach(el => el.addEventListener('mousedown', e => {
      e.preventDefault();
      const item = terminalSuggest.items[Number(el.dataset.index)];
      if (item) terminalSuggestApply(item.id);
    }));
  }
  box.classList.remove('hidden');
  const activeEl = box.querySelector('.user-picker-item.active');
  if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
}

function terminalSuggestApply(id) {
  const input = $('#admin-terminal-cmd');
  if (!input || !window.ASYNCTAS_TERMINAL_TOKEN) return;
  input.value = window.ASYNCTAS_TERMINAL_TOKEN.applyTerminalTarget(input.value, id);
  terminalSuggestClose();
  input.focus();
}

async function terminalSuggestSearch() {
  const input = $('#admin-terminal-cmd');
  if (!input || !terminalSuggest.dropdown || !window.ASYNCTAS_TERMINAL_TOKEN) return;
  const parsed = window.ASYNCTAS_TERMINAL_TOKEN.parseTerminalTarget(input.value);
  if (!parsed) { terminalSuggestClose(); return; }
  const seq = ++terminalSuggest.seq;
  try {
    // Không strip ký tự đặc biệt: encode nguyên token gửi API.
    const data = await api(`/api/admin/user-search?q=${encodeURIComponent(parsed.token)}`);
    if (seq !== terminalSuggest.seq) return; // bỏ kết quả của lần gõ trước
    terminalSuggest.items = (data.results || []).slice(0, 10);
    terminalSuggest.active = terminalSuggest.items.length ? 0 : -1;
    terminalSuggest.open = true;
    terminalSuggestRender();
  } catch (e) {
    if (seq === terminalSuggest.seq) terminalSuggestClose();
  }
}

/** Xử lý phím khi dropdown mở; true = đã xử lý (không chạy lệnh). */
function terminalSuggestKey(e) {
  if (!terminalSuggest.open) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!terminalSuggest.items.length) return true;
    terminalSuggest.active = (terminalSuggest.active + (e.key === 'ArrowDown' ? 1 : -1) + terminalSuggest.items.length) % terminalSuggest.items.length;
    terminalSuggestRender();
    return true;
  }
  if (e.key === 'Enter') {
    const item = terminalSuggest.items[terminalSuggest.active];
    if (item) {
      e.preventDefault();
      terminalSuggestApply(item.id);
      return true;
    }
    terminalSuggestClose();
    return false; // không có gợi ý: Enter chạy lệnh như cũ
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    terminalSuggestClose();
    return true;
  }
  return false;
}

(function bindTerminalSuggest() {
  const input = $('#admin-terminal-cmd');
  if (!input || !input.parentElement) return;
  const dropdown = document.createElement('div');
  dropdown.className = 'user-picker-dropdown hidden';
  input.parentElement.classList.add('user-picker-host');
  input.parentElement.appendChild(dropdown);
  terminalSuggest.dropdown = dropdown;
  input.addEventListener('input', () => {
    clearTimeout(terminalSuggest.timer);
    terminalSuggest.timer = setTimeout(terminalSuggestSearch, 250);
  });
  input.addEventListener('blur', () => setTimeout(() => { if (terminalSuggest.open) terminalSuggestClose(); }, 150));
})();

$('#admin-terminal-run').addEventListener('click', runAdminTerminal);
$('#admin-terminal-cmd').addEventListener('keydown', e => {
  // Dropdown đang mở thì ưu tiên chọn gợi ý; đóng rồi Enter mới chạy lệnh.
  if (terminalSuggestKey(e)) return;
  if (e.key === 'Enter') { e.preventDefault(); runAdminTerminal(); }
});
$('#admin-terminal-clear').addEventListener('click', () => { $('#admin-terminal-output').textContent = ''; });

// ==================== ADMIN: DISCORD STATUS / RESTART ====================
function formatUptime(ms) {
  const total = Math.floor((Number(ms) || 0) / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days) return `${days}n ${hours}g ${minutes}p`;
  if (hours) return `${hours}g ${minutes}p`;
  if (minutes) return `${minutes}p ${seconds}s`;
  return `${seconds}s`;
}

async function loadDiscordStatus() {
  const info = $('#discord-status-info');
  const pill = $('#discord-status-pill');
  try {
    const data = await api('/api/admin/discord/status');
    pill.textContent = data.ready ? 'Online' : 'Offline';
    const rows = [
      ['Tài khoản', data.tag || '—'],
      ['WS status', data.wsStatus != null ? `${data.wsStatus}${data.wsDestroyed ? ' (destroyed)' : ''}` : '—'],
      ['Ping', data.ping != null ? `${data.ping} ms` : '—'],
      ['Uptime', data.uptimeMs ? formatUptime(data.uptimeMs) : '—'],
      ['Servers', data.guilds ?? '—'],
      ['Channels', data.channels ?? '—'],
      ['Slash commands', data.commands ?? '—'],
      ['Đang restart', data.restarting ? 'Có' : 'Không'],
      ['Ngắt kết nối', `${data.diag?.disconnects ?? 0} · relogin ${data.diag?.relogins ?? 0} · lỗi ${data.diag?.errors ?? 0}`],
      ['Lần ngắt cuối', data.diag?.lastDisconnectAt
        ? `${new Date(data.diag.lastDisconnectAt).toLocaleString('vi-VN')}${data.diag.lastDisconnectCode != null ? ` (code ${data.diag.lastDisconnectCode})` : ''}`
        : '—'],
      ['Lỗi cuối', data.diag?.lastError || '—'],
      ['Restart process', `${data.diag?.restarts ?? 0} lần${data.diag?.lastRestartAt ? ` · cuối ${new Date(data.diag.lastRestartAt).toLocaleTimeString('vi-VN')}` : ''}${data.supervised ? '' : ' · chưa có supervisor'}`],
    ];
    info.innerHTML = rows.map(([k, v]) => `<div class="mini-row"><span>${esc(k)}</span><b>${esc(String(v))}</b></div>`).join('');
  } catch (err) {
    pill.textContent = 'Lỗi';
    info.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

// ==================== ADMIN: GIFTCODE ====================
function giftKindFields() {
  // Event code chỉ admin thật được tạo; quản lý chỉ thấy giftcode thường.
  const admin = isAdmin();
  const eventOption = $('#gift-kind option[value="event"]');
  if (eventOption) eventOption.disabled = !admin;
  if (!admin && $('#gift-kind').value === 'event') $('#gift-kind').value = 'single';
  const event = $('#gift-kind').value === 'event';
  $('#gift-single-fields').classList.toggle('hidden', event);
  $('#gift-event-fields').classList.toggle('hidden', !event);
}

/** Hạn mức giftcode hôm nay (cap admin đặt, đã dùng, còn lại). */
async function loadGiftLimits() {
  const data = await api('/api/admin/giftcodes/limits');
  setText('#gift-cap-status', data.cap > 0 ? `${num(data.cap)} coin/ngày` : 'Không giới hạn');
  setText('#gift-cap-usage', data.cap > 0
    ? `Hôm nay (${data.date}): đã dùng ${num(data.used)} · còn ${num(data.remaining)}.`
    : `Hôm nay (${data.date}): đã dùng ${num(data.used)} · không giới hạn.`);
  const input = $('#gift-manager-cap');
  if (input && data.isAdmin) input.value = Number(data.cap || 0);
}

$('#gift-manager-cap-save')?.addEventListener('click', async () => {
  const box = $('#gift-manager-cap-result');
  try {
    await api('/api/admin/giftcodes/cap', { method: 'POST', body: JSON.stringify({ cap: Number($('#gift-manager-cap').value) || 0 }) });
    if (box) { box.className = 'result-box'; setText(box, 'Đã lưu cap giftcode quản lý.'); box.classList.remove('hidden'); }
    await loadGiftLimits();
  } catch (err) {
    if (box) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  }
});

async function loadGiftEvents() {
  const box = $('#gift-events');
  try {
    const data = await api('/api/admin/giftcodes/events');
    const events = data.events || [];
    box.innerHTML = events.length ? events.map(e => {
      const expiry = e.expiresAt ? new Date(e.expiresAt).toLocaleString('vi-VN') : 'vĩnh viễn';
      const state = e.active ? 'Đang hoạt động' : (e.expired ? 'Hết hạn' : 'Hết lượt');
      return `<div class="mini-row">
        <span><b>${esc(e.code)}</b> · ${esc(String(e.amount))} xu</span>
        <span class="pill">${esc(String(e.used))}/${esc(String(e.maxUses || '∞'))} user</span>
        <small class="muted">${esc(state)} · ${esc(expiry)}</small>
        <button class="btn btn-ghost btn-sm" type="button" data-gift-del="${esc(e.code)}"><span class="ico">${icon('trash', 14)}</span></button>
      </div>`;
    }).join('') : `<div class="empty">Chưa có event giftcode.</div>`;

    box.querySelectorAll('[data-gift-del]').forEach(btn => btn.addEventListener('click', async () => {
      if (!window.confirm(`Xoá event giftcode ${btn.dataset.giftDel}?`)) return;
      try {
        await api(`/api/admin/giftcodes/events/${encodeURIComponent(btn.dataset.giftDel)}`, { method: 'DELETE' });
        await loadGiftEvents();
      } catch (err) { toast(err.message, 'error'); }
    }));
  } catch (err) {
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$('#gift-kind').addEventListener('change', giftKindFields);
$('#gift-events-refresh').addEventListener('click', () => loadGiftEvents().catch(() => {}));
$('#gift-create-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#gift-result');
  btn.disabled = true;
  try {
    const kind = $('#gift-kind').value;
    const data = await api('/api/admin/giftcodes', {
      method: 'POST',
      body: JSON.stringify({
        kind,
        amount: Number($('#gift-amount').value),
        count: Number($('#gift-count').value),
        code: $('#gift-code').value.trim(),
        maxUses: Number($('#gift-max-uses').value),
        ttlMinutes: Number($('#gift-ttl').value),
      }),
    });
    box.className = 'result-box';
    if (data.kind === 'event') {
      box.innerHTML = `Đã tạo event <b>${esc(data.event.code)}</b> · ${esc(String(data.event.amount))} xu · tối đa ${esc(String(data.event.maxUses || '∞'))} user.`;
    } else {
      box.innerHTML = `Đã tạo ${data.codes.length} code (${esc(String(data.amount))} xu):<pre style="white-space:pre-wrap">${esc(data.codes.join('\n'))}</pre>`;
    }
    box.classList.remove('hidden');
    await loadGiftEvents();
  } catch (err) {
    box.className = 'result-box error';
    box.textContent = err.message;
    box.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// ==================== ADMIN: COOKIE STATUS ====================
async function loadCookieStatus() {
  const list = $('#cookie-status-list');
  const pill = $('#cookie-status-pill');
  const btn = $('#cookie-status-check');
  list.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  pill.textContent = '…';
  btn.disabled = true;
  try {
    const data = await api('/api/admin/cookies/status');
    const rows = [
      ['Cookie mua hàng', data.meows],
      ['Cookie Cloud Status', data.hanami],
      ['Khoá dịch vụ', data.ctvm],
    ];
    list.innerHTML = rows.map(([label, item]) => {
      const state = !item.configured ? 'Chưa có' : (item.ok ? 'OK' : 'Lỗi');
      const cls = !item.configured ? '' : (item.ok ? 'ok' : 'err');
      return `<div class="mini-row">
        <span>${esc(label)} <span class="pill ${cls}">${esc(state)}</span></span>
        <small class="muted">${esc(item.message || '')}</small>
      </div>`;
    }).join('');
    const bad = rows.filter(([, item]) => item.configured && !item.ok).length;
    pill.textContent = bad ? `${bad} lỗi` : 'OK';
  } catch (err) {
    pill.textContent = 'Lỗi';
    list.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

$('#cookie-status-check').addEventListener('click', () => loadCookieStatus().catch(() => {}));

async function loadServerLog() {
  const out = $('#admin-log-output');
  if (!out) return;
  try {
    const response = await fetch('/api/admin/logs?limit=400', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    out.textContent = (await response.text()) || '(chưa có log)';
    out.scrollTop = out.scrollHeight;
  } catch (err) {
    out.textContent = `Không tải được log: ${err.message}`;
  }
}

$('#admin-log-refresh').addEventListener('click', () => loadServerLog());
$('#admin-log-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#admin-log-output').textContent);
    toast('Đã copy raw log.', 'ok');
  } catch (err) {
    toast('Không copy được, chọn log và copy thủ công.', 'warn');
  }
});
$('#admin-log-clear').addEventListener('click', async () => {
  if (!window.confirm('Xoá log trong bộ nhớ?')) return;
  try {
    await api('/api/admin/logs', { method: 'DELETE' });
    $('#admin-log-output').textContent = '';
  } catch (err) { toast(err.message, 'error'); }
});

$('#discord-status-refresh').addEventListener('click', () => loadDiscordStatus().catch(() => {}));
$('#discord-restart-btn').addEventListener('click', async e => {
  if (!window.confirm('Khởi động lại bot Discord? Web vẫn chạy bình thường.')) return;
  const btn = e.currentTarget;
  const box = $('#discord-restart-result');
  btn.disabled = true;
  try {
    const data = await api('/api/admin/discord/restart', { method: 'POST' });
    box.className = 'result-box';
    box.textContent = data.message || 'Đã khởi động lại.';
    box.classList.remove('hidden');
    await loadDiscordStatus();
  } catch (err) {
    box.className = 'result-box error';
    box.textContent = err.message;
    box.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

$('#admin-status-proxy-save-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-status-proxy-result');
  btn.disabled = true;
  try {
    await api('/api/admin/status-proxy', { method: 'POST', body: JSON.stringify({ proxy: $('#admin-status-proxy').value }) });
    box.className = 'result-box';
    setText(box, t('admin.proxySaved'));
    box.classList.remove('hidden');
    await loadStatusProxy();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
  finally { btn.disabled = false; }
});

$('#admin-status-proxy-clear-btn').addEventListener('click', async e => {
  if (!window.confirm(t('admin.proxyConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try { await api('/api/admin/status-proxy', { method: 'DELETE' }); toast(t('admin.proxyCleared')); await loadStatusProxy(); }
  catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

$('#admin-hanami-proxy-toggle')?.addEventListener('change', async e => {
  const toggle = e.currentTarget;
  const wanted = !!toggle.checked;
  toggle.disabled = true;
  try {
    const data = await api('/api/admin/hanami-proxy', { method: 'POST', body: JSON.stringify({ enabled: wanted }) });
    toggle.checked = !!data.enabled;
    toast(t(data.enabled ? 'admin.hanamiProxyOn' : 'admin.hanamiProxyOff'));
  } catch (err) {
    toggle.checked = !wanted;
    toast(err.message, 'error');
  } finally { toggle.disabled = false; }
});

$('#admin-meows-tor-toggle')?.addEventListener('change', async e => {
  const toggle = e.currentTarget;
  const wanted = !!toggle.checked;
  toggle.disabled = true;
  try {
    const data = await api('/api/admin/meows-tor', { method: 'POST', body: JSON.stringify({ enabled: wanted }) });
    toggle.checked = !!data.enabled;
    toast(data.enabled ? 'Tor đã bật' : 'Tor đã tắt');
  } catch (err) {
    toggle.checked = !wanted;
    toast(err.message, 'error');
  } finally { toggle.disabled = false; }
});

async function loadAdminPlugins() {
  const data = await api('/api/admin/plugins');
  state.plugins = data.plugins;
  const root = $('#admin-plugins');
  root.innerHTML = data.plugins.length ? data.plugins.map(p => {
    const runtime = p.runtime || {};
    const routes = (runtime.routes || []).map(r => `${r.method} ${r.path}`).join(', ') || '—';
    const cmds = (runtime.commands || []).map(c => c.name).join(', ') || '—';
    return `
      <div class="admin-item plugin-row">
        <div class="info">
          <b>${esc(p.name)} ${p.enabled ? '' : `<small class="muted">(${esc(t('admin.pluginOffLabel'))})</small>`}</b>
          <div class="plugin-meta">
            ID: <code>${esc(p.id)}</code><br/>
            ${p.gistUrl ? `<a href="${esc(safeHttpUrl(p.gistUrl))}" target="_blank" rel="noopener">Gist</a> · ` : ''}${esc(t('admin.pluginUrl'))}: ${esc(p.sourceUrl || '—')}<br/>
            Routes: ${esc(routes)}<br/>
            Discord commands: ${esc(cmds)}<br/>
            ${esc(t('admin.pluginLastLoaded'))}: ${esc(p.lastLoadedAt || '—')}
          </div>
          ${p.error ? `<div class="plugin-error">${icon('warning', 13)} ${esc(p.error)}</div>` : ''}
        </div>
        <div class="actions">
          <button class="btn btn-soft btn-sm" data-plugin-reload="${esc(p.id)}">${icon('refresh', 13)}<span>${esc(t('admin.pluginReload'))}</span></button>
          <button class="btn btn-ghost btn-sm" data-plugin-source="${esc(p.id)}">${icon('link', 13)}<span>${esc(t('admin.pluginSource'))}</span></button>
          <button class="btn btn-ghost btn-sm" data-plugin-toggle="${esc(p.id)}">${esc(t(p.enabled ? 'admin.pluginOff' : 'admin.pluginOn'))}</button>
          <button class="btn btn-danger btn-sm" data-plugin-del="${esc(p.id)}">${icon('close', 13)}<span>${esc(t('admin.delete'))}</span></button>
        </div>
      </div>`;
  }).join('') : `<div class="empty">${esc(t('admin.pluginEmpty'))}</div>`;

  $$('[data-plugin-reload]', root).forEach(b => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await api(`/api/admin/plugins/${encodeURIComponent(b.dataset.pluginReload)}/reload`, { method: 'POST' });
      toast(t('admin.pluginReloaded', { routes: num((res.runtime.routes || []).length), commands: num((res.runtime.commands || []).length) }));
      loadAdminPlugins();
    } catch (err) { toast(err.message, 'error'); b.disabled = false; }
  }));

  $$('[data-plugin-source]', root).forEach(b => b.addEventListener('click', () => {
    const plugin = state.plugins.find(p => p.id === b.dataset.pluginSource);
    if (!plugin) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = `<label>${esc(t('admin.pluginUrl'))}<input id="plugin-source-url" value="${esc(plugin.sourceUrl)}" /></label>
      <p class="muted">${esc(t('admin.pluginSourceDesc'))}</p>`;
    openModal({
      title: t('admin.pluginSourceTitle', { name: plugin.name }),
      body: wrap,
      actions: [
        { label: t('auth.cancel'), onClick: closeModal },
        {
          label: t('admin.pluginSaveReload'), className: 'btn-primary', onClick: async btn => {
            btn.disabled = true;
            try {
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}/source`, {
                method: 'POST', body: JSON.stringify({ url: wrap.querySelector('#plugin-source-url').value.trim() }),
              });
              closeModal();
              toast(t('admin.pluginSourceSaved'));
              loadAdminPlugins();
            } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
          },
        },
      ],
    });
  }));

  $$('[data-plugin-toggle]', root).forEach(b => b.addEventListener('click', async () => {
    const plugin = state.plugins.find(p => p.id === b.dataset.pluginToggle);
    if (!plugin) return;
    b.disabled = true;
    try {
      await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !plugin.enabled }) });
      toast(t(plugin.enabled ? 'admin.pluginDisabled' : 'admin.pluginEnabled'));
      loadAdminPlugins();
    } catch (err) { toast(err.message, 'error'); b.disabled = false; }
  }));

  $$('[data-plugin-del]', root).forEach(b => b.addEventListener('click', () => {
    const plugin = state.plugins.find(p => p.id === b.dataset.pluginDel);
    if (!plugin) return;
    openModal({
      title: t('admin.pluginDelete', { name: plugin.name }),
      body: `<p class="muted">${esc(t('admin.pluginDeleteDesc'))}</p>`,
      actions: [
        { label: t('auth.cancel'), onClick: closeModal },
        {
          label: t('admin.delete'), className: 'btn-danger', onClick: async btn => {
            btn.disabled = true;
            try {
              await api(`/api/admin/plugins/${encodeURIComponent(plugin.id)}`, { method: 'DELETE' });
              closeModal(); toast(t('admin.deleted')); loadAdminPlugins();
            } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
          },
        },
      ],
    });
  }));
}

$('#admin-plugin-create-btn').addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-plugin-result');
  btn.disabled = true;
  try {
    const data = await api('/api/admin/plugins', {
      method: 'POST', body: JSON.stringify({ name: $('#admin-plugin-name').value.trim(), url: $('#admin-plugin-url').value.trim() }),
    });
    box.className = 'result-box';
    setText(box, t('admin.pluginInstalled', { name: data.plugin.name }));
    $('#admin-plugin-name').value = '';
    $('#admin-plugin-url').value = '';
    loadAdminPlugins();
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); }
  finally { box.classList.remove('hidden'); btn.disabled = false; }
});

$('#admin-plugin-refresh').addEventListener('click', () => loadAdminPlugins().catch(err => toast(err.message, 'error')));

$('#admin-create-btn').addEventListener('click', async e => {
  e.currentTarget.disabled = true;
  try {
    await api('/api/admin/items', {
      method: 'POST', body: JSON.stringify({
        name: $('#admin-item-name').value,
        priceText: $('#admin-item-price').value,
        logoUrl: $('#admin-item-logo').value,
        category: $('#admin-item-category').value,
        description: $('#admin-item-desc').value,
        accounts: $('#admin-item-accounts').value,
      }),
    });
    toast(t('admin.createUpload'));
    ['#admin-item-name', '#admin-item-logo', '#admin-item-desc', '#admin-item-accounts'].forEach(s => { $(s).value = ''; });
    loadAdmin();
  } catch (err) { toast(err.message, 'error'); }
  finally { e.currentTarget.disabled = false; }
});

$('#admin-refresh').addEventListener('click', loadAdminItems);
$('#admin-weekly-rewards-save-btn').addEventListener('click', async () => {
  const box = $('#admin-weekly-rewards-result');
  try {
    const data = await api('/api/admin/weekly-rewards', {
      method: 'POST', body: JSON.stringify({ rewards: $('#admin-weekly-rewards').value }),
    });
    await loadAdminWeeklyRewards();
    box.className = 'result-box';
    setText(box, `${t('admin.weeklyRewardsSaved')} ${(data.rewards || []).join(', ')}`);
    box.classList.remove('hidden');
    toast(t('admin.weeklyRewardsSaved'));
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
});

$('#admin-weekly-rewards-reset-btn').addEventListener('click', async () => {
  const box = $('#admin-weekly-rewards-result');
  try {
    await api('/api/admin/weekly-rewards', { method: 'DELETE' });
    await loadAdminWeeklyRewards();
    box.className = 'result-box';
    setText(box, t('admin.weeklyRewardsReset'));
    box.classList.remove('hidden');
    toast(t('admin.weeklyRewardsReset'));
  } catch (err) { box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden'); }
});

$('#admin-payout-btn').addEventListener('click', async e => {
  e.currentTarget.disabled = true;
  try {
    const data = await api('/api/admin/payout', { method: 'POST' });
    toast(t('admin.payoutDone', { count: num(data.result.details ? data.result.details.length : 0) }));
    loadAdmin();
  } catch (err) { toast(err.message, 'error'); }
  finally { e.currentTarget.disabled = false; }
});

function addStockModal(itemId, item) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="muted">${esc(t('admin.stockDesc', { name: item ? item.name : '' }))}</p>
    <textarea id="addstock-text" rows="6" placeholder="mail|pass"></textarea>`;
  openModal({
    title: t('admin.stockTitle'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('admin.add'), className: 'btn-primary', onClick: async btn => {
          btn.disabled = true;
          try {
            await api(`/api/admin/items/${itemId}/stock`, { method: 'POST', body: JSON.stringify({ accounts: wrap.querySelector('#addstock-text').value }) });
            closeModal(); toast(t('admin.stockAdded')); loadAdminItems();
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

function editItemModal(item) {
  if (!item) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <label>${esc(t('common.name'))}<input id="edit-name" value="${esc(item.name)}" /></label>
    <label>${esc(t('admin.priceCoin'))}<input id="edit-price" type="text" value="${item.currency === 'acoin' ? '$' : ''}${item.price}" /></label>
    <label>${esc(t('admin.logo'))}<input id="edit-logo" value="${esc(item.logoUrl)}" /></label>
    <label>${esc(t('admin.description'))}<input id="edit-desc" value="${esc(item.description)}" /></label>
    <label>${esc(t('admin.visible'))}<select id="edit-active"><option value="1" ${item.active ? 'selected' : ''}>${esc(t('admin.show'))}</option><option value="0" ${!item.active ? 'selected' : ''}>${esc(t('admin.hidden'))}</option></select></label>`;
  openModal({
    title: t('admin.editProduct'),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('admin.save'), className: 'btn-primary', onClick: async btn => {
          btn.disabled = true;
          try {
            await api(`/api/admin/items/${item.id}`, {
              method: 'PATCH', body: JSON.stringify({
                name: wrap.querySelector('#edit-name').value,
                priceText: wrap.querySelector('#edit-price').value,
                logoUrl: wrap.querySelector('#edit-logo').value,
                description: wrap.querySelector('#edit-desc').value,
                active: wrap.querySelector('#edit-active').value === '1',
              }),
            });
            closeModal(); toast(t('admin.saved')); loadAdminItems();
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

function deleteItem(id) {
  openModal({
    title: t('admin.deleteProduct'),
    body: `<p class="muted">${esc(t('admin.deleteProductDesc'))}</p>`,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('admin.delete'), className: 'btn-danger', onClick: async btn => {
          btn.disabled = true;
          try { await api(`/api/admin/items/${id}`, { method: 'DELETE' }); closeModal(); toast(t('admin.deleted')); loadAdminItems(); }
          catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
}

function coinsModal(target, initialCurrency = 'coin') {
  const currency = initialCurrency === 'acoin' ? 'acoin' : 'coin';
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <label>${esc(t('admin.currency'))}<select id="coins-currency">
      <option value="coin"${currency === 'coin' ? ' selected' : ''}>${esc(t('admin.currencyCoin'))}</option>
      <option value="acoin"${currency === 'acoin' ? ' selected' : ''}>${esc(t('admin.currencyAcoin'))}</option>
    </select></label>
    <label>${esc(t('admin.action'))}<select id="coins-action">
      <option value="cong">${esc(t('admin.coinAdd'))}</option>
      <option value="tru">${esc(t('admin.coinSub'))}</option>
      <option value="set">${esc(t('admin.coinSet'))}</option>
    </select></label>
    <label>${esc(t('transfer.amount'))}<input id="coins-amount" type="number" min="0" value="100" /></label>`;
  wrap.querySelector('#coins-currency').addEventListener('change', () => {
    wrap.querySelector('#coins-action').value = 'cong';
  });
  openModal({
    title: t('admin.adjustBalance', { target }),
    body: wrap,
    actions: [
      { label: t('auth.cancel'), onClick: closeModal },
      {
        label: t('admin.apply'), className: 'btn-primary', onClick: async btn => {
          btn.disabled = true;
          try {
            const selected = wrap.querySelector('#coins-currency').value;
            const data = await api('/api/admin/coins', {
              method: 'POST', body: JSON.stringify({
                target,
                currency: selected,
                action: wrap.querySelector('#coins-action').value,
                amount: parseInt(wrap.querySelector('#coins-amount').value, 10) || 0,
              }),
            });
            closeModal();
            toast(t('admin.balanceUpdated', {
              amount: num(data.newBalance),
              unit: selected === 'acoin' ? 'ACOIN' : t('topbar.coinShort'),
            }));
            loadAdmin();
          } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
        },
      },
    ],
  });
  // Ép sau khi đã đưa vào DOM: browser có thể khôi phục value cũ của control cùng id.
  const root = $('#modal-root');
  root.querySelector('#coins-currency').value = currency;
  root.querySelector('#coins-action').value = 'cong';
}

// ==================== CHAT ====================
$('#chat-toggle').addEventListener('click', e => { e.stopPropagation(); closeAvatarMenu(); closeWalletMenu(); closeNotificationMenu(); toggleChatPanel(); });
$('#chat-close').addEventListener('click', closeChatPanel);
$('#chat-back').addEventListener('click', () => {
  state.chat.with = null;
  clearPendingChatAttachment();
  applyChatBadge(null);
  $('#chat-conversation-view').classList.add('hidden');
  $('#chat-contacts-view').classList.remove('hidden');
  renderChatContacts();
});
// Tìm trong danh bạ + tìm user bất kỳ (kể cả không phải seller) để bắt đầu chat.
let chatSearchTimer = null;
let chatSearchResults = [];
$('#chat-contact-search').addEventListener('input', () => {
  const q = String($('#chat-contact-search').value || '').trim();
  clearTimeout(chatSearchTimer);
  if (q.length < 2) { chatSearchResults = []; renderChatContacts(); return; }
  renderChatContacts();
  chatSearchTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/messages/search?q=${encodeURIComponent(q)}`);
      chatSearchResults = data.users || [];
    } catch (e) { chatSearchResults = []; }
    renderChatContacts();
  }, 250);
});
$('#chat-form').addEventListener('submit', e => { e.preventDefault(); sendChatMessage(); });

function toggleChatPanel() { if (state.chat.open) closeChatPanel(); else openChatPanel(); }

function openChatPanel() {
  state.chat.open = true;
  $('#chat-panel').classList.remove('hidden');
  loadChatContacts();
  startChatPolling();
  setTimeout(() => $('#chat-input').focus(), 50);
  closeAvatarMenu();
  closeNotificationMenu();
  closeWalletMenu();
}

function closeChatPanel() {
  state.chat.open = false;
  $('#chat-panel').classList.add('hidden');
  stopChatPolling();
}

function startChatPolling() {
  if (state.chat.poll) return;
  state.chat.poll = setInterval(() => {
    if (!state.chat.open || !state.user) return;
    loadChatContacts(true);
    if (state.chat.with) loadChatMessages(true);
  }, 10000);
}

function stopChatPolling() {
  if (!state.chat.poll) return;
  clearInterval(state.chat.poll);
  state.chat.poll = null;
}

let lastChatUnread = 0;
let chatUnreadSeeded = false;

async function loadChatContacts(silent = false) {
  if (state.chat.contactsLoad) return state.chat.contactsLoad;
  const request = (async () => {
    try {
      const data = await api('/api/messages/contacts');
      state.chat.contacts = data.contacts || [];
      state.chat.contactsLoaded = true;
      const sum = state.chat.contacts.reduce((n, c) => n + Number(c.unread || 0), 0);
      const count = state.chat.contacts.length ? sum : (state.user && state.user.unreadMessages) || 0;
      if (chatUnreadSeeded && count > lastChatUnread) {
        playNotificationSound();
        if (!state.chat.open) toast(t('chat.newMessage'), 'notice');
      }
      chatUnreadSeeded = true;
      lastChatUnread = count;
      setUnreadCount(count);
      renderChatContacts();
      syncChatWith();
    } catch (err) { if (!silent) toast(err.message, 'error'); }
  })();
  state.chat.contactsLoad = request;
  try { return await request; }
  finally { if (state.chat.contactsLoad === request) state.chat.contactsLoad = null; }
}

function renderChatContacts() {
  const root = $('#chat-contacts');
  if (!root) return;
  const q = ($('#chat-contact-search').value || '').toLowerCase();
  const contacts = state.chat.contacts.filter(c => String(c.display || c.userId).toLowerCase().includes(q));
  // Kết quả tìm user chưa nằm trong danh bạ: hiện thêm để bắt đầu chat mới.
  const known = new Set(state.chat.contacts.map(c => String(c.userId)));
  const found = chatSearchResults
    .filter(u => !known.has(String(u.userId)))
    .map(u => ({ userId: String(u.userId), display: u.username || u.userId, lastMessage: t('chat.startNew'), unread: 0, badge: u.badge || null }));
  const list = [...contacts, ...found];
  if (!list.length) { root.innerHTML = `<div class="empty">${esc(t('chat.noContacts'))}</div>`; return; }
  root.innerHTML = list.map(c => `
    <button class="chat-contact${state.chat.with === c.userId ? ' active' : ''}" data-chat-user="${esc(c.userId)}" type="button">
      <span class="chat-avatar">${identiconHtml(c.userId || c.display, 38)}</span>
      <span class="chat-contact-info">
        <b>${esc(c.display || c.userId)}${c.isAdmin ? adminCrown() : ''}${userBadgeHtml(c)}</b>
        <small>${esc(c.lastMessage || '')}</small>
      </span>
      ${Number(c.unread) > 0 ? `<span class="contact-unread">${num(c.unread)}</span>` : ''}
    </button>`).join('');
  $$('[data-chat-user]', root).forEach(btn => btn.addEventListener('click', () => {
    const c = list.find(x => x.userId === btn.dataset.chatUser);
    openChatWith(c.userId, c.display || c.userId, c.badge);
  }));
}

/** Nền + hiệu ứng khung chat theo badge của người đang chat (CSS class, tôn trọng reduced-motion). */
function applyChatBadge(badge) {
  const utils = window.BadgeUtils;
  const classes = utils ? utils.chatClasses(badge) : [];
  const color = (utils && utils.safeColor(badge && badge.color)) || '';
  const targets = [$('#chat-conversation-view'), $('#chat-messages')].filter(Boolean);
  for (const el of targets) {
    for (const cls of [...el.classList]) {
      if (cls.startsWith('chat-bg-') || cls.startsWith('chat-tier-')) el.classList.remove(cls);
    }
    el.style.removeProperty('--chat-badge-color');
    for (const cls of classes) el.classList.add(cls);
    if (color) el.style.setProperty('--chat-badge-color', color);
  }
}

function updateChatWithLabel() {
  const label = $('#chat-with-label');
  if (!label) return;
  label.innerHTML = `${esc(state.chat.display)}${state.chat.withAdmin ? adminCrown() : ''}${userBadgeHtml({ badge: state.chat.withBadge })}`;
}

/**
 * Đồng bộ badge của người đang chat từ danh bạ/kết quả tìm mới nhất.
 * Trả về true khi badge đổi (đã cập nhật nhãn + nền chat).
 */
function syncChatWith(rerender = true) {
  if (!state.chat.with) return false;
  const src = state.chat.contacts.find(c => String(c.userId) === String(state.chat.with))
    || chatSearchResults.find(u => String(u.userId) === String(state.chat.with));
  if (!src) return false;
  const next = src.badge || null;
  const changed = JSON.stringify(next) !== JSON.stringify(state.chat.withBadge || null)
    || !!src.isAdmin !== !!state.chat.withAdmin;
  state.chat.withBadge = next;
  state.chat.withAdmin = !!src.isAdmin;
  if (!changed) return false;
  updateChatWithLabel();
  applyChatBadge(next);
  if (rerender && state.chat.messages.length) renderChatMessages();
  return true;
}

async function openChatWith(userId, display, badge = null) {
  if (!userId) { toast(t('chat.noContacts'), 'error'); return; }
  clearPendingChatAttachment?.();
  state.chat.with = userId;
  state.chat.display = display || userId;
  // Mở từ đơn hàng/shop ngay sau khi vào trang: danh bạ có thể chưa tải xong.
  // Chờ 1 lần (dùng chung promise) để không mất huy hiệu; caller đã có badge
  // thì vẫn ưu tiên badge đó vì danh bạ chỉ chứa người đã từng chat.
  if (!state.chat.contactsLoaded) {
    if (!state.chat.contactsLoad) {
      state.chat.contactsLoad = loadChatContacts(true).finally(() => { state.chat.contactsLoad = null; });
    }
    await state.chat.contactsLoad;
  }
  const contact = state.chat.contacts.find(c => String(c.userId) === String(userId));
  state.chat.withAdmin = !!(contact && contact.isAdmin);
  state.chat.withBadge = badge
    || (contact && contact.badge)
    || ((chatSearchResults.find(u => String(u.userId) === String(userId)) || {}).badge)
    || null;
  updateChatWithLabel();
  applyChatBadge(state.chat.withBadge);
  $('#chat-contacts-view').classList.add('hidden');
  $('#chat-conversation-view').classList.remove('hidden');
  openChatPanel();
  loadChatMessages();
}

const CHAT_CLIENT_MAX_AGE_MS = 30 * 86400000;
const CHAT_CACHE_PREFIX = 'asynctas_chat_v1:';

function chatCacheKey(me, partner) {
  return CHAT_CACHE_PREFIX + String(me || '') + ':' + String(partner || '');
}

function pruneChatClientMessages(messages) {
  const cutoff = Date.now() - CHAT_CLIENT_MAX_AGE_MS;
  return (Array.isArray(messages) ? messages : []).filter((m) => {
    const t = Date.parse(m && m.createdAt);
    return !t || t >= cutoff;
  });
}

function readChatCache(me, partner) {
  try {
    const raw = localStorage.getItem(chatCacheKey(me, partner));
    if (!raw) return [];
    return pruneChatClientMessages(JSON.parse(raw));
  } catch (e) { return []; }
}

function writeChatCache(me, partner, messages) {
  try {
    const rows = pruneChatClientMessages(messages).slice(-500);
    localStorage.setItem(chatCacheKey(me, partner), JSON.stringify(rows));
  } catch (e) { /* quota/private mode: bỏ qua */ }
}

function mergeChatMessages(serverMessages, cachedMessages) {
  const map = new Map();
  for (const m of pruneChatClientMessages(cachedMessages)) {
    if (m && m.id) map.set(String(m.id), m);
  }
  for (const m of pruneChatClientMessages(serverMessages)) {
    if (m && m.id) map.set(String(m.id), { ...(map.get(String(m.id)) || {}), ...m });
  }
  return [...map.values()].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

function mergeCurrentChat(serverMessages) {
  const me = state.user && (state.user.id || state.user.userId);
  const partner = state.chat.with;
  const cached = (me && partner) ? readChatCache(me, partner) : [];
  const merged = mergeChatMessages(serverMessages, cached);
  if (me && partner) writeChatCache(me, partner, merged);
  return merged;
}

async function loadChatMessages(silent = false) {
  if (!state.chat.with) return;
  const root = $('#chat-messages');
  const me = state.user && (state.user.id || state.user.userId);
  // Hiện cache local ngay để không mất tin cũ đã bị cloud xoá (>30 ngày).
  if (!silent || !state.chat.messages.length) {
    const cached = (me && state.chat.with) ? readChatCache(me, state.chat.with) : [];
    if (cached.length) { state.chat.messages = cached; renderChatMessages(); }
    else root.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  }
  try {
    const data = await api(`/api/messages?with=${encodeURIComponent(state.chat.with)}`);
    const serverMessages = data.messages || [];
    const incoming = serverMessages.filter(m =>
      !isOwnMessage(m) && !state.chat.messages.some(old => String(old.id) === String(m.id)));
    if (silent && incoming.length) playNotificationSound();
    state.chat.messages = mergeCurrentChat(serverMessages);
    // Đã hiển thị tin nhắn = đã đọc: server vừa đánh dấu read, đồng bộ lại chấm đỏ.
    const contact = state.chat.contacts.find(c => String(c.userId) === String(state.chat.with));
    const cleared = Number(contact?.unread || 0);
    if (contact) contact.unread = 0;
    if (cleared) setUnreadCount(Math.max(0, state.chat.unread - cleared));
    renderChatContacts();
    // Cập nhật badge mới nhất trước khi vẽ lại bubble (không tự render lần 2).
    syncChatWith(false);
    renderChatMessages();
    root.scrollTop = root.scrollHeight;
  } catch (err) {
    // Mất mạng: giữ tin đã cache.
    if (!state.chat.messages.length && !silent) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; toast(err.message, 'error'); }
  }
}

function isOwnMessage(msg) {
  const me = state.user || {};
  return [me.id, me.userId, me.username, me.discordId].some(v => v != null && String(v) === String(msg.from));
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function chatAttachmentHtml(att) {
  if (!att || !att.data || !att.mime) return '';
  const mime = String(att.mime).toLowerCase();
  const name = String(att.name || 'file');
  const src = safeDataUri(mime, att.data);
  if (!src) return '';
  if (mime.startsWith('image/')) {
    return `<div class="chat-attachment"><a href="${src}" download="${esc(name)}" target="_blank" rel="noopener"><img src="${src}" alt="${esc(name)}" loading="lazy" /></a></div>`;
  }
  if (mime.startsWith('audio/')) {
    return `<div class="chat-attachment"><audio controls preload="none" src="${src}"></audio><div class="muted" style="font-size:11px;margin-top:4px">${esc(name)}</div></div>`;
  }
  if (mime.startsWith('video/')) {
    return `<div class="chat-attachment"><video controls preload="metadata" src="${src}" style="max-width:100%;max-height:220px;border-radius:10px;display:block"></video></div>`;
  }
  const size = att.size ? ` (${formatBytes(Number(att.size) || 0)})` : '';
  return `<div class="chat-attachment"><a class="chat-file-card" href="${src}" download="${esc(name)}"><span class="ico" data-icon="file"></span><span>${esc(name)}${esc(size)}</span></a></div>`;
}

function renderChatMessages() {
  const root = $('#chat-messages');
  if (!root) return;
  if (!state.chat.messages.length) { root.innerHTML = `<div class="empty">${esc(t('chat.empty'))}</div>`; return; }
  root.innerHTML = state.chat.messages.map(m => {
    const own = isOwnMessage(m);
    const name = m.fromName || (own ? (state.user && state.user.username) || t('chat.you') : state.chat.display || t('chat.unknown'));
    const time = m.createdAt ? new Date(m.createdAt).toLocaleTimeString(getLanguage() === 'en' ? 'en-US' : 'vi-VN', { hour: '2-digit', minute: '2-digit' }) : '';
    // Nền/hiệu ứng theo badge của CHÍNH người gửi bubble, không chỉ khung chat.
    const badge = own ? (state.user && state.user.badge) : (m.fromBadge || state.chat.withBadge);
    const utils = window.BadgeUtils;
    const badgeClasses = utils ? utils.chatClasses(badge) : [];
    const badgeColor = (utils && utils.safeColor(badge && badge.color)) || '';
    const bubbleClass = ['chat-bubble', own ? 'own' : '', ...badgeClasses].filter(Boolean).join(' ');
    const content = m.content ? `<div>${esc(m.content)}</div>` : '';
    return `
    <div class="${bubbleClass}"${badgeColor ? ` style="--chat-badge-color:${esc(badgeColor)}"` : ''}>
      <div class="chat-sender"><span class="chat-sender-avatar">${identiconHtml(m.from || name, 18)}</span>${esc(name)}${userBadgeHtml({ badge: own ? (state.user && state.user.badge) : (m.fromBadge || state.chat.withBadge) })}</div>
      ${content}
      ${chatAttachmentHtml(m.attachment)}
      <small>${time}</small>
    </div>`;
  }).join('');
  renderIcons(root);
  root.scrollTop = root.scrollHeight;
}

let pendingChatAttachment = null;
let chatRecorder = null;
let chatRecordChunks = [];

function clearPendingChatAttachment() {
  pendingChatAttachment = null;
  const box = $('#chat-attach-preview');
  const file = $('#chat-file');
  if (file) file.value = '';
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}

function showPendingChatAttachment(att) {
  pendingChatAttachment = att;
  const box = $('#chat-attach-preview');
  if (!box) return;
  const isImage = att && String(att.mime || '').startsWith('image/');
  const safeUri = isImage ? safeDataUri(att.mime, att.data) : null;
  const thumb = safeUri ? `<img src="${safeUri}" alt="preview" />` : `<span class="ico" data-icon="file"></span>`;
  box.innerHTML = `${thumb}<span class="chat-attach-name">${esc(att.name || 'file')} (${esc(formatBytes(att.size || 0))})</span><button type="button" class="icon-btn" id="chat-attach-clear" title="Bỏ file"><span class="ico" data-icon="close"></span></button>`;
  box.classList.remove('hidden');
  renderIcons(box);
  $('#chat-attach-clear')?.addEventListener('click', clearPendingChatAttachment);
}

function readFileAsAttachment(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('Không có file.'));
    const max = 5 * 1024 * 1024;
    if (file.size > max) return reject(new Error('File tối đa 5MB.'));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Không đọc được file.'));
    reader.onload = () => {
      const result = String(reader.result || '');
      // MIME có thể chứa tham số ;codecs=... (audio webm) nên bắt buộc tách theo dấu phẩy đầu tiên.
      const comma = result.indexOf(',');
      if (comma < 0) return reject(new Error('File không hợp lệ.'));
      const meta = result.slice(0, comma); // data:<mime>;base64
      const data = result.slice(comma + 1);
      const mimeMatch = /^data:([^;]+)/.exec(meta);
      if (!mimeMatch || !meta.includes(';base64') || !data) return reject(new Error('File không hợp lệ.'));
      resolve({ name: String(file.name || 'file').slice(0, 120), mime: mimeMatch[1].toLowerCase(), size: file.size, data });
    };
    reader.readAsDataURL(file);
  });
}

async function pickChatFile(file) {
  try {
    const att = await readFileAsAttachment(file);
    showPendingChatAttachment(att);
  } catch (err) { toast(err.message || 'File không hợp lệ.', 'error'); clearPendingChatAttachment(); }
}

function stopChatRecording(stream) {
  try { (stream?.getTracks?.() || []).forEach(t => t.stop()); } catch (e) { /* ignore */ }
}

async function toggleChatRecording() {
  const btn = $('#chat-record-btn');
  if (chatRecorder && chatRecorder.state === 'recording') {
    chatRecorder.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('Trình duyệt không hỗ trợ ghi âm.', 'error');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    chatRecordChunks = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
      : (MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '');
    chatRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    chatRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chatRecordChunks.push(e.data); };
    chatRecorder.onstop = async () => {
      btn?.classList.remove('recording');
      stopChatRecording(stream);
      const blob = new Blob(chatRecordChunks, { type: chatRecorder?.mimeType || 'audio/webm' });
      chatRecordChunks = [];
      if (!blob.size) return;
      if (blob.size > 1024 * 1024) { toast('Ghi âm tối đa 1MB (hãy ghi ngắn hơn).', 'error'); return; }
      const ext = (blob.type.includes('ogg') ? 'ogg' : 'webm');
      const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: (blob.type || 'audio/webm').split(';')[0] });
      await pickChatFile(file);
    };
    chatRecorder.start();
    btn?.classList.add('recording');
    toast('Đang ghi âm... bấm lại để dừng.', 'notice');
  } catch (err) {
    toast('Không mở được micro: ' + (err.message || 'bị từ chối'), 'error');
  }
}

$('#chat-attach-btn')?.addEventListener('click', () => $('#chat-file')?.click());
$('#chat-file')?.addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (file) pickChatFile(file);
});
$('#chat-record-btn')?.addEventListener('click', toggleChatRecording);

async function sendChatMessage() {
  const input = $('#chat-input');
  const content = input.value.trim();
  const attachment = pendingChatAttachment;
  if ((!content && !attachment) || !state.chat.with) { toast(t('chat.emptyMessage'), 'error'); return; }
  const btn = $('#chat-send');
  btn.disabled = true;
  try {
    const payload = { to: state.chat.with, content };
    if (attachment) payload.attachment = { name: attachment.name, mime: attachment.mime, data: attachment.data };
    const data = await api('/api/messages', { method: 'POST', body: JSON.stringify(payload) });
    // Badge chỉ giảm khi thực sự gửi tin nhắn, không giảm khi chỉ mở xem.
    const contact = state.chat.contacts.find(c => c.userId === state.chat.with);
    const cleared = Number(contact?.unread || 0);
    if (contact) {
      contact.unread = 0;
      contact.lastMessage = content || (attachment ? `[${attachment.name}]` : '');
      contact.updatedAt = new Date().toISOString();
    }
    setUnreadCount(Math.max(0, state.chat.unread - cleared));
    input.value = '';
    const me = state.user && (state.user.id || state.user.userId);
    const msg = data.message || { id: `local-${Date.now()}`, from: me, to: state.chat.with, content, attachment, createdAt: new Date().toISOString() };
    if (!msg.attachment && attachment) msg.attachment = attachment;
    state.chat.messages.push(msg);
    if (me && state.chat.with) writeChatCache(me, state.chat.with, mergeChatMessages(state.chat.messages, readChatCache(me, state.chat.with)));
    clearPendingChatAttachment();
    renderChatMessages();
    renderChatContacts();
  } catch (err) { toast(err.message || t('chat.sendFailed'), 'error'); }
  finally { btn.disabled = false; input.focus(); }
}

// ==================== SERVER NOTIFICATION (ADMIN -> TOÀN SERVER) ====================
const NOTIFICATION_SEEN_KEY = 'asynctas_notification_seen';
const NOTICE_SEEN_KEY = 'asynctas_notice_seen';
let notificationSyncing = false;
let currentNotices = [];

function getSeenNotificationId() {
  try { return localStorage.getItem(NOTIFICATION_SEEN_KEY) || ''; } catch (e) { return ''; }
}

function markNotificationSeen(id) {
  if (!id) return;
  try { localStorage.setItem(NOTIFICATION_SEEN_KEY, String(id)); } catch (e) { /* ignore */ }
}

function getSeenNoticeIds() {
  try {
    const list = JSON.parse(localStorage.getItem(NOTICE_SEEN_KEY) || '[]');
    return new Set(Array.isArray(list) ? list.map(String) : []);
  } catch (e) { return new Set(); }
}

function markNoticesSeen(ids) {
  if (!ids || !ids.length) return;
  const seen = getSeenNoticeIds();
  ids.forEach(id => seen.add(String(id)));
  try { localStorage.setItem(NOTICE_SEEN_KEY, JSON.stringify([...seen].slice(-300))); } catch (e) { /* ignore */ }
}

/** Admin bấm nút chuông: soạn nội dung rồi gửi cả web + Discord. */
function openAdminNotificationModal() {
  const body = document.createElement('div');
  const label = document.createElement('label');
  label.className = 'field-label';
  setText(label, t('admin.notifyLabel'));
  const input = document.createElement('textarea');
  input.setAttribute('data-notify-message', '');
  input.rows = 5;
  input.maxLength = 500;
  input.placeholder = t('admin.notifyPlaceholder');
  input.style.cssText = 'width:100%;min-height:110px;resize:vertical;';
  label.appendChild(input);
  body.appendChild(label);
  // Ô lỗi inline để modal giữ nguyên khi gửi thất bại.
  const errorBox = document.createElement('div');
  errorBox.className = 'result-box error hidden';
  errorBox.setAttribute('data-notify-error', '');
  body.appendChild(errorBox);
  openModal({
    title: t('admin.notifyTitle'),
    body,
    actions: [
      { label: t('admin.notifyCancel'), className: 'btn-ghost', onClick: closeModal },
      {
        label: t('admin.notifySend'),
        className: 'btn-primary',
        onClick: async btn => {
          const message = String(input.value || '').trim();
          const errorBox = body.querySelector('[data-notify-error]');
          if (errorBox) errorBox.classList.add('hidden');
          if (!message) {
            if (errorBox) { setText(errorBox, t('admin.notifyEmpty')); errorBox.classList.remove('hidden'); }
            else toast(t('admin.notifyEmpty'), 'error');
            return;
          }
          btn.disabled = true;
          try {
            const data = await api('/api/admin/notification', {
              method: 'POST',
              body: JSON.stringify({ message }),
            });
            // Đóng + reset ngay sau khi server nhận; toast lỗi phía sau không được giữ modal.
            input.value = '';
            closeModal();
            const discord = data && data.discord;
            if (discord && discord.ok) toast(t('admin.notifySent', { sent: num(discord.sent || 0) }), 'notice');
            else toast(t('admin.notifySentNoDiscord', { error: (discord && discord.error) || t('common.error') }), 'error');
          } catch (err) {
            // Lỗi: giữ modal, hiện lỗi trong modal để sửa và gửi lại.
            if (errorBox) { setText(errorBox, err.message); errorBox.classList.remove('hidden'); }
            else toast(err.message, 'error');
          } finally {
            btn.disabled = false;
          }
        },
      },
    ],
  });
  input.focus();
}

/** Nút chuông trên topbar: mở menu thông báo, có chấm đỏ khi có thông báo chưa đọc. */
let currentNotification = null;

function renderNotificationMenu() {
  const list = $('#notification-list');
  if (!list) return;
  const items = [];
  if (currentNotification && currentNotification.message) {
    items.push({ id: currentNotification.id, message: currentNotification.message, createdAt: currentNotification.createdAt });
  }
  for (const notice of currentNotices) {
    if (notice && notice.message) items.push({ id: notice.id, message: notice.message, createdAt: notice.createdAt });
  }
  if (!items.length) { list.innerHTML = `<div class="empty">${esc(t('notification.empty'))}</div>`; return; }
  const formatWhen = (value) => value
    ? new Date(value).toLocaleString(getLanguage() === 'en' ? 'en-US' : 'vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })
    : '';
  list.innerHTML = items.map(item => {
    const when = formatWhen(item.createdAt);
    return `<div class="notification-item">${esc(item.message)}${when ? `<small>${esc(when)}</small>` : ''}</div>`;
  }).join('');
}

/** Mở menu = đã xem: lưu đã đọc (localStorage) rồi tắt chấm đỏ, giống chat. */
function markVisibleNotificationsSeen() {
  if (currentNotification && currentNotification.id) markNotificationSeen(currentNotification.id);
  markNoticesSeen(currentNotices.map(item => item && item.id).filter(Boolean));
  const dot = $('#notification-dot');
  if (dot) dot.classList.add('hidden');
}

function toggleNotificationMenu() {
  const menu = $('#notification-menu');
  if (!menu) return;
  const hidden = menu.classList.toggle('hidden');
  $('#notification-toggle').setAttribute('aria-expanded', String(!hidden));
  if (!hidden) {
    closeAvatarMenu();
    closeWalletMenu();
    closeChatPanel();
    renderNotificationMenu();
    markVisibleNotificationsSeen();
  }
}

function closeNotificationMenu() {
  const menu = $('#notification-menu');
  if (!menu) return;
  menu.classList.add('hidden');
  $('#notification-toggle').setAttribute('aria-expanded', 'false');
}

$('#notification-toggle')?.addEventListener('click', e => { e.stopPropagation(); toggleNotificationMenu(); });
$('#notification-close')?.addEventListener('click', closeNotificationMenu);
$('#notification-compose')?.addEventListener('click', () => { closeNotificationMenu(); openAdminNotificationModal(); });
document.addEventListener('click', e => { if (!e.target.closest('.notification-wrap')) closeNotificationMenu(); });

// Menu ví: mở/đóng danh sách ACOIN / Vcoin / Coin.
function toggleWalletMenu() {
  const menu = $('#wallet-dropdown');
  if (!menu) return;
  const hidden = menu.classList.toggle('hidden');
  $('#wallet-menu-btn')?.setAttribute('aria-expanded', String(!hidden));
  if (!hidden) {
    closeAvatarMenu();
    closeNotificationMenu();
    closeChatPanel();
  }
}

function closeWalletMenu() {
  const menu = $('#wallet-dropdown');
  if (!menu) return;
  menu.classList.add('hidden');
  $('#wallet-menu-btn')?.setAttribute('aria-expanded', 'false');
}

// Dùng uỷ quyền click để nút ví luôn chạy kể cả khi topbar được render lại.
document.addEventListener('click', e => {
  const btn = e.target.closest && e.target.closest('#wallet-menu-btn');
  if (btn) {
    e.stopPropagation();
    toggleWalletMenu();
    return;
  }
  if (!e.target.closest || !e.target.closest('.wallet-menu-wrap')) closeWalletMenu();
});

// Chỉ toast 1 lần mỗi thông báo trong phiên; chấm đỏ vẫn giữ tới khi user mở menu xem.
const toastedNotificationIds = new Set();

/** User polling mỗi 5s: thông báo mới -> menu + toast + tiếng báo, chỉ 1 lần trên mỗi thiết bị. */
async function checkServerNotification() {
  if (!state.user || notificationSyncing || document.hidden) return;
  notificationSyncing = true;
  try {
    const data = await api('/api/notification');
    const notice = data && data.notification;
    const valid = notice && notice.id && notice.message &&
      !(notice.expiresAt && Date.parse(notice.expiresAt) <= Date.now()) ? notice : null;
    currentNotification = valid;
    currentNotices = Array.isArray(data && data.notices) ? data.notices : [];
    renderNotificationMenu();

    const seen = getSeenNoticeIds();
    const unseenNotices = currentNotices.filter(item => item && item.id && !seen.has(String(item.id)));
    const unseenBroadcast = !!(valid && getSeenNotificationId() !== String(valid.id));
    const dot = $('#notification-dot');
    if (dot) dot.classList.toggle('hidden', !unseenBroadcast && !unseenNotices.length);
    if (!unseenBroadcast && !unseenNotices.length) return;

    let toasted = false;
    if (unseenBroadcast && !toastedNotificationIds.has(String(valid.id))) {
      toastedNotificationIds.add(String(valid.id));
      toast(valid.message, 'notice');
      toasted = true;
    }
    for (const item of unseenNotices.slice(0, 3)) {
      if (toastedNotificationIds.has(String(item.id))) continue;
      toastedNotificationIds.add(String(item.id));
      toast(item.message, 'notice');
      toasted = true;
    }
    if (toasted) playNotificationSound();
  } catch (e) { /* âm thầm, không làm phiền user */ }
  finally { notificationSyncing = false; }
}

$('#admin-notify-btn')?.addEventListener('click', openAdminNotificationModal);

// ==================== VERSION TAG (SYNC COIN KHÔNG RELOAD) ====================
let appVersionTag = null;
let versionSyncing = false;

/** Hiệu ứng ngắn để user thấy số dư vừa đổi mà không cần reload trang. */
function pulseBalance() {
  const nodes = [$('#top-balance'), $('#hero-balance'), $('#profile-balance')].filter(Boolean);
  nodes.forEach(el => { el.classList.remove('coin-updated'); void el.offsetWidth; el.classList.add('coin-updated'); });
  setTimeout(() => nodes.forEach(el => el.classList.remove('coin-updated')), 900);
}

/** Kéo user mới nhất vào state + DOM; đang ở dashboard thì làm mới luôn số liệu trang chủ. */
async function syncBalanceFromServer() {
  if (state.view === 'dashboard') await refreshDashboard();
  else await refreshUser();
  pulseBalance();
}

/** Web gửi nhãn âm thầm lên server; khác nhãn thì cập nhật số dư tại chỗ. */
async function checkAppVersion() {
  if (!state.user || versionSyncing) return;
  try {
    const data = await api('/api/version');
    const version = String((data && data.version) || '0');
    const tag = $('#app-version');
    if (tag) tag.dataset.version = version;
    if (appVersionTag === null) appVersionTag = version;
    else if (version !== appVersionTag) {
      versionSyncing = true;
      try {
        await syncBalanceFromServer();
        appVersionTag = version;
      } finally { versionSyncing = false; }
    }
  } catch (e) { /* âm thầm, không làm phiền user */ }
}

// Poll nền chậm hơn, dừng khi tab ẩn; Lite mode giãn thêm để giảm CPU/network.
let routineTimers = [];
function restartRoutinePolling() {
  routineTimers.forEach(timer => clearInterval(timer));
  routineTimers = [];
  const low = lowPerformanceEnabled();
  const schedule = (fn, delay) => routineTimers.push(setInterval(() => {
    if (!document.hidden && state.user) fn();
  }, delay));
  schedule(() => checkServerNotification().catch(() => {}), low ? 15000 : 5000);
  schedule(() => {
    if (!state.chat.open) loadChatContacts(true).catch(() => {});
  }, low ? 60000 : 20000);
  schedule(() => checkAppVersion().catch(() => {}), low ? 30000 : 12000);
  schedule(() => {
    if (state.user && state.user.twofaEnabled && state.view === 'profile') refreshTwofaCode().catch(() => {});
  }, low ? 5000 : 2000);
}
restartRoutinePolling();
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  checkServerNotification().catch(() => {});
  checkAppVersion().catch(() => {});
  if (state.view === 'cloudstatus' || state.view === 'buydevice') loadCloudStatus().catch(() => {});
});
// Trở về tab hoặc Internet hồi tiếp: kiểm tra thông báo ngay (không chờ lượt poll).
window.addEventListener('focus', () => checkServerNotification().catch(() => {}));
window.addEventListener('online', () => checkServerNotification().catch(() => {}));

// ==================== KHOÁ TÀI KHOẢN ====================
let accountLockTimer = null;

function formatLockRemaining(ms) {
  if (ms === Infinity) return 'vĩnh viễn';
  const total = Math.max(0, Number(ms) || 0);
  const days = Math.floor(total / 86400000);
  const hours = Math.floor((total % 86400000) / 3600000);
  const minutes = Math.floor((total % 3600000) / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  return [days && `${days} ngày`, hours && `${hours} giờ`, minutes && `${minutes} phút`, seconds && `${seconds} giây`]
    .filter(Boolean).join(' ') || 'vài giây';
}

/** Overlay khoá: không có nút tắt; tự ẩn khi hết hạn. */
function showAccountLock(info) {
  const overlay = $('#account-lock-overlay');
  if (!overlay) return;
  if (!info || !info.locked) {
    overlay.classList.add('hidden');
    if (accountLockTimer) { clearInterval(accountLockTimer); accountLockTimer = null; }
    return;
  }
  setText('#account-lock-reason', info.reason ? `Lý do: ${info.reason}` : 'Không có lý do.');
  overlay.classList.remove('hidden');
  const until = Number(info.until) || 0;
  const render = () => {
    const remaining = until ? Math.max(0, until - Date.now()) : Infinity;
    setText('#account-lock-remaining', remaining === Infinity ? 'Thời gian khoá: vĩnh viễn' : `Còn lại: ${formatLockRemaining(remaining)}`);
    if (until && remaining <= 0) showAccountLock({ locked: false });
  };
  render();
  if (accountLockTimer) clearInterval(accountLockTimer);
  if (until) accountLockTimer = setInterval(render, 1000);
}

async function checkAccountLock() {
  try {
    const res = await fetch('/api/account/lock', { credentials: 'same-origin' });
    if (!res.ok) return;
    showAccountLock(await res.json());
  } catch (e) { /* lỗi mạng: giữ trạng thái hiện tại */ }
}
$('#account-lock-recheck')?.addEventListener('click', checkAccountLock);

checkAccountLock();

// Khôi phục phiên khi tải trang: OAuth redirect, F5, mở link trực tiếp.
// Trước đây thiếu block này nên sau khi Discord phê duyệt xong vẫn đứng ở màn hình login.
// Timeout bắt buộc: tránh treo vĩnh viễn ở màn hình khôi phục nếu /api/me chậm hoặc mạng kẹt.
const SESSION_BOOT_TIMEOUT_MS = 8000;
let sessionBootSettled = false;
function settleSessionBoot() {
  if (sessionBootSettled) return;
  sessionBootSettled = true;
}
(async function bootSession() {
  // Hiện khung khôi phục phiên ngay lập tức tránh flash login/throbber trống.
  showSessionRestore('Đang khôi phục phiên...', 'Đang kiểm tra đăng nhập, vui lòng chờ một chút.');
  // Fallback: nếu vì bất kỳ lý do gì quá 8s chưa xong, đưa về form đăng nhập thay vì treo.
  const bootTimer = setTimeout(() => {
    if (!sessionBootSettled) {
      showAuth();
    }
  }, SESSION_BOOT_TIMEOUT_MS);
  // Deep link từ notification (#messages?peer=<id>): mở đúng đoạn chat sau khi vào app.
  const rawHash = location.hash.replace(/^#/, '');
  const [initialViewRaw, queryPart] = rawHash.split('?');
  const initialView = initialViewRaw || '';
  const deepLinkPeer = new URLSearchParams(queryPart || '').get('peer');
  if (deepLinkPeer) {
    try {
      history.replaceState(null, '', '#' + (initialView || 'messages'));
    } catch (e) { /* bỏ qua */ }
  }
  try {
    let timer = null;
    // api() không có timeout riêng: ép timeout bằng Promise.race để không treo UI.
    const data = await Promise.race([
      api('/api/me'),
      new Promise((resolve) => { timer = setTimeout(resolve, SESSION_BOOT_TIMEOUT_MS, null); }),
    ]);
    if (timer) clearTimeout(timer);
    const user = data && (data.user || data);
    // Nếu có user -> vào ứng dụng (hiện tự động ẩn session-restore qua enterApp).
    if (user && user.id) {
      settleSessionBoot();
      clearTimeout(bootTimer);
      try {
        await enterApp(user);
      } catch (enterErr) {
        // enterApp lỗi giữa chừng: ẩn overlay, giữ app nếu đã hiện, không treo phiên.
        console.error('[bootSession] enterApp lỗi:', enterErr);
      }
      if (initialView && initialView !== 'dashboard' && VIEW_TITLE_KEYS[initialView]) switchView(initialView);
      // Deep link từ notification: mở panel chat với đúng người.
      if (deepLinkPeer) {
        await openChatWith(deepLinkPeer, null).catch(e => console.error('[push-deeplink] mở chat lỗi:', e));
        // Dọn hash khỏi URL sau khi mở.
        try { history.replaceState(null, '', '#' + (state.view || 'dashboard')); } catch (e) { /* bỏ qua */ }
      }
    } else {
      // Không có session hợp lệ (kể cả timeout) -> quay về form đăng nhập.
      settleSessionBoot();
      clearTimeout(bootTimer);
      showAuth();
    }
  } catch (e) {
    // Mạng lỗi hoặc API lỗi -> quay về form đăng nhập.
    settleSessionBoot();
    clearTimeout(bootTimer);
    showAuth();
  }
})();

// ==============// ==================== BÁO LỖI (diễn đàn) ====================
function bugStatusLabel(status) {
  const s = String(status || 'open');
  if (s === 'processing') return t('bug.statusProcessing');
  if (s === 'closed') return t('bug.statusClosed');
  return t('bug.statusOpen');
}

function bugStatusClass(status) {
  const s = String(status || 'open');
  if (s === 'processing') return 'pill pill-warn';
  if (s === 'closed') return 'pill pill-ok';
  return 'pill';
}

function bugTimeLabel(iso) {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleString('vi-VN'); } catch (e) { return '—'; }
}

function bugReportsHtml(reports) {
  if (!reports.length) return `<div class="empty">${esc(t('bug.empty'))}</div>`;
  return reports.map(r => `
    <button class="bug-item" type="button" data-bug-id="${esc(r.id)}">
      <span class="bug-item-top"><b>${esc(r.title)}</b><span class="${bugStatusClass(r.status)}">${esc(bugStatusLabel(r.status))}</span></span>
      <span class="bug-item-meta">${esc(r.authorName || '—')} · ${esc(bugTimeLabel(r.createdAt))} · ${esc(t('bug.commentCount', { count: r.commentCount || 0 }))}${(r.images && r.images.length) ? ` · ${esc(t('bug.imageCount', { count: r.images.length }))}` : ''}</span>
    </button>`).join('');
}

async function loadBugReports() {
  const list = $('#bug-list');
  if (!list) return;
  list.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/bug-reports');
    state.bug.reports = data.reports || [];
    list.innerHTML = bugReportsHtml(state.bug.reports);
    $$('[data-bug-id]', list).forEach(btn => btn.addEventListener('click', () => openBugDetail(btn.dataset.bugId)));
  } catch (err) {
    list.innerHTML = `<div class="empty">${esc(err.message || t('bug.empty'))}</div>`;
  }
}

function renderBugImagePreview() {
  const box = $('#bug-image-preview');
  if (!box) return;
  if (!state.bug.images.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = state.bug.images.map((url, i) => `
    <span class="bug-image-thumb"><img src="${esc(url)}" alt="" /><button type="button" class="bug-image-remove" data-bug-img-i="${i}" aria-label="remove">${icon('close', 12)}</button></span>`).join('');
  $$('[data-bug-img-i]', box).forEach(btn => btn.addEventListener('click', () => {
    state.bug.images.splice(Number(btn.dataset.bugImgI), 1);
    renderBugImagePreview();
  }));
  renderIcons(box);
}

function readBugImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error(t('bug.notImage')));
    if (!/^image\/(jpeg|png|gif|webp)$/i.test(file.type || '')) return reject(new Error(t('bug.notImage')));
    if (file.size > 5 * 1024 * 1024) return reject(new Error(t('bug.imageTooLarge')));
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(t('bug.notImage')));
    reader.readAsDataURL(file);
  });
}

$('#bug-add-image')?.addEventListener('click', () => {
  if (state.bug.images.length >= 4) { toast(t('bug.tooManyImages'), 'error'); return; }
  $('#bug-image-input')?.click();
});

$('#bug-image-input')?.addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (state.bug.images.length >= 4) { toast(t('bug.tooManyImages'), 'error'); return; }
  const btn = $('#bug-add-image');
  const label = btn ? btn.querySelector('span:last-child') : null;
  const original = label ? label.textContent : '';
  try {
    if (btn) btn.disabled = true;
    if (label) label.textContent = t('bug.uploading');
    const dataUrl = await readBugImageFile(file);
    const data = await api('/api/upload/image', { method: 'POST', body: JSON.stringify({ image: dataUrl, kind: 'bugreport', filename: file.name }) });
    state.bug.images.push(data.url);
    renderBugImagePreview();
    toast('OK', 'ok');
  } catch (err) {
    toast(err.message || t('bug.notImage'), 'error');
  } finally {
    if (btn) btn.disabled = false;
    if (label) label.textContent = original;
  }
});

$('#bug-submit')?.addEventListener('click', async () => {
  const title = ($('#bug-title')?.value || '').trim();
  const body = ($('#bug-body')?.value || '').trim();
  const result = $('#bug-form-result');
  if (result) result.classList.add('hidden');
  const btn = $('#bug-submit');
  try {
    if (btn) btn.disabled = true;
    const original = btn ? btn.querySelector('span:last-child') : null;
    const label = original ? original.textContent : '';
    if (original) original.textContent = t('bug.submitting');
    const data = await api('/api/bug-reports', { method: 'POST', body: JSON.stringify({ title, body, images: state.bug.images }) });
    state.bug.images = [];
    $('#bug-title').value = '';
    $('#bug-body').value = '';
    renderBugImagePreview();
    if (result) { result.innerHTML = `<b>${esc(t('bug.created'))}</b>`; result.classList.remove('hidden'); }
    if (original) original.textContent = label;
    await loadBugReports();
    toast(t('bug.created'), 'ok');
  } catch (err) {
    if (result) { result.innerHTML = `<b class="danger">${esc(err.message || t('bug.notImage'))}</b>`; result.classList.remove('hidden'); }
    else toast(err.message || t('bug.notImage'), 'error');
    const original = btn ? btn.querySelector('span:last-child') : null;
    if (original) original.textContent = t('bug.submit');
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('#bug-list-refresh')?.addEventListener('click', () => loadBugReports());

async function openBugDetail(id) {
  try {
    const data = await api(`/api/bug-reports/${encodeURIComponent(id)}`);
    const r = data.report;
    if (!r) return;
    const imagesHtml = (r.images || []).map(u => `<a href="${esc(safeHttpUrl(u))}" target="_blank" rel="noopener"><img class="bug-detail-image" src="${esc(safeHttpUrl(u))}" alt="" loading="lazy" /></a>`).join('');
    const commentsHtml = (r.comments || []).map(c => `
      <div class="bug-comment${c.admin ? ' admin' : ''}">
        <div class="bug-comment-head"><b>${esc(c.authorName || '—')}</b>${c.admin ? '<span class="pill pill-ok">ADMIN</span>' : ''}<span class="muted">${esc(bugTimeLabel(c.createdAt))}</span></div>
        <div class="bug-comment-body">${esc(c.body)}</div>
      </div>`).join('');
    const isAdminUser = !!(state.user && state.user.isAdmin);
    const statusActions = isAdminUser ? [
      r.status !== 'processing' ? { label: t('bug.statusProcessing'), className: 'btn-soft', onClick: async (b) => { await setBugStatus(id, 'processing'); closeModal(); } } : null,
      r.status !== 'closed' ? { label: t('bug.statusClosed'), className: 'btn-soft', onClick: async () => { await setBugStatus(id, 'closed'); closeModal(); } } : null,
      { label: t('bug.deleteReport'), className: 'btn-danger', onClick: async () => { await deleteBugReport(id); closeModal(); } },
    ].filter(Boolean) : [];
    const body = document.createElement('div');
    body.innerHTML = `
      <div class="bug-detail-head"><span class="${bugStatusClass(r.status)}">${esc(bugStatusLabel(r.status))}</span><span class="muted">${esc(r.authorName || '—')} · ${esc(bugTimeLabel(r.createdAt))}</span></div>
      <h4 class="bug-detail-title">${esc(r.title)}</h4>
      <p class="bug-detail-body">${esc(r.body)}</p>
      ${imagesHtml ? `<div class="bug-detail-images">${imagesHtml}</div>` : ''}
      <div class="bug-comments">
        <div class="card-subhead"><b>${esc(t('bug.comment'))}</b></div>
        <div id="bug-detail-comments">${commentsHtml || `<div class="muted" style="padding:8px 0">—</div>`}</div>
        <form id="bug-comment-form" class="bug-comment-form">
          <input id="bug-comment-input" placeholder="${esc(t('bug.commentPlaceholder'))}" maxlength="1000" autocomplete="off" />
          <button type="submit" class="btn btn-primary btn-sm"><span class="ico" data-icon="send" data-size="14"></span>${esc(t('bug.sendComment'))}</button>
        </form>
      </div>`;
    openModal({
      title: t('bug.detailTitle'),
      body,
      className: 'bug-detail-modal',
      actions: [...statusActions, { label: t('shop.close'), className: 'btn-primary', onClick: () => closeModal() }],
    });
    const form = body.querySelector('#bug-comment-form');
    const input = body.querySelector('#bug-comment-input');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const value = (input.value || '').trim();
      if (!value) return;
      try {
        await api(`/api/bug-reports/${encodeURIComponent(id)}/comments`, { method: 'POST', body: JSON.stringify({ body: value }) });
        closeModal();
        openBugDetail(id);
        loadBugReports();
      } catch (err) {
        toast(err.message || t('bug.notImage'), 'error');
      }
    });
  } catch (err) {
    toast(err.message || t('bug.empty'), 'error');
  }
}

async function setBugStatus(id, status) {
  try {
    await api(`/api/bug-reports/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    loadBugReports();
    toast('OK', 'ok');
  } catch (err) {
    toast(err.message || t('bug.notImage'), 'error');
  }
}

async function deleteBugReport(id) {
  try {
    await api(`/api/bug-reports/${encodeURIComponent(id)}`, { method: 'DELETE' });
    loadBugReports();
    toast('OK', 'ok');
  } catch (err) {
    toast(err.message || t('bug.notImage'), 'error');
  }
}
// ==================== UPLOAD ẢNH (postimage, 5 xu/ảnh — báo lỗi miễn phí) ====================
// Tự gắn nút "Tải ảnh" cạnh mọi ô nhập logo/ảnh (kể cả form sinh động trong modal).
const IMAGE_INPUT_IDS = new Set(['seller-shop-logo', 'admin-item-logo', 'edit-product-logo', 'cp-shop-logo', 'cp-shop-bg', 'cp-product-logo', 'edit-logo']);

async function pickAndUploadImage(input) {
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/jpeg,image/png,image/gif,image/webp';
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      const dataUrl = await readBugImageFile(file);
      input.disabled = true;
      const data = await api('/api/upload/image', { method: 'POST', body: JSON.stringify({ image: dataUrl, kind: 'seller', filename: file.name }) });
      input.value = data.url;
      toast('OK', 'ok');
    } catch (err) {
      toast(err.message || t('bug.notImage'), 'error');
    } finally {
      input.disabled = false;
    }
  });
  fileInput.click();
}

function enhanceImageInput(input) {
  if (!input || input.dataset.imageEnhanced === '1') return;
  if (!input.parentNode) return;
  input.dataset.imageEnhanced = '1';
  const row = document.createElement('div');
  row.className = 'image-input-row';
  input.parentNode.insertBefore(row, input);
  row.appendChild(input);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-ghost btn-sm image-upload-btn';
  btn.innerHTML = `${icon('image', 14)}<span>${esc(t('imageUpload.label'))}</span>`;
  btn.addEventListener('click', () => pickAndUploadImage(input));
  row.appendChild(btn);
}

function scanImageInputs(root) {
  if (!root || !root.querySelectorAll) return;
  if (root.matches && IMAGE_INPUT_IDS.has(root.id)) enhanceImageInput(root);
  root.querySelectorAll('input').forEach(el => { if (IMAGE_INPUT_IDS.has(el.id)) enhanceImageInput(el); });
}

const imageInputObserver = new MutationObserver(mutations => {
  for (const m of mutations) {
    for (const node of m.addedNodes) {
      if (node instanceof HTMLElement) scanImageInputs(node);
    }
  }
});
imageInputObserver.observe(document.body, { childList: true, subtree: true });
scanImageInputs(document.body);
// ==================== NOTEPAD ====================
// Miễn phí: tạo note + link ngẫu nhiên. Endpoint tuỳ chỉnh tốn 50 xu.
const NOTEPAD_MAX_BYTES = 1024 * 1024;

function notepadByteSize(text) {
  try { return new TextEncoder().encode(String(text || '')).length; } catch (e) { return String(text || '').length; }
}

function notepadFormatSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(2)} MB`;
}

function updateNotepadCounter() {
  const el = $('#notepad-byte-counter');
  const content = $('#notepad-content')?.value || '';
  if (el) el.textContent = `${notepadFormatSize(notepadByteSize(content))}`;
}

function notepadLinkFor(slug) {
  return `${location.origin}/notepad/${encodeURIComponent(slug)}`;
}

function notepadRawLinkFor(slug) {
  return `${notepadLinkFor(slug)}/raw`;
}

function resetNotepadForm() {
  state.notepad.editingId = null;
  const setText = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  setText('#notepad-form-title', t('notepad.createTitle'));
  setText('#notepad-save-label', t('notepad.save'));
  $('#notepad-cancel-edit')?.classList.add('hidden');
  $('#notepad-custom-wrap')?.classList.remove('hidden');
  $('#notepad-save-result')?.classList.add('hidden');
  const t0 = $('#notepad-title'); if (t0) t0.value = '';
  const c0 = $('#notepad-content'); if (c0) c0.value = '';
  const s0 = $('#notepad-custom-slug'); if (s0) s0.value = '';
  updateNotepadCounter();
}

async function loadNotepad() {
  const list = $('#notepad-list');
  if (!list) return;
  list.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/notepad');
    state.notepad.items = data.notes || [];
    renderNotepadList();
  } catch (err) {
    list.innerHTML = `<div class="empty">${esc(err.message || t('notepad.empty'))}</div>`;
  }
}

function renderNotepadList() {
  const list = $('#notepad-list');
  if (!list) return;
  if (!state.notepad.items.length) {
    list.innerHTML = `<div class="empty">${esc(t('notepad.empty'))}</div>`;
    return;
  }
  list.innerHTML = state.notepad.items.map(n => `
    <div class="notepad-item">
      <div class="notepad-item-main">
        <b>${esc(n.title)}</b>
        <span class="muted">/notepad/${esc(n.slug)} · ${esc(notepadFormatSize(n.size || 0))} · ${esc(new Date(n.updatedAt || n.createdAt).toLocaleString('vi-VN'))}</span>
      </div>
      <div class="notepad-item-actions">
        <button class="btn btn-ghost btn-sm" type="button" data-notepad-copy="${esc(n.slug)}" title="${esc(t('notepad.copyLink'))}">${icon('copy', 14)}</button>
        <button class="btn btn-ghost btn-sm" type="button" data-notepad-raw="${esc(n.slug)}" title="${esc(t('notepad.rawLink'))}">${icon('eye', 14)}<span>Raw</span></button>
        <button class="btn btn-ghost btn-sm" type="button" data-notepad-edit="${esc(n.slug)}" title="${esc(t('notepad.edit'))}">${icon('settings', 14)}<span>${esc(t('notepad.edit'))}</span></button>
        <button class="btn btn-ghost btn-sm" type="button" data-notepad-delete="${esc(n.slug)}" title="${esc(t('notepad.delete'))}">${icon('trash', 14)}</button>
      </div>
    </div>`).join('');
  $$('[data-notepad-copy]', list).forEach(btn => btn.addEventListener('click', () => copyText(notepadLinkFor(btn.dataset.notepadCopy), btn)));
  $$('[data-notepad-raw]', list).forEach(btn => btn.addEventListener('click', () => copyText(notepadRawLinkFor(btn.dataset.notepadRaw), btn)));
  $$('[data-notepad-edit]', list).forEach(btn => btn.addEventListener('click', () => editNotepad(btn.dataset.notepadEdit)));
  $$('[data-notepad-delete]', list).forEach(btn => btn.addEventListener('click', () => deleteNotepad(btn.dataset.notepadDelete)));
  renderIcons(list);
}

async function editNotepad(slug) {
  try {
    const data = await api(`/api/notepad/${encodeURIComponent(slug)}`);
    const note = data.note;
    state.notepad.editingId = slug;
    const setText = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    setText('#notepad-form-title', t('notepad.editTitle'));
    setText('#notepad-save-label', t('notepad.saveEdit'));
    $('#notepad-cancel-edit')?.classList.remove('hidden');
    $('#notepad-custom-wrap')?.classList.add('hidden');
    $('#notepad-save-result')?.classList.add('hidden');
    const tEl = $('#notepad-title'); if (tEl) tEl.value = note.title || '';
    const cEl = $('#notepad-content'); if (cEl) cEl.value = note.content || '';
    updateNotepadCounter();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    toast(err.message || t('notepad.empty'), 'error');
  }
}

function deleteNotepad(slug) {
  openModal({
    title: t('notepad.delete'),
    body: `<p>${esc(t('notepad.confirmDelete'))}</p>`,
    actions: [
      { label: t('notepad.delete'), className: 'btn-danger', onClick: async () => {
          try {
            await api(`/api/notepad/${encodeURIComponent(slug)}`, { method: 'DELETE' });
            toast(t('notepad.deleted'), 'ok');
            if (state.notepad.editingId === slug) resetNotepadForm();
            loadNotepad();
          } catch (err) {
            toast(err.message || t('notepad.empty'), 'error');
          }
          closeModal();
        } },
      { label: t('shop.close'), className: 'btn-primary', onClick: () => closeModal() },
    ],
  });
}

$('#notepad-content')?.addEventListener('input', updateNotepadCounter);
$('#notepad-cancel-edit')?.addEventListener('click', resetNotepadForm);
$('#notepad-refresh')?.addEventListener('click', () => loadNotepad());

$('#notepad-save-btn')?.addEventListener('click', async () => {
  const btn = $('#notepad-save-btn');
  const result = $('#notepad-save-result');
  const showResult = (html) => { if (result) { result.innerHTML = html; result.classList.remove('hidden'); } };
  const title = ($('#notepad-title')?.value || '').trim();
  const content = $('#notepad-content')?.value || '';
  const customSlug = ($('#notepad-custom-slug')?.value || '').trim().toLowerCase();
  const editing = state.notepad.editingId;
  try {
    if (btn) btn.disabled = true;
    if (!title) { toast(t('notepad.titleRequired'), 'error'); return; }
    if (notepadByteSize(content) > NOTEPAD_MAX_BYTES) { toast(t('notepad.tooLarge'), 'error'); return; }
    let data;
    if (editing) {
      data = await api(`/api/notepad/${encodeURIComponent(editing)}`, { method: 'PATCH', body: JSON.stringify({ title, content }) });
    } else {
      data = await api('/api/notepad', { method: 'POST', body: JSON.stringify({ title, content, customSlug }) });
    }
    const note = data.note;
    const link = notepadLinkFor(note.slug);
    const raw = notepadRawLinkFor(note.slug);
    showResult(`<b>${esc(t('notepad.saved'))}</b>
      <p class="muted" style="margin:8px 0 4px">${esc(t('notepad.linkTitle'))}</p>
      <div class="link-box"><code style="word-break:break-all">${esc(link)}</code><button class="btn btn-soft" type="button" id="notepad-result-copy">${icon('copy', 14)}<span>${esc(t('notepad.copyLink'))}</span></button></div>
      <div class="link-box" style="margin-top:6px"><code style="word-break:break-all">${esc(raw)}</code><button class="btn btn-ghost btn-sm" type="button" id="notepad-result-raw">${icon('eye', 14)}<span>${esc(t('notepad.rawLink'))}</span></button></div>`);
    $('#notepad-result-copy')?.addEventListener('click', function () { copyText(link, this); });
    $('#notepad-result-raw')?.addEventListener('click', function () { copyText(raw, this); });
    renderIcons(result);
    if (!editing) {
      $('#notepad-title').value = '';
      $('#notepad-content').value = '';
      $('#notepad-custom-slug').value = '';
      updateNotepadCounter();
    }
    toast(t(editing ? 'notepad.updated' : 'notepad.saved'), 'ok');
    loadNotepad();
    refreshUser().catch(() => {});
  } catch (err) {
    showResult(`<b class="danger">${esc(err.message || t('notepad.empty'))}</b>`);
  } finally {
    if (btn) btn.disabled = false;
  }
});
// ==================== AI API ====================
// Gateway OpenAI-compatible: /v1/models, /v1/chat/completions (Bearer ask-...).
// Model ở client dạng "A/<model-id>". Giá mặc định 1000 xu / 2M token (admin chỉnh được theo provider/model).
state.ai = { overview: null, providers: [] };

function setAiTab(name) {
  const tabs = $$('#view-ai .ai-tab');
  const panels = $$('#view-ai .ai-tab-panel');
  let found = false;
  tabs.forEach(btn => {
    // Tab bị ẩn (vd Provider với non-admin) không tính là "có".
    const active = btn.dataset.aiTab === name && !btn.classList.contains('hidden');
    if (active) found = true;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  if (!found) name = 'keys'; // tab không tồn tại (vd: provider khi không phải admin) -> về API key
  panels.forEach(panel => {
    panel.classList.toggle('hidden', panel.dataset.aiPanel !== name);
  });
}

$$('#view-ai .ai-tab').forEach(btn => btn.addEventListener('click', () => setAiTab(btn.dataset.aiTab)));

$('#ai-models-refresh')?.addEventListener('click', () => loadAiView());

async function loadAiView() {
  const list = $('#ai-key-list');
  if (list) list.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
  try {
    const data = await api('/api/ai/overview');
    state.ai.overview = data;
    renderAiOverview(data);
  } catch (err) {
    if (isAuthError(err)) return showAuth();
    if (list) list.innerHTML = `<div class="empty">${esc(err.message || t('notepad.empty'))}</div>`;
    return;
  }
  if (isAdmin()) {
    try {
      const data = await api('/api/admin/ai/providers');
      state.ai.providers = data.providers || [];
      renderAiProviders();
    } catch (err) {
      const box = $('#ai-admin-providers');
      if (box) box.innerHTML = `<div class="empty">${esc(err.message || 'Lỗi tải providers.')}</div>`;
    }
  }
  try {
    const data = await api('/api/ai/models');
    const box = $('#ai-models-available');
    if (box) {
      const models = data.models || [];
      box.innerHTML = models.length
        ? models.map(m => `<span class="ai-model-chip">${esc(m.id)}${m.pricePer2M !== undefined ? `<span class="ai-model-price">${esc(String(m.pricePer2M))} xu/2M</span>` : ''}</span>`).join('')
        : `<span class="muted">${esc(t('ai.modelsEmpty'))}</span>`;
    }
  } catch (e) { /* danh sách model là phụ, bỏ qua lỗi */ }
}

function renderAiOverview(data) {
  const u = data.usage || { total: {}, today: {} };
  const total = u.total || {}, today = u.today || {};
  setText('#ai-base-url', data.baseUrl || `${location.origin}/v1`);
  setText('#ai-usage-requests', num(total.requests || 0));
  setText('#ai-usage-total', num(total.totalTokens || 0));
  setText('#ai-usage-today', num(today.totalTokens || 0));
  setText('#ai-usage-input', num(total.inputTokens || 0));
  setText('#ai-usage-input-today', num(today.inputTokens || 0));
  setText('#ai-usage-output', num(total.outputTokens || 0));
  setText('#ai-usage-output-today', num(today.outputTokens || 0));
  setText('#ai-usage-cache', num(total.cacheTokens || 0));
  setText('#ai-usage-cache-today', num(today.cacheTokens || 0));
  setText('#ai-usage-toolcalls', num(total.toolCalls || 0));
  setText('#ai-usage-toolcalls-today', num(today.toolCalls || 0));
  const note = $('.ai-pricing-note');
  if (note) note.textContent = t('ai.pricingNote', { max: data.maxKeys || 10 });
  renderAiKeys(data.keys || []);
}

function renderAiKeys(keys) {
  const list = $('#ai-key-list');
  if (!list) return;
  if (!keys.length) {
    list.innerHTML = `<div class="empty">${esc(t('ai.keysEmpty'))}</div>`;
    return;
  }
  list.innerHTML = keys.map(k => `
    <div class="ai-key-row">
      <div class="ai-key-info">
        <b>${esc(k.name)}</b>
        <span class="muted mono">ask-•••…${esc(k.last4)}</span>
        <span class="muted">${esc(new Date(k.createdAt).toLocaleString('vi-VN'))}</span>
      </div>
      <button class="btn btn-ghost btn-sm danger" type="button" data-ai-key-delete="${esc(k.id)}" title="${esc(t('ai.keyDelete'))}">${icon('trash', 14)}</button>
    </div>`).join('');
  $$('[data-ai-key-delete]', list).forEach(btn => btn.addEventListener('click', () => deleteAiKey(btn.dataset.aiKeyDelete)));
  renderIcons(list);
}

$('#ai-copy-base')?.addEventListener('click', function () {
  copyText($('#ai-base-url')?.textContent || '', this);
});

$('#ai-key-create')?.addEventListener('click', async () => {
  const input = $('#ai-key-name');
  const btn = $('#ai-key-create');
  const wrap = $('#ai-new-key-wrap');
  const name = (input?.value || '').trim();
  try {
    if (btn) btn.disabled = true;
    const data = await api('/api/ai/keys', { method: 'POST', body: JSON.stringify({ name }) });
    const key = data.key;
    if (input) input.value = '';
    if (wrap) {
      wrap.innerHTML = `<b>${esc(t('ai.keyCreatedOnce'))}</b>
        <div class="link-box" style="margin-top:8px"><code style="word-break:break-all">${esc(key.key)}</code><button class="btn btn-soft" type="button" id="ai-new-key-copy">${icon('copy', 14)}<span>${esc(t('ai.copy'))}</span></button></div>`;
      wrap.classList.remove('hidden');
      $('#ai-new-key-copy')?.addEventListener('click', function () { copyText(key.key, this); });
      renderIcons(wrap);
    }
    toast(t('ai.keysTitle'), 'ok');
    loadAiView();
  } catch (err) {
    toast(err.message || t('ai.keysEmpty'), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});

function deleteAiKey(id) {
  openModal({
    title: t('ai.keyDelete'),
    body: `<p>${esc(t('ai.keyDeleteConfirm'))}</p>`,
    actions: [
      { label: t('ai.keyDelete'), className: 'btn-danger', onClick: async () => {
          try {
            await api(`/api/ai/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
            toast(t('ai.keyDelete'), 'ok');
            loadAiView();
          } catch (err) {
            toast(err.message || t('ai.keysEmpty'), 'error');
          }
          closeModal();
        } },
      { label: t('shop.close'), className: 'btn-primary', onClick: () => closeModal() },
    ],
  });
}

// ---- Admin: quản trị provider ----
function aiProviderFormModal({ title, submitLabel, provider, onSubmit }) {
  const body = document.createElement('div');
  const tails = provider && Array.isArray(provider.apiKeysTails) ? provider.apiKeysTails : [];
// Chỉ hiện giá override; provider chưa override giá thì để trống (về mặc định 1000)
  const priceValue = provider && provider.priceOverridden && Number.isFinite(Number(provider.pricePer2M)) ? String(provider.pricePer2M) : '';
  body.innerHTML = `
    <label>${esc(t('ai.providerName'))}<input id="ai-pm-name" maxlength="80" autocomplete="off" value="${esc(provider ? provider.name : '')}" /></label>
    <label>${esc(t('ai.providerBaseUrl'))}<input id="ai-pm-baseurl" maxlength="500" autocomplete="off" placeholder="https://api.openai.com/v1" value="${esc(provider ? provider.baseUrl : '')}" /></label>
    <label>${esc(t('ai.providerApiKeys'))}<textarea id="ai-pm-apikeys" class="ai-keys-textarea" rows="4" autocomplete="new-password" spellcheck="false" placeholder="sk-...&#10;sk-..."></textarea></label>
    ${tails.length ? `<p class="muted">${esc(t('ai.providerKeysCurrent', { count: tails.length, tails: tails.map(x => '••••' + x).join(' ') }))}</p>` : ''}
    <p class="muted">${esc(provider ? t('ai.providerKeysEditHint') : t('ai.providerKeysHint'))}</p>
    <label>${esc(t('ai.providerPrice'))}<input id="ai-pm-price" type="number" min="0" max="1000000000" step="1" inputmode="numeric" autocomplete="off" placeholder="1000" value="${esc(priceValue)}" /></label>
    <p class="muted">${esc(t('ai.providerPriceHint'))}</p>`;
  openModal({
    title,
    body,
    actions: [
      { label: submitLabel, className: 'btn-primary', onClick: async (btn) => {
          const name = (body.querySelector('#ai-pm-name')?.value || '').trim();
          const baseUrl = (body.querySelector('#ai-pm-baseurl')?.value || '').trim();
          const apiKeysRaw = (body.querySelector('#ai-pm-apikeys')?.value || '').trim();
          const priceRaw = (body.querySelector('#ai-pm-price')?.value || '').trim();
          const apiKeys = apiKeysRaw ? apiKeysRaw.split('\n').map(s => s.trim()).filter(Boolean) : (provider ? undefined : []);
          if (btn) btn.disabled = true;
          try {
            await onSubmit({ name, baseUrl, apiKeys, pricePer2M: priceRaw === '' ? null : priceRaw });
            closeModal();
            await loadAiView();
          } catch (err) {
            toast(err.message || t('ai.adminAddProvider'), 'error');
            if (btn) btn.disabled = false;
          }
        } },
      { label: t('shop.close'), className: 'btn-soft', onClick: () => closeModal() },
    ],
  });
}

$('#ai-admin-add-provider')?.addEventListener('click', () => {
  aiProviderFormModal({
    title: t('ai.adminAddProvider'),
    submitLabel: t('ai.providerCreate'),
    provider: null,
    onSubmit: async ({ name, baseUrl, apiKeys, pricePer2M }) => {
      await api('/api/admin/ai/providers', { method: 'POST', body: JSON.stringify({ name, baseUrl, apiKeys, pricePer2M }) });
      toast(t('ai.providerCreate'), 'ok');
    },
  });
});

function renderAiProviders() {
  const box = $('#ai-admin-providers');
  if (!box) return;
  const providers = state.ai.providers || [];
  if (!providers.length) {
    box.innerHTML = `<div class="empty">${esc(t('ai.providerEmpty'))}</div>`;
    return;
  }
  box.innerHTML = providers.map(p => {
    const hidden = p.hidden || [];
    const models = p.models || [];
    const modelPrices = p.modelPrices || {};
    const priceOf = (m) => (Object.prototype.hasOwnProperty.call(modelPrices, m) ? modelPrices[m] : p.pricePer2M);
    const modelChips = models.length
      ? models.map(m => `<span class="ai-model-chip">${esc(m)}<span class="ai-model-price">${esc(String(priceOf(m)))} xu/2M</span><button class="ai-model-edit-price" type="button" data-ai-price-model="${esc(m)}" data-provider-id="${esc(p.id)}" title="${esc(t('ai.modelPriceEdit'))}" aria-label="${esc(t('ai.modelPriceEdit'))}">✎</button><button class="ai-model-hide" type="button" data-ai-hide-model="${esc(m)}" data-provider-id="${esc(p.id)}" title="${esc(t('ai.modelsHide'))}" aria-label="${esc(t('ai.modelsHide'))}">×</button></span>`).join('')
      : `<span class="muted">${esc(t('ai.providerNoModels'))}</span>`;
    const hiddenChips = hidden.length
      ? `<div class="ai-provider-hidden"><span class="muted">${esc(t('ai.modelsHidden'))}:</span> ${hidden.map(m => `<span class="ai-model-chip hidden-chip">${esc(m)}<button class="ai-model-show" type="button" data-ai-show-model="${esc(m)}" data-provider-id="${esc(p.id)}" title="${esc(t('ai.modelsShow'))}" aria-label="${esc(t('ai.modelsShow'))}">↺</button></span>`).join(' ')}</div>`
      : '';
    const keyInfo = (p.apiKeysCount || 0) > 0
      ? t('ai.providerKeysCount', { count: p.apiKeysCount })
      : t('ai.providerKeyMissing');
    const tailsInfo = Array.isArray(p.apiKeysTails) && p.apiKeysTails.length ? p.apiKeysTails.map(x => '••••' + x).join(' ') : '';
    const priceInfo = t('ai.providerPriceInfo', { price: p.pricePer2M !== undefined && p.pricePer2M !== null ? p.pricePer2M : 1000 });
    const fetchError = p.fetchError ? `<div class="ai-provider-error">${esc(t('ai.providerFetchError', { error: p.fetchError }))}</div>` : '';
    return `
    <div class="ai-provider">
      <div class="ai-provider-head">
        <div class="ai-provider-info">
          <b>${esc(p.name)}</b>
          <span class="muted mono">${esc(p.baseUrl)}</span>
          <span class="muted">${esc(t('ai.providerModels', { count: models.length }))} · ${esc(keyInfo)}</span>
          <span class="ai-provider-price">${esc(priceInfo)}</span>
          ${tailsInfo ? `<span class="muted mono">${esc(tailsInfo)}</span>` : ''}
        </div>
        <div class="ai-provider-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-ai-refresh="${esc(p.id)}" title="${esc(t('ai.providerRefresh'))}" aria-label="${esc(t('ai.providerRefresh'))}">${icon('refresh', 15)}</button>
          <button class="btn btn-ghost btn-sm" type="button" data-ai-edit="${esc(p.id)}" title="${esc(t('ai.providerEdit'))}" aria-label="${esc(t('ai.providerEdit'))}">${icon('pencil', 15)}</button>
          <button class="btn btn-ghost btn-sm danger" type="button" data-ai-delete-provider="${esc(p.id)}" title="${esc(t('ai.providerDelete'))}" aria-label="${esc(t('ai.providerDelete'))}">${icon('trash', 15)}</button>
        </div>
      </div>
      ${fetchError}
      <div class="ai-provider-models">${modelChips}</div>
      ${hiddenChips}
      <form class="ai-provider-manual" data-provider-id="${esc(p.id)}">
        <input name="modelId" data-i18n-placeholder="ai.modelsManualPlaceholder" placeholder="model-id" autocomplete="off" maxlength="200" />
        <input name="pricePer2M" type="number" min="0" max="1000000000" step="1" inputmode="numeric" autocomplete="off" data-i18n-placeholder="ai.modelPricePlaceholder" placeholder="Giá / 2M (trống = theo provider)" title="${esc(t('ai.modelPriceEdit'))}" />
        <button class="btn btn-soft btn-sm" type="submit">${icon('plus', 14)}<span>${esc(t('ai.modelsManualButton'))}</span></button>
      </form>
    </div>`;
  }).join('');
  $$('[data-ai-refresh]', box).forEach(btn => btn.addEventListener('click', () => refreshAiProvider(btn.dataset.aiRefresh, btn)));
  $$('[data-ai-edit]', box).forEach(btn => btn.addEventListener('click', () => editAiProvider(btn.dataset.aiEdit)));
  $$('[data-ai-delete-provider]', box).forEach(btn => btn.addEventListener('click', () => deleteAiProvider(btn.dataset.aiDeleteProvider)));
  $$('[data-ai-hide-model]', box).forEach(btn => btn.addEventListener('click', () => toggleAiModel(btn, 'hide')));
  $$('[data-ai-show-model]', box).forEach(btn => btn.addEventListener('click', () => toggleAiModel(btn, 'show')));
  $$('[data-ai-price-model]', box).forEach(btn => btn.addEventListener('click', () => openModelPriceModal(btn.dataset.providerId, btn.dataset.aiPriceModel)));
  $$('.ai-provider-manual', box).forEach(form => form.addEventListener('submit', (e) => {
    e.preventDefault();
    addManualAiModel(form);
  }));
  renderIcons(box);
}

async function refreshAiProvider(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const data = await api(`/api/admin/ai/providers/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
    toast(t('ai.providerRefreshed', { count: (data.provider && data.provider.models || []).length }), 'ok');
    loadAiView();
  } catch (err) {
    toast(err.message || t('ai.providerRefresh'), 'error');
    if (btn) btn.disabled = false;
  }
}

function editAiProvider(id) {
  const provider = (state.ai.providers || []).find(p => p.id === id);
  if (!provider) return;
  aiProviderFormModal({
    title: t('ai.providerEdit'),
    submitLabel: t('ai.providerSave'),
    provider,
    onSubmit: async ({ name, baseUrl, apiKeys, pricePer2M }) => {
      const body = { name, baseUrl, pricePer2M };
      if (apiKeys !== undefined) body.apiKeys = apiKeys; // để trống textarea = giữ nguyên key cũ
      await api(`/api/admin/ai/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      toast(t('ai.providerSave'), 'ok');
    },
  });
}

function deleteAiProvider(id) {
  const provider = (state.ai.providers || []).find(p => p.id === id);
  openModal({
    title: t('ai.providerDelete'),
    body: `<p>${esc(t('ai.providerDeleteConfirm'))}</p>${provider ? `<p class="muted mono">${esc(provider.name)} · ${esc(provider.baseUrl)}</p>` : ''}`,
    actions: [
      { label: t('ai.providerDelete'), className: 'btn-danger', onClick: async () => {
          try {
            await api(`/api/admin/ai/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
            toast(t('ai.providerDelete'), 'ok');
            loadAiView();
          } catch (err) {
            toast(err.message || t('ai.providerDelete'), 'error');
          }
          closeModal();
        } },
      { label: t('shop.close'), className: 'btn-primary', onClick: () => closeModal() },
    ],
  });
}

async function toggleAiModel(btn, action) {
  const modelId = action === 'hide' ? btn.dataset.aiHideModel : btn.dataset.aiShowModel;
  const providerId = btn.dataset.providerId;
  if (!modelId || !providerId) return;
  btn.disabled = true;
  try {
    await api(`/api/admin/ai/providers/${encodeURIComponent(providerId)}/models/${action}`, { method: 'POST', body: JSON.stringify({ modelId }) });
    loadAiView();
  } catch (err) {
    toast(err.message || t('ai.modelsHide'), 'error');
    btn.disabled = false;
  }
}

async function addManualAiModel(form) {
  const input = form.querySelector('input[name="modelId"]');
  const priceInput = form.querySelector('input[name="pricePer2M"]');
  const modelId = (input?.value || '').trim();
  const pricePer2M = (priceInput?.value || '').trim();
  const providerId = form.dataset.providerId;
  const btn = form.querySelector('button[type="submit"]');
  if (!modelId || !providerId) return;
  if (btn) btn.disabled = true;
  try {
    const body = { modelId };
    if (pricePer2M !== '') body.pricePer2M = pricePer2M;
    await api(`/api/admin/ai/providers/${encodeURIComponent(providerId)}/models`, { method: 'POST', body: JSON.stringify(body) });
    if (input) input.value = '';
    if (priceInput) priceInput.value = '';
    loadAiView();
  } catch (err) {
    toast(err.message || t('ai.modelsManualAdd'), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openModelPriceModal(providerId, modelId) {
  const provider = (state.ai.providers || []).find(p => p.id === providerId);
  if (!provider || !modelId) return;
  const modelPrices = provider.modelPrices || {};
  const hasOverride = Object.prototype.hasOwnProperty.call(modelPrices, modelId);
  const current = hasOverride ? modelPrices[modelId] : '';
  const providerPrice = provider.pricePer2M !== undefined && provider.pricePer2M !== null ? provider.pricePer2M : 1000;
  const body = document.createElement('div');
  body.innerHTML = `
    <label>${esc(t('ai.modelPriceLabel', { model: modelId }))}<input id="ai-mp-price" type="number" min="0" max="1000000000" step="1" inputmode="numeric" autocomplete="off" placeholder="${esc(String(providerPrice))}" value="${esc(current === '' ? '' : String(current))}" /></label>
    <p class="muted">${esc(t('ai.modelPriceHint', { price: providerPrice }))}</p>`;
  openModal({
    title: t('ai.modelPriceTitle'),
    body,
    actions: [
      { label: t('ai.providerSave'), className: 'btn-primary', onClick: async (btn) => {
          const raw = (body.querySelector('#ai-mp-price')?.value || '').trim();
          if (btn) btn.disabled = true;
          try {
            await api(`/api/admin/ai/providers/${encodeURIComponent(providerId)}/models/price`, {
              method: 'POST',
              body: JSON.stringify({ modelId, pricePer2M: raw === '' ? null : raw }),
            });
            toast(t('ai.modelPriceSaved'), 'ok');
            closeModal();
            await loadAiView();
          } catch (err) {
            toast(err.message || t('ai.modelPriceTitle'), 'error');
            if (btn) btn.disabled = false;
          }
        } },
      ...(hasOverride ? [{ label: t('ai.modelPriceClear'), className: 'btn-soft', onClick: async (btn) => {
          if (btn) btn.disabled = true;
          try {
            await api(`/api/admin/ai/providers/${encodeURIComponent(providerId)}/models/price`, {
              method: 'POST',
              body: JSON.stringify({ modelId, pricePer2M: null }),
            });
            toast(t('ai.modelPriceSaved'), 'ok');
            closeModal();
            await loadAiView();
          } catch (err) {
            toast(err.message || t('ai.modelPriceTitle'), 'error');
            if (btn) btn.disabled = false;
          }
        } }] : []),
      { label: t('shop.close'), className: 'btn-soft', onClick: () => closeModal() },
    ],
  });
}

// ============ APK promo (chỉ Android; ẩn 2h hoặc ẩn vĩnh viễn) ============
(function initApkPromo() {
  const el = document.getElementById('apk-promo');
  if (!el) return;
  const SNOOZE_MS = 2 * 60 * 60 * 1000;
  const safeGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const safeSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* storage bị chặn */ } };
  const isAndroid = /android/i.test(navigator.userAgent);
  const snoozeUntil = Number(safeGet('asynctas_apk_snooze_until') || 0);
  const dismissed = safeGet('asynctas_apk_dismissed') === '1';
  const hide = () => { el.classList.add('hidden'); el.setAttribute('hidden', ''); };
  const snooze = () => { safeSet('asynctas_apk_snooze_until', String(Date.now() + SNOOZE_MS)); hide(); };
  const dismiss = () => { safeSet('asynctas_apk_dismissed', '1'); hide(); };
  document.getElementById('apkPromoClose')?.addEventListener('click', snooze);
  document.getElementById('apkPromoSnooze')?.addEventListener('click', snooze);
  document.getElementById('apkPromoDismiss')?.addEventListener('click', dismiss);
  if (isAndroid && !dismissed && Date.now() > snoozeUntil) {
    window.setTimeout(() => { el.classList.remove('hidden'); el.removeAttribute('hidden'); }, 1200);
  }
})();

$('#admin-push-save-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  const box = $('#admin-push-result');
  const raw = ($('#admin-push-json')?.value || '').trim();
  if (!raw) { box.className = 'result-box error'; setText(box, t('admin.pushInvalidJson')); box.classList.remove('hidden'); return; }
  let json;
  try { json = JSON.parse(raw); } catch (err) { box.className = 'result-box error'; setText(box, t('admin.pushInvalidJson')); box.classList.remove('hidden'); return; }
  btn.disabled = true;
  try {
    await api('/api/admin/push/service-account', { method: 'POST', body: JSON.stringify({ json }) });
    box.className = 'result-box'; setText(box, t('admin.pushSaved')); box.classList.remove('hidden');
    const input = $('#admin-push-json'); if (input) input.value = '';
    await loadAdminPush();
  } catch (err) {
    box.className = 'result-box error'; setText(box, err.message); box.classList.remove('hidden');
  } finally { btn.disabled = false; }
});

$('#admin-push-clear-btn')?.addEventListener('click', async e => {
  if (!window.confirm(t('admin.pushDeleteConfirm'))) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api('/api/admin/push/service-account', { method: 'DELETE' });
    toast(t('admin.pushDeleted'));
    await loadAdminPush();
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});
