'use strict';

/**
 * Cloud Manager - UGPhone device grid mounted into the ASYNCTAS dashboard.
 *
 * Page:  /cloud-manager/            (public/cloud-manager/index.html)
 * Full:  /cloud-manager/ug?token=...
 * API:   /cloud-manager/api/*
 * CDN:   /cloud-manager/vendor/*    (decoder proxy, avoids CORS)
 *
 * Trial purchases go through Meows (services.buyMeows('UG')). The purchased
 * UGPhone Local Storage is returned to the dashboard and replaces the cookie
 * of the row that requested the trial.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fetch = require('node-fetch');
const UG = require('./ugphone');
const services = require('../services');

const PUBLIC = path.join(__dirname, '..', 'public', 'cloud-manager');
const CDN = 'https://yunapp-static.cdn.bcebos.com/common/';
const ALLOWED_VENDOR = new Set([
  'bgs-sdk.js', 'Decoderv3.min.js', 'DecoderH264v3.min.js',
  'ffmpeg.v2.min.js', 'vcodec-wasm-v1.wasm', 'faad2.min.js', 'vcodec-faad-v1.wasm',
]);
// The decoder CDN no longer publishes bgs-sdk.js (HTTP 404), which used to
// leave the player stuck at "Không nạp được SDK". meows.vn is the same upstream
// this dashboard already proxies through and still serves the exact SDK build.
const VENDOR_SOURCES = {
  'bgs-sdk.js': ['https://meows.vn/js/bgs-sdk.js'],
};
const TRIAL_COOLDOWN_MS = 15 * 1000;
// The trial endpoint is public and now spends server-side Meows credits, so
// cap how many purchases one client can trigger in a rolling window.
const TRIAL_WINDOW_MS = 10 * 60 * 1000;
const TRIAL_MAX_PER_WINDOW = Math.max(1, parseInt(process.env.CLOUD_MANAGER_TRIAL_LIMIT, 10) || 10);
const SHARE_TTL = 12 * 60 * 60 * 1000;

const router = express.Router();
router.use('/cloud-manager/api', express.json({ limit: '1mb' }));

/* ============================== cookie helpers ============================== */

function parseLooseJson(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* ignore */ }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return null;
}

/** Accept Local Storage JSON or a plain `Cookie:` header and fill aliases. */
function normalizeUgCookie(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Cookie không hợp lệ');
  const out = { ...input };

  const mqtt = parseLooseJson(out['UGPHONE-MQTT'] || out.ugPhoneMqtt);
  if (!out['UGPHONE-PUBLICKEY'] && mqtt && mqtt.public_key) {
    out['UGPHONE-PUBLICKEY'] = String(mqtt.public_key);
  }
  if (!out['UGPHONE-ID']) {
    out['UGPHONE-ID'] = out['login-id'] || out['UGPHONE-Id'] || out.userId || out.ugPhoneId || '';
  }
  if (!out['UGPHONE-Token']) {
    out['UGPHONE-Token'] = out['access-token'] || out.accessToken || out.ugPhoneToken || '';
  }
  if (!out.ugBrowserId) {
    out.ugBrowserId = out['UGPHONE-browserId'] || out['UGPHONE-BrowserId'] || '';
  }

  // localStorage values are strings; keep nested objects usable by Hanami too.
  for (const [key, value] of Object.entries(out)) {
    if (value && typeof value === 'object') out[key] = JSON.stringify(value);
  }
  return out;
}

function parseCookie(input) {
  if (input && typeof input === 'object') return normalizeUgCookie(input);
  if (typeof input === 'string') {
    const text = input.trim().replace(/^Cookie:\s*/i, '');
    if (text.startsWith('{')) return normalizeUgCookie(JSON.parse(text));
    const out = {};
    for (const part of text.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const key = part.slice(0, i).trim();
      let value = part.slice(i + 1).trim();
      try { value = decodeURIComponent(value); } catch { /* keep raw */ }
      out[key] = value;
    }
    return normalizeUgCookie(out);
  }
  throw new Error('Cookie không hợp lệ');
}

function cookieKey(cookie) {
  return cookie['UGPHONE-Token'] || cookie['access-token'] || cookie['UGPHONE-ID'] || 'default';
}

