'use strict';
/**
 * OAuth Google (scope openid email profile) cho nút "Đăng nhập bằng Google".
 *
 * Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT.
 * Thiếu env → tính năng tắt (web ẩn nút). KHÔNG nhúng secret vào code.
 * Client ID web công khai (không nhạy cảm); client secret chỉ từ env.
 *
 * URL có thể bị ghi đè bằng env (test/local): GOOGLE_OAUTH_AUTHORIZE_URL,
 * GOOGLE_OAUTH_TOKEN_URL, GOOGLE_OAUTH_USERINFO_URL.
 *
 * State lưu KV 10 phút, dùng 1 lần chống CSRF; web.js gắn state với trình
 * duyệt bằng cookie HttpOnly `oauth_state_google` (path hẹp).
 * Không log secret/code/token.
 */
const crypto = require('crypto');
const db = require('./database');

const STATE_PREFIX = 'oauth_state:';
const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN = 'https://oauth2.googleapis.com/token';
const DEFAULT_USERINFO = 'https://openidconnect.googleapis.com/v3/userinfo';
/** Web client id (công khai, không bí mật) — xem google-services.json. */
const DEFAULT_CLIENT_ID = '179994974711-qo5mu8frjajb2istljhphn5qvllo6aqk.apps.googleusercontent.com';

const OFFICIAL_DOMAIN = 'https://asynctas.cc.cd';
const OFFICIAL_REDIRECT = `${OFFICIAL_DOMAIN}/api/auth/google/callback`;

function authorizeUrlBase() { return String(process.env.GOOGLE_OAUTH_AUTHORIZE_URL || DEFAULT_AUTHORIZE); }
function tokenUrl() { return String(process.env.GOOGLE_OAUTH_TOKEN_URL || DEFAULT_TOKEN); }
function userInfoUrl() { return String(process.env.GOOGLE_OAUTH_USERINFO_URL || DEFAULT_USERINFO); }

function isEnabled({ clientId, clientSecret, redirect } = {}) {
    return !!(String(clientId || '').trim() && String(clientSecret || '').trim() && String(redirect || '').trim());
}

/**
 * Redirect URI:
 * 1. env GOOGLE_OAUTH_REDIRECT nếu có.
 * 2. Local (localhost/127.0.0.1/::1, không production): dựng từ host hiện tại, http.
 * 3. Mặc định: domain chính thức.
 */
function resolveRedirect(req = null) {
    const env = String(process.env.GOOGLE_OAUTH_REDIRECT || '').trim();
    if (env) return env;
    const host = String((req && req.get && req.get('host')) || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '');
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
    if (local && process.env.NODE_ENV !== 'production') {
        return `http://${host}/api/auth/google/callback`;
    }
    return OFFICIAL_REDIRECT;
}

function config(req = null) {
    const clientId = String(process.env.GOOGLE_CLIENT_ID || DEFAULT_CLIENT_ID).trim();
    const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
    const redirect = resolveRedirect(req);
    return { clientId, clientSecret, redirect, enabled: isEnabled({ clientId, clientSecret, redirect }) };
}

async function createState() {
    const state = crypto.randomBytes(24).toString('hex');
    await db.setKv(STATE_PREFIX + state, JSON.stringify({ at: Date.now() }));
    return state;
}

/** State dùng 1 lần, hết hạn sau 10 phút. */
async function consumeState(state) {
    const value = String(state || '');
    if (!/^[a-f0-9]{32,64}$/.test(value)) return false;
    const key = STATE_PREFIX + value;
    let raw = null;
    try { raw = await db.getKv(key); } catch (e) { raw = null; }
    if (!raw) return false;
    try { await db.deleteKv(key); } catch (e) { /* vẫn coi là đã dùng */ }
    try {
        const parsed = JSON.parse(raw);
        return Date.now() - Number(parsed.at || 0) <= STATE_TTL_MS;
    } catch (e) {
        return false;
    }
}

function authorizeUrl(state, req = null) {
    const cfg = config(req);
    const url = new URL(authorizeUrlBase());
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('redirect_uri', cfg.redirect);
    url.searchParams.set('state', String(state));
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
}

async function exchangeCode(code, req = null) {
    const cfg = config(req);
    const body = new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: cfg.redirect,
    });
    const res = await fetch(tokenUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Google token lỗi HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.access_token) throw new Error('Google không trả access token.');
    return { accessToken: String(data.access_token), idToken: String(data.id_token || '') };
}

async function fetchUser(accessToken) {
    const res = await fetch(userInfoUrl(), {
        headers: { Authorization: `Bearer ${String(accessToken)}` },
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Google user lỗi HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.sub) throw new Error('Google không trả user.');
    if (data.email_verified === false) throw new Error('Email Google chưa được xác minh.');
    return {
        id: String(data.sub),
        name: String(data.name || ''),
        email: String(data.email || ''),
        picture: String(data.picture || ''),
    };
}

/** Tên web hợp lệ: bỏ dấu, chỉ chữ/số/_, 3-24 ký tự, có chữ cái. */
function sanitizeUsername(name, fallback = '') {
    let base = String(name || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd').replace(/Đ/g, 'D')
        .replace(/[^a-zA-Z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 20);
    if (base.length < 3 || !/[A-Za-z]/.test(base)) {
        base = `google_${String(fallback || '').slice(-6) || 'user'}`;
    }
    return base;
}

module.exports = {
    STATE_PREFIX,
    STATE_TTL_MS,
    DEFAULT_CLIENT_ID,
    OFFICIAL_DOMAIN,
    OFFICIAL_REDIRECT,
    isEnabled,
    resolveRedirect,
    config,
    createState,
    consumeState,
    authorizeUrl,
    exchangeCode,
    fetchUser,
    sanitizeUsername,
};
