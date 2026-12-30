'use strict';

/**
 * UGPhone remote device client (Node.js)
 *
 * Mặc định gọi TRỰC TIẾP API chính chủ của UGPhone (giống portal
 * https://www.ugphone.com/toc-portal), không đi qua meows.vn:
 *   POST https://www.ugphone.com/api/apiv1/<path>
 *
 * Giao thức mã hoá (giống hệt client UGPhone & meows.vn):
 *   - secret  = random 32-char string, RSA/PKCS1-v1.5 encrypted into secret_pkey
 *   - nonce   = separate random 13-char string, sent as `nonce`
 *   - sign    = md5(`${timestamp}${nonce}${loginId}${accessToken}`)
 *   - response code 2001 -> AES-CBC(key=SHA256(secret), iv=first 16 bytes)
 *   - response code 2002 -> AES-GCM(key=SHA256(secret), 12b iv + 16b tag)
 *
 * Có thể bật lại đường cũ qua meows.vn bằng UGPHONE_VIA_MEOWS=1 hoặc
 * `proxy(..., { viaMeows: true })` (khi đó cần thêm cookie Meows).
 *
 * Remote control uses the Redfinger "bgs-sdk" WebSocket binary protocol:
 *   ws://<controlIp>:<controlPort>  (or wss://)
 *   handshake: [0x00, 0x01, len LE u32] + flatbuffer ShakeOnline
 *   commands:  [0x01, subType, len LE u32] + flatbuffer payload
 */

const crypto = require('crypto');
const nodeFetch = require('node-fetch');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const WebSocket = require('ws');
const flatbuffers = require('flatbuffers');
const services = require('../services');
const INPUT = { MSG_INPUT_STRING: 0, MSG_INPUT_KEYBOARD: 100, MSG_INPUT_TOUCH: 200 };

const UGPHONE_ORIGIN = 'https://www.ugphone.com';
const UGPHONE_REFERER = `${UGPHONE_ORIGIN}/toc-portal/`;
const UGPHONE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_UPDATE_DATE = '1798440836965';
const SESSION_CODES = new Set([500505, 500506, 500507, 500534, 500535]);

const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomString(len = 32) {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHANUM[crypto.randomInt(ALPHANUM.length)];
  return s;
}

function normalizePublicKey(key) {
  key = String(key || '').trim().replace(/\\n/g, '\n');
  if (!key.includes('BEGIN')) {
    key = key.replace(/\s+/g, '');
    key = `-----BEGIN PUBLIC KEY-----\n${(key.match(/.{1,64}/g) || []).join('\n')}\n-----END PUBLIC KEY-----`;
  }
  return key;
}