function mapDevice(d) {
  return {
    service_id: d.service_id,
    client_id: d.client_id,
    alias_name: d.alias_name,
    device_id: d.device_id,
    expire_time: d.expire_time,
    ttl: d.ttl,
    snapshot: d.snapshot,
    network_name: d.network_name,
    config_name: d.config_name,
    device_status: d.device_status,
    status: d.status,
    icon: d.icon,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listDevices(cookie) {
  let list = await UG.deviceList(cookie);
  if (String(list.code) === '200' && !(list.data?.list || []).length) {
    await sleep(1000);
    list = await UG.deviceList(cookie);
  }
  return list;
}

/* ============================== session locks ============================== */

// device_apply starts a session on UGPhone's side, so only one request per
// account may be in flight at a time (otherwise the API returns 700702 / kicks
// the previous session).
const sessionLocks = new Map();
function withSessionLock(key, fn) {
  const previous = sessionLocks.get(key) || Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => {});
  sessionLocks.set(key, tail);
  tail.then(() => { if (sessionLocks.get(key) === tail) sessionLocks.delete(key); });
  return run;
}

/* ============================== fullscreen shares ============================== */

// Fullscreen links are capabilities, not API keys: the browser never puts a
// cookie in the URL. A token maps to a stored cookie for a limited time.
const shares = new Map();

function makeShareToken() {
  const hex = crypto.randomBytes(21).toString('hex');
  return `ug-${hex.slice(0, 14)}-${hex.slice(14, 29)}-${hex.slice(29)}`;
}

function pruneShares() {
  const now = Date.now();
  for (const [token, entry] of shares) {
    if (entry.expiresAt < now) shares.delete(token);
  }
  while (shares.size > 500) {
    const oldest = [...shares.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (!oldest) break;
    shares.delete(oldest[0]);
  }
}

function registerShare(cookie, serviceId, device = {}) {
  pruneShares();
  const identity = `${cookieKey(cookie)}|${serviceId}`;
  for (const [token, entry] of shares) {
    if (entry.identity === identity && entry.expiresAt > Date.now()) {
      entry.device = device;
      return { token, expiresAt: entry.expiresAt };
    }
  }
  const token = makeShareToken();
  shares.set(token, {
    identity,
    cookie,
    serviceId,
    device,
    createdAt: Date.now(),
    expiresAt: Date.now() + SHARE_TTL,
  });
  return { token, expiresAt: Date.now() + SHARE_TTL };
}

/* ============================== trial ============================== */

// One purchase per caller at a time. The UI also has a cooldown, but the
// server must not trust it: a double click must never buy two trials.
const trialLocks = new Set();
const trialCooldowns = new Map();
const trialHistory = new Map();

function pruneTrialHistory(key, now = Date.now()) {
  const recent = (trialHistory.get(key) || []).filter((at) => now - at < TRIAL_WINDOW_MS);
  if (recent.length) trialHistory.set(key, recent);
  else trialHistory.delete(key);
  return recent;
}

async function apiTrial(req, res) {
  const body = req.body || {};
  const ip = String(req.ip || 'global').slice(0, 120);
  // The dashboard sends the row id so each trial row gets its own cooldown
  // while one client can still buy for several empty rows in one run.
  const clientId = String(body.clientId || '').trim().slice(0, 80);
  const cooldownKey = clientId ? `${ip}|${clientId}` : ip;

  if (trialLocks.has(ip)) {
    return res.json({ ok: false, error: 'Đang mua trial, chờ một chút.' });
  }
  // Dọn map định kỳ theo TTL khi phình (mỗi entry chỉ là timestamp).
  if (trialCooldowns.size > 500) {
    const cutoff = Date.now() - TRIAL_COOLDOWN_MS;
    for (const [key, at] of trialCooldowns) if (at < cutoff) trialCooldowns.delete(key);
  }
  const lastTry = trialCooldowns.get(cooldownKey) || 0;
  if (Date.now() - lastTry < TRIAL_COOLDOWN_MS) {
    return res.json({
      ok: false,
      error: 'Vừa thử mua trial cho tài khoản này. Chờ vài giây rồi thử lại.',
    });
  }

  let cookie;
  try {
    cookie = parseCookie(body.cookie);
  } catch (error) {
    return res.json({ ok: false, error: `Cookie UGPhone không hợp lệ: ${error.message}` });
  }
  if (!cookie['UGPHONE-Token'] || !cookie['UGPHONE-ID']) {
    return res.json({ ok: false, error: 'Cần cookie UGPhone (UGPHONE-Token + UGPHONE-ID) trước khi mua trial.' });
  }

  let meowsCookie = '';
  try {
    meowsCookie = await services.getMeowsCookie();
  } catch (error) {
    return res.json({ ok: false, error: `Không đọc được cookie Meows: ${error.message}` });
  }
  if (!meowsCookie) {
    return res.json({
      ok: false,
      error: 'Server chưa lưu cookie Meows. Vào Quản trị → Cookie để thêm.',
      meows: false,
    });
  }

  const recentTrials = pruneTrialHistory(ip);
  if (recentTrials.length >= TRIAL_MAX_PER_WINDOW) {
    return res.json({
      ok: false,
      error: `Đã đạt giới hạn ${TRIAL_MAX_PER_WINDOW} lượt trial mỗi 10 phút. Thử lại sau.`,
    });
  }

  trialLocks.add(ip);
  recentTrials.push(Date.now());
  trialHistory.set(ip, recentTrials);
  try {
    const purchase = await services.buyMeowsUgTrial(cookie, body.region);
    const orderId = purchase.orderId;

    // Meows chỉ xác nhận đơn (step=payment), KHÔNG có nghĩa máy đã sẵn sàng.
    // Poll deviceList ~20s trước khi kết luận.
    let devices = [];
    for (let i = 0; i < 10; i += 1) {
      try {
        const list = await listDevices(cookie);
        if (String(list.code) === '200') {
          devices = (list.data?.list || []).map(mapDevice);
          if (devices.length) break;
        }
      } catch { /* keep polling */ }
      if (i < 9) await sleep(2000);
    }

    if (!devices.length) {
      // Không báo thành công khi chưa có máy. Client giữ trạng thái Chờ máy
      // và không gọi mua lại cho cùng một dòng trong thời gian chờ.
      return res.json({
        ok: false,
        pending: true,
        orderId,
        network: purchase.network,
        error: `Meows đã tạo đơn trial${orderId ? ` #${orderId}` : ''} nhưng tài khoản UGPhone chưa có máy. Thử lại sau ít phút.`,
        devices: [],
        source: purchase.source,
        message: purchase.message,
      });
    }

    return res.json({
      ok: true,
      orderId,
      network: purchase.network,
      message: purchase.message,
      devices,
      source: purchase.source,
      pending: false,
    });
  } catch (error) {
    return res.json({
      ok: false,
      error: error.message || 'Không mua được trial.',
    });
  } finally {
    trialLocks.delete(ip);
    trialCooldowns.set(cooldownKey, Date.now());
  }
}

/* ============================== API ============================== */

router.get('/cloud-manager/api/health', (req, res) => {
  res.json({ ok: true });
});

router.get('/cloud-manager/api/config', async (req, res) => {
  let meows = false;
  try { meows = !!(await services.getMeowsCookie()); } catch { /* treat as unset */ }
  res.json({ ok: true, meows });
});

router.post('/cloud-manager/api/devices', async (req, res) => {
  const body = req.body || {};
  let cookie;
  try {
    cookie = parseCookie(body.cookie);
  } catch (error) {
    return res.json({ ok: true, devices: [], session: null, error: error.message });
  }

  try {
    const list = await listDevices(cookie);
    if (String(list.code) !== '200') {
      const code = String(list.code || '');
      const upstream = list.msg || list.message || '';
      const error = (code === '401' || code === '403')
        ? `UGPhone từ chối phiên đăng nhập (code ${code}). Cookie có thể đã hết hạn hoặc bị đăng xuất ở nơi khác; đăng nhập lại Cloud Phone rồi dán cookie mới.${upstream ? ` (${upstream})` : ''}`
        : upstream || `deviceList code=${code || '?'}`;
      return res.json({ ok: true, devices: [], session: null, error });
    }
    return res.json({
      ok: true,
      devices: (list.data?.list || []).map(mapDevice),
      session: null,
      error: null,
    });
  } catch (error) {
    return res.json({ ok: true, devices: [], session: null, error: error.message });
  }
});

router.post('/cloud-manager/api/session', async (req, res) => {
  const body = req.body || {};
  let cookie;
  try {
    cookie = parseCookie(body.cookie);
  } catch (error) {
    return res.json({ ok: false, session: null, error: error.message });
  }
  if (!body.service_id) {
    return res.json({ ok: false, session: null, error: 'Thiếu service_id' });
  }

  try {
    const session = await withSessionLock(cookieKey(cookie), () => UG.getSession(cookie, body.service_id));
    return res.json({ ok: true, session: session.data, error: null });
  } catch (error) {
    return res.json({ ok: false, session: null, error: error.message });
  }
});

router.post('/cloud-manager/api/trial', (req, res) => apiTrial(req, res).catch((error) => {
  res.json({ ok: false, error: error.message || 'Không mua được trial.' });
}));

router.post('/cloud-manager/api/share', (req, res) => {
  const body = req.body || {};
  try {
    const cookie = parseCookie(body.cookie);
    if (!body.service_id) throw new Error('Thiếu service_id');
    const { token, expiresAt } = registerShare(cookie, body.service_id, body.device || {});
    return res.json({ ok: true, token, expiresAt });
  } catch (error) {
    return res.json({ ok: false, error: error.message });
  }
});

router.post('/cloud-manager/api/share/resolve', (req, res) => {
  pruneShares();
  const entry = shares.get(String((req.body || {}).token || ''));
  if (!entry) return res.json({ ok: false, error: 'Link không hợp lệ hoặc đã hết hạn.' });
  return res.json({
    ok: true,
    service_id: entry.serviceId,
    device: entry.device,
    expiresAt: entry.expiresAt,
  });
});

router.post('/cloud-manager/api/share/session', async (req, res) => {
  pruneShares();
  const entry = shares.get(String((req.body || {}).token || ''));
  if (!entry) return res.json({ ok: false, error: 'Link không hợp lệ hoặc đã hết hạn.' });
  try {
    const session = await withSessionLock(cookieKey(entry.cookie), () => UG.getSession(entry.cookie, entry.serviceId));
    return res.json({ ok: true, session: session.data, device: entry.device });
  } catch (error) {
    return res.json({ ok: false, error: error.message });
  }
});

router.post('/cloud-manager/api/action', async (req, res) => {
  const body = req.body || {};
  try {
    const cookie = parseCookie(body.cookie);
    const action = body.action || 'device_apply';
    const result = action === 'replace'
      ? await UG.replaceDevice(cookie, body.service_id, body.reason)
      : await UG.actionDevice(cookie, body.service_id, action);
    return res.json({ ok: true, result });
  } catch (error) {
    return res.json({ ok: false, error: error.message });
  }
});

/* ============================== fullscreen page ============================== */

// The cloud manager is now a dashboard hash view; keep old links working.
router.get(['/cloud-manager', '/cloud-manager/'], (req, res) => res.redirect('/#cloud-manager'));

router.get('/cloud-manager/ug', (req, res) => {
  res.sendFile(path.join(PUBLIC, 'ug.html'));
});

/* ============================== decoder proxy ============================== */

router.get('/cloud-manager/vendor/:name', async (req, res) => {
  const name = path.basename(req.params.name || '');
  if (!ALLOWED_VENDOR.has(name)) return res.status(404).json({ error: 'Not found' });

  const local = path.join(PUBLIC, 'vendor', name);
  try {
    const data = await fs.promises.readFile(local);
    res.set('Cache-Control', 'public, max-age=86400');
    res.type(name.endsWith('.wasm') ? 'application/wasm' : 'application/javascript');
    return res.send(data);
  } catch { /* fetch below */ }

  const sources = [...(VENDOR_SOURCES[name] || []), CDN + name];
  const failures = [];
  for (const url of sources) {
    let host = url;
    try { host = new URL(url).host; } catch { /* keep url */ }
    try {
      const response = await fetch(url, {
        timeout: name.endsWith('.wasm') ? 120000 : 45000,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' },
      });
      if (!response.ok) {
        failures.push(`${host} HTTP ${response.status}`);
        continue;
      }
      const buffer = await response.buffer();
      // Some mirrors answer unknown paths with the SPA index page (HTTP 200).
      const head = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
      if (head.startsWith('<!doctype') || head.startsWith('<html')) {
        failures.push(`${host} HTML thay vì asset`);
        continue;
      }
      await fs.promises.mkdir(path.join(PUBLIC, 'vendor'), { recursive: true });
      await fs.promises.writeFile(local, buffer);
      res.set('Cache-Control', 'public, max-age=86400');
      res.type(name.endsWith('.wasm') ? 'application/wasm' : 'application/javascript');
      return res.send(buffer);
    } catch (error) {
      failures.push(`${host} ${error.message}`);
    }
  }
  return res.status(502).json({ error: `Không tải được ${name}: ${failures.join('; ')}` });
});

/* ============================== errors ============================== */

router.use('/cloud-manager/api', (err, req, res, next) => {
  if (!err) return next();
  const status = err.type === 'entity.parse.failed' ? 400 : 500;
  return res.status(status).json({ ok: false, error: err.message || 'Lỗi server' });
});

module.exports = router;
