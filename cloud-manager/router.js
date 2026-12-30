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
const Trial = require('./trial');
const { ENDPOINTS, LEGACY_ACTION_PATH } = require('./endpoints');
const kingdev = require('../kingdev');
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
// Meows chỉ xác nhận đơn; máy có thể mất vài phút mới gắn. Giữ đơn chờ để
// client kiểm tra lại (có backoff) thay vì kết luận thất bại sau ~20 giây.
const PENDING_TTL_MS = Math.max(60 * 1000, parseInt(process.env.CLOUD_MANAGER_PENDING_TTL, 10) || 30 * 60 * 1000);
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

/** Phân loại lỗi để UI biết nên sửa cookie UGPhone, proxy hay chỉ thử lại. */
function errorKindOf(error) {
  if (error && error.kind) return error.kind;
  const text = String(error?.message || error || '');
  if (/Proxy ugphone không khả dụng|HTTP 403|Cloudflare|chặn yêu cầu/i.test(text)) return 'proxy_blocked';
  if (/cookie Meows|phiên đăng nhập \(HTTP 401/i.test(text)) return 'meows_cookie';
  if (/UGPhone từ chối phiên đăng nhập \(code|Phiên UGPhone đã hết hạn|UGPhone thiếu thông tin phiên|50050[5-8]|50053[45]|Đăng nhập.*hết hạn/i.test(text)) return 'ug_session';
  if (/Thiếu UGPHONE-|UGPHONE-PUBLICKEY không hợp lệ/i.test(text)) return 'ug_cookie';
  if (/quá thời gian|Không gọi được|không phải JSON|HTTP 5\d\d/i.test(text)) return 'network';
  return '';
}

const mapDevice = Trial.mapDevice;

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
// cookieKey -> số lần getSession qua Meows lỗi liên tiếp (để kích hoạt fallback KingDev).
const meowsSessionFailures = new Map();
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
const trialCooldowns = new Map();
const trialHistory = new Map();

function pruneTrialHistory(key, now = Date.now()) {
  const recent = (trialHistory.get(key) || []).filter((at) => now - at < TRIAL_WINDOW_MS);
  if (recent.length) trialHistory.set(key, recent);
  else trialHistory.delete(key);
  return recent;
}

/** Dọn MỌI IP (không chỉ IP hiện tại) để Map không phình vô hạn. */
function pruneTrialHistoryMap(now = Date.now(), max = 500) {
  for (const [key, list] of [...trialHistory]) {
    const recent = (list || []).filter((at) => now - at < TRIAL_WINDOW_MS);
    if (recent.length) trialHistory.set(key, recent);
    else trialHistory.delete(key);
  }
  while (trialHistory.size > max) {
    const oldest = [...trialHistory.entries()]
      .sort((a, b) => (a[1][a[1].length - 1] || 0) - (b[1][b[1].length - 1] || 0))[0];
    if (!oldest) break;
    trialHistory.delete(oldest[0]);
  }
}

// Đơn đã mua nhưng máy chưa xuất hiện. Khoá theo cookieKey (token tài khoản)
// để nhiều tab cùng một tài khoản dùng chung một đơn. Chỉ giữ trong bộ nhớ:
// client đã lưu orderId/pendingAt nên server restart vẫn dựng lại được khi
// client gọi /trial/status (pendingAt chỉ dùng để RÚT NGẮN thời gian chờ).
const pendingTrials = new Map();
const pendingLocks = new Set();
const PENDING_MAX_ENTRIES = 500;

function prunePendingTrials(now = Date.now()) {
  for (const [key, entry] of pendingTrials) {
    if (entry.expiresAt <= now) pendingTrials.delete(key);
  }
  while (pendingTrials.size > PENDING_MAX_ENTRIES) {
    const oldest = [...pendingTrials.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (!oldest) break;
    pendingTrials.delete(oldest[0]);
  }
}

function registerPendingTrial(cookie, orderId, { attempts = 0, lastError = '', ageMs = 0 } = {}) {
  const now = Date.now();
  prunePendingTrials(now);
  const age = Math.max(0, Math.min(Number(ageMs) || 0, PENDING_TTL_MS));
  const entry = {
    orderId: String(orderId || '').slice(0, 120),
    cookie,
    createdAt: now - age,
    expiresAt: now - age + PENDING_TTL_MS,
    attempts: Math.max(0, Number(attempts) || 0),
    nextCheckAt: now + Trial.nextPendingDelay(attempts + 1),
    lastError: String(lastError || ''),
  };
  pendingTrials.set(cookieKey(cookie), entry);
  return entry;
}

function pendingView(entry, now = Date.now()) {
  const label = entry.orderId ? `đơn #${entry.orderId}` : 'đơn trial';
  return {
    orderId: entry.orderId,
    attempts: entry.attempts,
    nextCheckInMs: Math.max(0, entry.nextCheckAt - now),
    expiresAt: entry.expiresAt,
    lastError: entry.lastError || '',
    message: entry.lastError
      ? `Đang chờ máy cho ${label}. Lần kiểm tra gần nhất lỗi: ${entry.lastError}`
      : `Đã mua tài khoản (${label}), đang chờ máy xuất hiện…`,
  };
}

async function apiTrial(req, res) {
  const body = req.body || {};
  const ip = String(req.ip || 'global').slice(0, 120);
  // The dashboard sends the row id so each trial row gets its own cooldown
  // while one client can still buy for several empty rows in one run.
  const clientId = String(body.clientId || '').trim().slice(0, 80);
  const cooldownKey = clientId ? `${ip}|${clientId}` : ip;

  // Khoá theo IP bằng promise-chain: acquire TRƯỚC mọi await nên 2 request
  // đồng thời không cùng mua; request sau xếp hàng rồi thấy cooldown của trước.
  return withSessionLock(`trial:${ip}`, async () => {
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
    if (!cookie['UGPHONE-PUBLICKEY']) {
      return res.json({ ok: false, error: 'Thiếu UGPHONE-PUBLICKEY trong cookie (cần để gọi UGPhone).' });
    }

    // Đã có đơn chờ máy cho đúng tài khoản này: không mua thêm từ tab/máy khác.
    prunePendingTrials();
    const pendingEntry = pendingTrials.get(cookieKey(cookie));
    if (pendingEntry) {
      return res.json({
        ok: false,
        pending: true,
        devices: [],
        error: `Tài khoản này đã có đơn trial đang chờ máy${pendingEntry.orderId ? ` #${pendingEntry.orderId}` : ''}. Không mua thêm.`,
        ...pendingView(pendingEntry),
      });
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

    pruneTrialHistoryMap();
    const recentTrials = pruneTrialHistory(ip);
    if (recentTrials.length >= TRIAL_MAX_PER_WINDOW) {
      return res.json({
        ok: false,
        error: `Đã đạt giới hạn ${TRIAL_MAX_PER_WINDOW} lượt trial mỗi 10 phút. Thử lại sau.`,
      });
    }

    // Set cooldown TRƯỚC await provider để request khác không lọt qua.
    trialCooldowns.set(cooldownKey, Date.now());
    recentTrials.push(Date.now());
    trialHistory.set(ip, recentTrials);
    try {
      const purchase = await services.buyMeowsUgTrial(cookie, body.region);
      const orderId = purchase.orderId;

      // Meows chỉ xác nhận đơn (step=payment), KHÔNG có nghĩa máy đã sẵn sàng.
      // Poll ngắn có backoff; chưa có máy thì giữ đơn lại để client kiểm tra tiếp.
      const wait = await Trial.pollDevices({
        orderId,
        listDevices: () => listDevices(cookie),
      });

      if (!wait.ok) {
        // Không báo thành công khi chưa có máy. Client giữ trạng thái Chờ máy
        // kèm orderId và tự kiểm tra lại (kể cả sau khi reload trang).
        const entry = registerPendingTrial(cookie, orderId, {
          attempts: wait.attempts,
          lastError: wait.lastError,
        });
        return res.json({
          ok: false,
          pending: true,
          orderId,
          network: purchase.network,
          source: purchase.source,
          devices: [],
          error: `Meows đã tạo đơn trial${orderId ? ` #${orderId}` : ''} nhưng tài khoản UGPhone chưa có máy${wait.lastError ? ` (lỗi kiểm tra: ${wait.lastError})` : ''}. Hệ thống sẽ tự kiểm tra lại.`,
          ...pendingView(entry),
          meowsMessage: purchase.message,
        });
      }

      pendingTrials.delete(cookieKey(cookie));
      return res.json({
        ok: true,
        orderId,
        network: purchase.network,
        message: purchase.message,
        devices: wait.devices,
        source: purchase.source,
        pending: false,
      });
    } catch (error) {
      return res.json({
        ok: false,
        error: error.message || 'Không mua được trial.',
        errorKind: errorKindOf(error),
      });
    }
  });
}

/**
 * Kiểm tra lại một đơn trial đang chờ máy. Client gọi định kỳ (có backoff) và
 * cả sau khi reload trang; orderId/pendingAt do client lưu trong localStorage.
 */
async function apiTrialStatus(req, res) {
  const body = req.body || {};
  let cookie;
  try {
    cookie = parseCookie(body.cookie);
  } catch (error) {
    return res.json({ ok: false, pending: false, error: `Cookie UGPhone không hợp lệ: ${error.message}` });
  }

  const key = cookieKey(cookie);
  const now = Date.now();
  prunePendingTrials(now);
  let entry = pendingTrials.get(key);
  if (!entry) {
    const orderId = String(body.orderId || '').trim().slice(0, 120);
    if (!orderId) return res.json({ ok: false, pending: false, error: 'Không có đơn trial nào đang chờ.' });
    // Server có thể đã restart: dựng lại từ pendingAt/pendingTries client đã lưu.
    // pendingAt chỉ RÚT NGẮN thời gian chờ (ageMs bị kẹp trong registerPendingTrial).
    entry = registerPendingTrial(cookie, orderId, {
      attempts: Math.max(0, Number(body.pendingTries) || 0),
      ageMs: Number(body.pendingAt) > 0 ? now - Number(body.pendingAt) : 0,
    });
  }

  if (entry.expiresAt <= now) {
    pendingTrials.delete(key);
    return res.json({
      ok: false,
      pending: false,
      expired: true,
      orderId: entry.orderId,
      error: `Đơn trial${entry.orderId ? ` #${entry.orderId}` : ''} đã chờ quá lâu mà chưa có máy. Kiểm tra tài khoản UGPhone rồi mua lại.`,
    });
  }

  if (entry.nextCheckAt > now || pendingLocks.has(key)) {
    return res.json({ ok: false, pending: true, devices: [], ...pendingView(entry, now) });
  }

  pendingLocks.add(key);
  try {
    // Dùng đúng cookie đã dùng lúc mua (entry.cookie) chứ không phải bản client
    // gửi lại, để buy và deviceList không lệch nhau.
    const list = await listDevices(entry.cookie);
    const outcome = Trial.deviceListOutcome(list);
    entry.attempts += 1;
    if (outcome.devices.length) {
      pendingTrials.delete(key);
      return res.json({ ok: true, pending: false, orderId: entry.orderId, devices: outcome.devices, error: null });
    }
    entry.lastError = outcome.error || '';
    entry.nextCheckAt = Date.now() + Trial.nextPendingDelay(entry.attempts);
    return res.json({ ok: false, pending: true, devices: [], ...pendingView(entry) });
  } catch (error) {
    entry.attempts += 1;
    entry.lastError = error.message || 'Không kiểm tra được danh sách máy.';
    entry.nextCheckAt = Date.now() + Trial.nextPendingDelay(entry.attempts);
    return res.json({ ok: false, pending: true, devices: [], ...pendingView(entry) });
  } finally {
    pendingLocks.delete(key);
  }
}

/* ============================== API ============================== */

router.get('/cloud-manager/api/health', (req, res) => {
  res.json({ ok: true });
});

router.get('/cloud-manager/api/config', async (req, res) => {
  let meows = false;
  try { meows = !!(await services.getMeowsCookie()); } catch { /* treat as unset */ }
  res.json({
    ok: true,
    meows, // chỉ dùng cho luồng mua trial qua Meows
    ugDirect: String(process.env.UGPHONE_VIA_MEOWS || '') !== '1',
  });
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
      const ugSession = code === '401' || code === '403' || /^50050[5-8]$/.test(code) || /^50053[45]$/.test(code);
      const error = ugSession
        ? `Phiên UGPhone đã hết hạn hoặc bị đăng xuất ở nơi khác (code ${code}). Đăng nhập lại Cloud Phone rồi dán cookie.json mới.${upstream ? ` (${upstream})` : ''}`
        : upstream
          ? `${upstream} (code ${code})`
          : `deviceList code=${code || '?'}`;
      return res.json({
        ok: true,
        devices: [],
        session: null,
        error,
        errorKind: ugSession ? 'ug_session' : 'ug_api',
      });
    }
    return res.json({
      ok: true,
      devices: (list.data?.list || []).map(mapDevice),
      session: null,
      error: null,
      errorKind: null,
    });
  } catch (error) {
    return res.json({
      ok: true,
      devices: [],
      session: null,
      error: error.message,
      errorKind: errorKindOf(error),
    });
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

  const key = cookieKey(cookie);
  try {
    const session = await withSessionLock(key, () => UG.getSession(cookie, body.service_id));
    meowsSessionFailures.delete(key);
    return res.json({ ok: true, session: session.data, error: null });
  } catch (error) {
    // Đếm lỗi liên tiếp: Meows lỗi 2 lần liền thì thử fallback KingDev.
    const failures = (meowsSessionFailures.get(key) || 0) + 1;
    meowsSessionFailures.set(key, failures);
    // Map chỉ là bộ đếm nhỏ: dọn khi phình, cùng lắm fallback kích hoạt sớm hơn 1 lần.
    if (meowsSessionFailures.size > 500) {
      meowsSessionFailures.clear();
      meowsSessionFailures.set(key, failures);
    }
    // KingDev chưa công bố endpoint session/stream: fallback chỉ trả hướng dẫn
    // (kèm mã đơn KingDev nếu client có), KHÔNG tự bịa URL.
    const errorKind = errorKindOf(error);
    if (failures >= 2) {
      const guidance = kingdev.streamGuidance({ orderId: body.kingdevOrderId });
      return res.json({
        ok: false,
        session: null,
        error: `${error.message} | ${guidance.message}`,
        errorKind,
        fallback: guidance,
      });
    }
    return res.json({ ok: false, session: null, error: error.message, errorKind });
  }
});

router.post('/cloud-manager/api/trial', (req, res) => apiTrial(req, res).catch((error) => {
  res.json({ ok: false, error: error.message || 'Không mua được trial.' });
}));

router.post('/cloud-manager/api/trial/status', (req, res) => apiTrialStatus(req, res).catch((error) => {
  res.json({ ok: false, pending: true, error: error.message || 'Không kiểm tra được đơn trial.' });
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
    return res.json({ ok: false, error: error.message, errorKind: errorKindOf(error) });
  }
});

/**
 * Đổi trạng thái máy. `forced` do route quyết định; alias cũ
 * `/cloud-manager/api/action` đọc `body.action` như trước.
 */
async function deviceAction(req, res, forced = '') {
  const body = req.body || {};
  try {
    const cookie = parseCookie(body.cookie);
    const serviceId = String(body.service_id || '').trim();
    if (!serviceId) {
      // Giữ 200 + ok:false như alias cũ để frontend cũ không đổi hành vi.
      return res.json({ ok: false, error: 'Thiếu service_id' });
    }
    // Chỉ nhận action đã biết: không chuyển chuỗi tuỳ ý xuống UGPhone.
    const action = forced || (body.action === 'replace' ? 'replace' : 'device_apply');
    // device_apply/replace đều đổi trạng thái máy: khoá theo tài khoản như /session.
    const result = await withSessionLock(cookieKey(cookie), () => (
      action === 'replace'
        ? UG.replaceDevice(cookie, serviceId, body.reason)
        : UG.actionDevice(cookie, serviceId, action)
    ));
    return res.json({ ok: true, action, result });
  } catch (error) {
    return res.json({ ok: false, error: error.message });
  }
}

// Route riêng cho từng việc (mới) + alias gộp cũ (giữ tương thích).
router.post(ENDPOINTS.deviceApply.path, (req, res) => deviceAction(req, res, 'device_apply'));
router.post(ENDPOINTS.deviceReplace.path, (req, res) => deviceAction(req, res, 'replace'));
router.post(LEGACY_ACTION_PATH, (req, res) => deviceAction(req, res));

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

// Test-only: gọi handler trực tiếp với req/res giả và đọc/dọn state trong bộ nhớ.
module.exports._test = {
  apiTrial,
  apiTrialStatus,
  deviceAction,
  pendingTrials,
  trialCooldowns,
  trialHistory,
  pruneTrialHistoryMap,
  errorKindOf,
  reset() {
    pendingTrials.clear();
    pendingLocks.clear();
    trialCooldowns.clear();
    trialHistory.clear();
    meowsSessionFailures.clear();
  },
};