function rsaEncrypt(publicKeyPem, text) {
  const key = normalizePublicKey(publicKeyPem);
  try {
    return crypto.publicEncrypt(
      { key, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(text, 'utf8'),
    ).toString('base64');
  } catch (e) {
    throw tagged(`UGPHONE-PUBLICKEY không hợp lệ (${e.message}). Dán lại cookie.json đầy đủ từ Cloud Phone.`, 'ug_cookie');
  }
}

function signRequest(timestamp, nonce, loginId, accessToken) {
  return crypto.createHash('md5').update(`${timestamp}${nonce}${loginId}${accessToken}`).digest('hex');
}

function decryptCbc(base64, nonce) {
  const key = crypto.createHash('sha256').update(nonce).digest();
  const buf = Buffer.from(base64, 'base64');
  const iv = buf.subarray(0, 16);
  const ciphertext = buf.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

function decryptGcm(base64, nonce) {
  const key = crypto.createHash('sha256').update(nonce).digest();
  const raw = Buffer.from(base64, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

function maybeDecode(res, secret) {
  if (res && Number(res.code) === 2001 && typeof res.data === 'string') {
    res = { ...res, code: 200, data: decryptCbc(res.data, secret) };
  } else if (res && Number(res.code) === 2002 && typeof res.data === 'string') {
    res = { ...res, code: 200, data: decryptGcm(res.data, secret) };
  }
  return res;
}

function tagged(message, kind) {
  const error = new Error(message);
  error.kind = kind;
  return error;
}

function parseJsonBody(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function upstreamDetail(payload) {
  const raw = payload && (payload.error || payload.msg || payload.message || '');
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text || /^HTTP \d+$/.test(text) || /^<!doctype|^<html/i.test(text)) return '';
  return text.slice(0, 160);
}

function failureStatus(text) {
  const match = String(text || '').match(/\b(401|403|429|5\d\d)\b/);
  return match ? Number(match[1]) : 0;
}

/** Fetch trực tiếp tới UGPhone, tuỳ chọn qua UGPHONE_API_PROXY nếu IP bị chặn. */
async function defaultFetch(targetUrl, options) {
  const proxyUrl = String(process.env.UGPHONE_API_PROXY || '').trim();
  if (/^socks/i.test(proxyUrl)) {
    return nodeFetch(targetUrl, {
      ...options,
      agent: new SocksProxyAgent(proxyUrl),
      timeout: Number(options.timeout) || 20000,
    });
  }
  if (/^https?:\/\//i.test(proxyUrl)) {
    return nodeFetch(targetUrl, {
      ...options,
      agent: new HttpsProxyAgent(proxyUrl),
      timeout: Number(options.timeout) || 20000,
    });
  }
  const response = await fetch(targetUrl, options);
  return {
    ok: response.ok,
    status: response.status,
    source: 'direct',
    raw: await response.text(),
  };
}

function ugCookieHeaders(cookie, lang = 'vi') {
  const token = cookie['UGPHONE-Token'] || cookie['access-token'] || '';
  const loginId = cookie['UGPHONE-ID'] || cookie['login-id'] || '';
  const browserId = cookie.ugBrowserId || cookie['UGPHONE-browserId'] || '';
  return {
    'Content-Type': 'application/json;charset=UTF-8',
    Accept: 'application/json',
    terminal: 'web',
    lang,
    'web-fingerprint': browserId
      ? Buffer.from(String(browserId)).toString('base64')
      : cookie['web-fingerprint'] || '',
    'update-date': cookie['UGPHONE-UPDATE-DATE'] || cookie.updateDate || DEFAULT_UPDATE_DATE,
    'login-id': loginId,
    'access-token': token,
    Origin: UGPHONE_ORIGIN,
    Referer: UGPHONE_REFERER,
    'User-Agent': UGPHONE_UA,
  };
}

function checkSessionCode(json) {
  const code = Number(json?.code);
  if (!SESSION_CODES.has(code)) return;
  const msg = upstreamDetail(json);
  if (code === 500508) {
    throw tagged(`UGPhone thiếu thông tin phiên (code 500508)${msg ? `: ${msg}` : ''}. Dán lại cookie.json đầy đủ.`, 'ug_cookie');
  }
  throw tagged(
    `Phiên UGPhone đã hết hạn hoặc bị đăng xuất ở nơi khác (code ${code})${msg ? `: ${msg}` : ''}. `
    + 'Đăng nhập lại Cloud Phone rồi dán cookie.json mới.',
    'ug_session',
  );
}

function networkProxyError(error, timeoutMs, viaMeows = false) {
  const text = String(error?.message || error || '').replace(/\s+/g, ' ').trim();
  const status = failureStatus(text);
  const detail = text ? ` Chi tiết: ${text.slice(0, 240)}` : '';
  const host = viaMeows ? 'meows.vn' : 'UGPhone';

  if (!status && /abort|timeout|quá thời gian/i.test(text)) {
    return tagged(`Gọi ${host} quá thời gian chờ (${timeoutMs}ms). Kiểm tra mạng/proxy rồi thử lại.${detail}`, 'network');
  }
  if (status === 403) {
    return tagged(
      `${host} hoặc Cloudflare đã chặn yêu cầu UGPhone (HTTP 403). `
      + 'Đây là lỗi nguồn/kết nối, không phải cookie hết phiên — cookie vẫn có thể hợp lệ. '
      + 'Thử lại, hoặc cấu hình UGPHONE_API_PROXY nếu IP máy chủ bị chặn.'
      + detail,
      'proxy_blocked',
    );
  }
  if (status === 401) {
    return tagged(`${host} từ chối yêu cầu UGPhone (HTTP 401). Kiểm tra phiên đăng nhập hoặc proxy.${detail}`, viaMeows ? 'meows_session' : 'ug_session');
  }
  if (status === 429) {
    return tagged(`${host} đang giới hạn yêu cầu (HTTP 429). Chờ một chút rồi thử lại.${detail}`, 'rate_limit');
  }
  if (status >= 500) {
    return tagged(`Máy chủ ${host} đang lỗi (HTTP ${status}). Thử lại sau ít phút.${detail}`, 'network');
  }
  return tagged(`Không gọi được API UGPhone${viaMeows ? ' qua meows.vn' : ''}. Kiểm tra mạng/proxy rồi thử lại.${detail}`, 'network');
}

/** Phản hồi HTTP lỗi từ UGPhone / meows proxy. */
function friendlyProxyError(status, payload, { source = '', viaMeows = false } = {}) {
  const detail = upstreamDetail(payload);
  const suffix = detail ? ` (${detail})` : '';
  const via = source ? `, nguồn ${source}` : '';
  const proxyDown = /Proxy ugphone không khả dụng|UGPHONE_PROXY/i.test(detail);
  if (proxyDown || status === 403) {
    return tagged(
      viaMeows
        ? 'Proxy UGPhone phía meows.vn không kết nối được tới máy chủ UGPhone (HTTP 403). '
          + 'Đây là lỗi nguồn/proxy, không phải cookie hết phiên — đừng dán lại cookie UGPhone. '
          + 'Thử lại sau, hoặc chuyển sang gọi trực tiếp UGPhone (bỏ UGPHONE_VIA_MEOWS).' + suffix
        : 'UGPhone/Cloudflare từ chối yêu cầu (HTTP 403). '
          + 'Đây là lỗi nguồn/kết nối, không phải cookie hết phiên — đừng dán lại cookie UGPhone. '
          + 'Thử lại sau, hoặc cấu hình UGPHONE_API_PROXY.' + suffix,
      'proxy_blocked',
    );
  }
  if (status === 401) {
    return tagged(
      viaMeows
        ? `meows.vn từ chối phiên đăng nhập (HTTP 401${via}). Kiểm tra lại cookie Meows trong Quản trị → Cookie.${suffix}`
        : `UGPhone từ chối phiên đăng nhập (HTTP 401${via}). Đăng nhập lại Cloud Phone rồi dán cookie.json mới.${suffix}`,
      viaMeows ? 'meows_session' : 'ug_session',
    );
  }
  if (status === 429) {
    return tagged(`UGPhone đang giới hạn yêu cầu (HTTP 429${via}). Chờ một chút rồi thử lại.${suffix}`, 'rate_limit');
  }
  if (status >= 500) {
    return tagged(`Máy chủ UGPhone đang lỗi (HTTP ${status}${via}). Thử lại sau ít phút.${suffix}`, 'network');
  }
  return tagged(detail || `UGPhone trả về HTTP ${status}${via}`, 'network');
}

/** Gọi trực tiếp portal chính chủ UGPhone — mặc định, không phụ thuộc meows.vn. */
async function directProxy(path, body, cookie, {
  encrypt = true,
  baseUrl = UGPHONE_ORIGIN,
  timeoutMs = 20000,
  lang = 'vi',
  request = defaultFetch,
} = {}) {
  const headers = ugCookieHeaders(cookie || {}, lang);
  if (!headers['access-token'] || !headers['login-id']) {
    throw tagged('Thiếu UGPHONE-Token hoặc UGPHONE-ID trong cookie Cloud Phone. Đăng nhập lại UGPhone rồi dán cookie.json mới.', 'ug_cookie');
  }

  let requestBody = body;
  let secret = '';

  if (encrypt) {
    secret = randomString(32);
    const nonce = randomString(13);
    const timestamp = Math.floor(Date.now() / 1000);
    const publicKey = cookie['UGPHONE-PUBLICKEY'] || cookie.public_key || '';
    if (!publicKey) throw tagged('Thiếu UGPHONE-PUBLICKEY trong cookie (cần để gọi UGPhone trực tiếp). Dán lại cookie.json từ Cloud Phone.', 'ug_cookie');
    requestBody = {
      ...body,
      secret_pkey: rsaEncrypt(publicKey, secret),
      timestamp,
      nonce,
      sign: signRequest(timestamp, nonce, headers['login-id'], headers['access-token']),
    };
  }

  const target = `${String(baseUrl).replace(/\/+$/, '')}/api/apiv1/${String(path).replace(/^\/+/, '')}`;
  let result;
  try {
    result = await request(target, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs),
      timeout: timeoutMs,
    }, { includeWww: false, parse: parseJsonBody });
  } catch (e) {
    throw networkProxyError(e, timeoutMs, false);
  }

  const json = parseJsonBody(result.raw);
  if (!json) {
    throw tagged(`UGPhone trả về dữ liệu không phải JSON (HTTP ${result.status}, nguồn ${result.source}).`, 'network');
  }
  if (!result.ok) throw friendlyProxyError(result.status, json, { source: result.source, viaMeows: false });
  checkSessionCode(json);
  return encrypt ? maybeDecode(json, secret) : json;
}

/** Đường cũ qua /api/ugphone/proxy của meows.vn (chỉ bật khi UGPHONE_VIA_MEOWS=1). */
async function meowsProxy(path, body, cookie, {
  encrypt = true,
  baseUrl = 'https://meows.vn',
  timeoutMs = 20000,
  meowsCookie = undefined,
  request = services.requestWithFallback,
} = {}) {
  const sessionCookie = meowsCookie === undefined
    ? await services.getMeowsCookie().catch(() => '')
    : meowsCookie;
  if (!sessionCookie) {
    throw tagged('Server chưa lưu cookie Meows. Vào Quản trị → Cookie để thêm trước khi dùng chế độ qua meows.vn.', 'meows_cookie');
  }

  let requestBody = body;
  let secret = '';

  if (encrypt) {
    secret = randomString(32);
    // meows.vn dùng 2 chuỗi riêng: 32 ký tự RSA/AES và 13 ký tự cho nonce+sign.
    const nonce = randomString(13);
    const timestamp = Math.floor(Date.now() / 1000);
    const publicKey = cookie['UGPHONE-PUBLICKEY'] || cookie.public_key || '';
    if (!publicKey) throw tagged('Thiếu UGPHONE-PUBLICKEY trong cookie', 'ug_cookie');
    const loginId = cookie['UGPHONE-ID'] || cookie['login-id'] || '';
    const token = cookie['UGPHONE-Token'] || cookie['access-token'] || '';
    requestBody = {
      ...body,
      secret_pkey: rsaEncrypt(publicKey, secret),
      timestamp,
      nonce,
      sign: signRequest(timestamp, nonce, loginId, token),
    };
  }

  const cookieHeader = Object.entries(cookie || {})
    .filter(([k]) => typeof cookie[k] === 'string' && !k.startsWith('UGPHONE-'))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  const cjHeaders = {
    'access-token': cookie['UGPHONE-Token'] || cookie['access-token'] || '',
    'login-id': cookie['UGPHONE-ID'] || cookie['login-id'] || '',
    'update-date': cookie['UGPHONE-UPDATE-DATE'] || cookie.updateDate || DEFAULT_UPDATE_DATE,
    'web-fingerprint': cookie.ugBrowserId
      ? Buffer.from(String(cookie.ugBrowserId)).toString('base64')
      : cookie['web-fingerprint'] || '',
    cookie: cookieHeader,
  };

  const target = `${String(baseUrl).replace(/\/+$/, '')}/api/ugphone/proxy`;
  const payload = JSON.stringify({ path, body: requestBody, cjHeaders });

  let result;
  try {
    result = await request(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: 'https://meows.vn',
        Referer: 'https://meows.vn/client/cloud-manager',
        'User-Agent': services.MEOWS_UA,
        Cookie: sessionCookie,
      },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
      timeout: timeoutMs,
    }, { includeWww: false, parse: parseJsonBody });
  } catch (e) {
    throw networkProxyError(e, timeoutMs, true);
  }

  const json = parseJsonBody(result.raw);
  if (!json) {
    throw tagged(`UGPhone proxy trả về dữ liệu không phải JSON (HTTP ${result.status}, nguồn ${result.source}).`, 'network');
  }
  if (!result.ok) throw friendlyProxyError(result.status, json, { source: result.source, viaMeows: true });
  checkSessionCode(json);
  return encrypt ? maybeDecode(json, secret) : json;
}

async function proxy(path, body, cookie, options = {}) {
  const viaMeows = options.viaMeows === undefined
    ? (String(process.env.UGPHONE_VIA_MEOWS || '') === '1' || /meows\.vn/i.test(options.baseUrl || ''))
    : !!options.viaMeows;
  return viaMeows ? meowsProxy(path, body, cookie, options) : directProxy(path, body, cookie, options);
}

async function deviceList(cookie, options) {
  return proxy('device/deviceList', { limit: 100 }, cookie, options);
}

async function actionDevice(cookie, serviceId, actionType = 'device_apply', options) {
  return proxy('device/actionDevice', { action_type: actionType, service_id: serviceId }, cookie, options);
}

async function replaceDevice(cookie, serviceId, reason = '3kl5c04c-1nhd-z35e-0bsb-98aa9b13d09a', options) {
  return proxy('replace_device/oneKeyNewDevice', { reason: '', replace_reason: reason, service_id: serviceId }, cookie, { ...options, encrypt: false });
}

function sessionCode(res) {
  return String(res?.data?.code ?? res?.code ?? '');
}

function sessionMessage(res) {
  return String(res?.data?.message || res?.data?.msg || res?.msg || '');
}

function isInitializing(code, msg) {
  return code === '700710' || /đang khởi tạo|khởi tạo thiết bị|initializ/i.test(String(msg || ''));
}

async function getSession(cookie, serviceId, options = {}) {
  const {
    retries = 3,
    retryDelay = 750,
    initRetries = 4,
    initRetryDelay = 3000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = options;
  let sid = serviceId;

  // Gọi qua module.exports để test có thể inject deviceList/actionDevice.
  const call = (fn, ...args) => module.exports[fn](...args);

  // No explicit device: resolve the first available one once.
  if (!sid) {
    const list = await call('deviceList', cookie, options);
    sid = list?.data?.list?.[0]?.service_id || '';
    if (!sid) throw new Error('Tài khoản không có thiết bị nào.');
  }

  let res = await call('actionDevice', cookie, sid, 'device_apply', options);
  let code = sessionCode(res);
  let msg = sessionMessage(res);

  // 700702: thiết bị đã bị đổi/xoá. meows.vn lấy thiết bị đầu tiên mới và apply lại.
  for (let i = 1; code === '700702' && i <= retries; i++) {
    await sleep(retryDelay);
    const list = await call('deviceList', cookie, options);
    const devices = list?.data?.list || [];
    const match = devices.find((d) => d.service_id === sid)
      || devices.find((d) => d.device_id === serviceId)
      || devices[0];
    if (!match?.service_id) {
      throw tagged('Thiết bị không còn tồn tại hoặc đã bị đổi. Hãy tải lại danh sách.', 'ug_api');
    }
    sid = match.service_id;
    res = await call('actionDevice', cookie, sid, 'device_apply', options);
    code = sessionCode(res);
    msg = sessionMessage(res);
  }

  // Máy mới mua thường cần vài giây để khởi tạo; chờ ngắn thay vì bỏ cuộc ngay.
  for (let i = 1; isInitializing(code, msg) && i <= initRetries; i++) {
    await sleep(initRetryDelay);
    res = await call('actionDevice', cookie, sid, 'device_apply', options);
    code = sessionCode(res);
    msg = sessionMessage(res);
  }

  if (code === '401' || code === '403') {
    throw tagged(`UGPhone từ chối phiên đăng nhập (code ${code}). Đăng nhập lại Cloud Phone rồi dán cookie mới.${msg ? ` (${msg})` : ''}`, 'ug_session');
  }
  if (isInitializing(code, msg)) throw tagged('Thiết bị đang khởi tạo, vui lòng đợi thêm rồi kết nối lại.', 'device_init');
  if (code === '700715') throw tagged('Thiết bị đã hết hạn.', 'device_expired');
  if (code && code !== '200') throw tagged(msg || `device_apply code=${code}`, 'ug_api');

  const resultInfo = res?.data?.resultInfo || {};
  const web = resultInfo.webControlList?.[0]?.webControlInfoList?.[0];
  if (!web?.controlIp || !web?.controlPort) {
    const keys = Object.keys(resultInfo).join(',') || 'rỗng';
    throw tagged(`device_apply không trả về webControlList (resultInfo keys: ${keys}) — máy có thể offline, hãy thử kết nối lại.`, 'device_init');
  }

  return { ...res, data: { ...(res?.data || {}), service_id: sid } };
}

// ---------- Redfinger binary protocol ----------

const MSG_TYPE = { MSG_SHAKE: 0, MSG_CONTROL: 1, MSG_INPUT: 2, MSG_OUTPUT: 3 };
const SHAKE_TYPE = {
  MSG_SHAKE_ONLINE: 0,
  MSG_SHAKE_ONLINE_R: 1,
  MSG_SHAKE_OFFLINE: 2,
  MSG_SHAKE_OFFLINE_R: 3,
  MSG_SHAKE_KICK: 4,
};
const CONTROL_TYPE = {
  MSG_CONTROL_MTU_R: 0,
  MSG_CONTROL_DELAY: 1,
  MSG_CONTROL_DELAY_R: 2,
  MSG_CONTROL_AVFMT: 3,
  MSG_CONTROL_AVFMT_R: 4,
  MSG_CONTROL_AVTRANS: 5,
  MSG_CONTROL_AVTRANS_R: 6,
  MSG_CONTROL_KEY: 7,
  MSG_CONTROL_TOUCH: 8,
  MSG_CONTROL_INPUT_STRING: 9,
  MSG_CONTROL_RESOLUTIONLEVEL: 10,
  MSG_CONTROL_TRANSMSGSHAKE: 11,
  MSG_CONTROL_TRANSMSGENCODED: 12,
  MSG_CONTROL_TRANSPARENT_MSG: 13,
  MSG_CONTROL_APP: 14,
  MSG_CONTROL_APP_R: 15,
  MSG_CONTROL_DELAY_TEST: 16,
};

// Flatbuffer helper built on the real flatbuffers library.
// Tables here use sequential slots: 0=string/offset, 1..=int/bool.
class Fb {
  constructor() { this.b = new flatbuffers.Builder(0); this.strings = []; this.ints = []; this.bools = []; this.offsets = []; }
  addString(value) { return this.b.createString(String(value)); }
  addU8(value, slot = 0) { this.bools[slot] = !!value; return this; }
  addU16(value, slot = 0) { this.ints[slot] = value; return this; }
  addU32(value, slot = 0) { this.ints[slot] = value; return this; }
  addI32(value, slot = 0) { this.ints[slot] = value; return this; }
  addOffset(off, slot = 0) { this.offsets[slot] = off; return this; }
  finish(slotCount) {
    const slots = slotCount || Math.max(
      this.strings.length, this.ints.length, this.bools.length, this.offsets.length, 1,
    );
    this.b.startObject(slots);
    for (let i = 0; i < slots; i++) {
      if (this.strings[i] !== undefined) this.b.addOffset(i, this.strings[i]);
      else if (this.offsets[i] !== undefined) this.b.addOffset(i, this.offsets[i]);
      else if (this.bools[i] !== undefined) this.b.addBoolean(i, this.bools[i]);
      else if (this.ints[i] !== undefined) this.b.addInt32(i, this.ints[i]);
    }
    const root = this.b.endObject();
    this.b.finish(root);
    return Buffer.from(this.b.asUint8Array());
  }
}

// Exact ShakeOnline encoder (7 declared slots) - byte-for-byte compatible with bgs-sdk.js.
function encodeShakeOnline(userId, sessionId, padCode, appName) {
  const b = new flatbuffers.Builder(0);
  const id = b.createString(String(userId));
  const token = b.createString(String(sessionId));
  const server = b.createString(String(padCode));
  const app = b.createString(String(appName || ''));
  // startObject(7) + addField* directly, matching the SDK's CSProto.ShakeOnline
  b.startObject(7);
  b.addFieldOffset(0, id, 0);
  b.addFieldOffset(1, token, 0);
  b.addFieldOffset(2, server, 0);
  b.addFieldOffset(3, app, 0);
  b.addFieldInt32(4, 0, 0);
  b.addFieldInt32(5, 0, 0);
  b.addFieldInt32(6, 0, 0);
  const root = b.endObject();
  b.finish(root);
  return pack(MSG_TYPE.MSG_SHAKE, SHAKE_TYPE.MSG_SHAKE_ONLINE, Buffer.from(b.asUint8Array()));
}

// Vector-of-tables helper for touch points.
function fbTableVector(tables) {
  const b = new flatbuffers.Builder(0);
  const offs = tables.map((t) => {
    const buf = t.finish();
    b._align(4); // not public on all versions; fallback below
    return buf;
  });
  // flatbuffers-js has no direct "append raw table" API, so build manually with createString-free
  // approach: use the builder's offset table via addOffset of nested objects is not possible for
  // prebuilt buffers. Instead build the whole vector in one builder.
  return null;
}

function pack(type, subType, payload) {
  const head = Buffer.alloc(6);
  head.writeUInt8(type, 0);
  head.writeUInt8(subType, 1);
  head.writeUInt32LE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

/**
 * Remote control session over the Redfinger WebSocket protocol.
 * `session` is the decrypted `data` returned by getSession().
 */
class RemoteDevice {
  constructor(session, options = {}) {
    const info = session?.resultInfo || session;
    const web = info.webControlList?.[0]?.webControlInfoList?.[0];
    if (!web?.controlIp || !web?.controlPort) throw new Error('Session không có webControlList/controlIp');
    const protocol = options.protocol || 'wss';
    this.url = `${protocol}://${web.controlIp}:${web.controlPort}`;
    this.padCode = session.padCode || info.padCode || '';
    this.sessionId = info.sessionId || '';
    this.userId = info.userId ?? -1;
    this.ws = null;
    this.listeners = new Set();
    this.debug = !!options.debug;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(event, data) { for (const fn of this.listeners) { try { fn(event, data); } catch {} } }

  async connect(timeout = 15000) {
    this.ws = new WebSocket(this.url, { handshakeTimeout: timeout });
    this.ws.binaryType = 'nodebuffer';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connect timeout')), timeout);
      this.ws.once('open', () => { clearTimeout(timer); resolve(); });
      this.ws.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
    this.ws.on('message', (data) => this._onMessage(Buffer.from(data)));
    this.ws.on('close', () => this._emit('close'));
    this.ws.on('error', (e) => this._emit('error', e));

    // ShakeOnline: MSG_SHAKE / MSG_SHAKE_ONLINE (0)
    // fields: id=userId(string), token=sessionId, server=padCode, app=appName, type=0
    this.ws.send(encodeShakeOnline(this.userId, this.sessionId, this.padCode, this.appName));
    return this;
  }

  _onMessage(data) {
    if (data.length < 6) return;
    const type = data[0];
    const sub = data[1];
    const len = data.readUInt32LE(2);
    if (this.debug) console.log('[ugphone] recv', { type, sub, len });
    this._emit('message', { type, sub, data: data.subarray(6) });
  }

  send(type, subType, payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('WebSocket chưa kết nối');
    const packet = pack(type, subType, payload);
    if (this.debug) console.log('[ugphone] send', { type, subType, len: packet.length });
    this.ws.send(packet);
  }

  // Android key codes used by bgs-sdk: HOME=172, BACK=158, MENU=139
  pressKey(code) {
    this.keyDown(code);
    setTimeout(() => this.keyUp(code), 60);
  }

  keyDown(code) { this._sendKey(code, true); }
  keyUp(code) { this._sendKey(code, false); }

  _sendKey(code, isDown) {
    const b = new flatbuffers.Builder(0);
    b.startObject(2);
    b.addInt32(0, code);
    b.addInt8(1, isDown ? 1 : 0);
    const root = b.endObject();
    b.finish(root);
    this.send(MSG_TYPE.MSG_INPUT, INPUT.MSG_INPUT_KEYBOARD, Buffer.from(b.asUint8Array()));
  }

  /**
   * Touch event. points = [{x, y}] in device coordinates (e.g. 720x1280).
   * action: 0=down, 1=up, 2=move, 3=cancel
   */
  touch(action, points) {
    const b = new flatbuffers.Builder(0);
    const offs = [];
    for (const p of points) {
      b.startObject(3);
      b.addInt32(0, Math.round(p.x));
      b.addInt32(1, Math.round(p.y));
      b.addInt32(2, 0);
      offs.push(b.endObject());
    }
    b.startVector(4, offs.length, 4);
    for (let i = offs.length - 1; i >= 0; i--) b.addOffset(offs[i]);
    const vec = b.endVector();
    b.startObject(3);
    b.addInt32(0, points.length);
    b.addInt32(1, action);
    b.addOffset(2, vec);
    const root = b.endObject();
    b.finish(root);
    this.send(MSG_TYPE.MSG_INPUT, INPUT.MSG_INPUT_TOUCH, Buffer.from(b.asUint8Array()));
  }

  tap(x, y) {
    this.touch(0, [{ x, y }]);
    setTimeout(() => this.touch(1, [{ x, y }]), 80);
  }

  swipe(x1, y1, x2, y2, duration = 400, steps = 12) {
    const points = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      points.push({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t });
    }
    this.touch(0, [points[0]]);
    points.slice(1).forEach((p, i) => {
      setTimeout(() => this.touch(2, [p]), (duration / steps) * (i + 1));
    });
    setTimeout(() => this.touch(1, [points[points.length - 1]]), duration + 60);
  }

  inputText(text) {
    // InputString table: str:string(slot0)
    const b = new flatbuffers.Builder(0);
    const str = b.createString(String(text));
    b.startObject(1);
    b.addOffset(0, str);
    const root = b.endObject();
    b.finish(root);
    this.send(MSG_TYPE.MSG_INPUT, INPUT.MSG_INPUT_STRING, Buffer.from(b.asUint8Array()));
  }

  close() { if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; } }
}

module.exports = {
  proxy, deviceList, actionDevice, replaceDevice, getSession,
  RemoteDevice,
  crypto, WebSocket,
  _internal: { rsaEncrypt, signRequest, decryptCbc, decryptGcm, maybeDecode, randomString, pack, Fb, MSG_TYPE, SHAKE_TYPE, CONTROL_TYPE },
};
