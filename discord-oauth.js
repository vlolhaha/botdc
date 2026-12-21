/**
 * OAuth Discord (scope identify) cho nút "Đăng nhập bằng Discord".
 *
 * Env: DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_OAUTH_REDIRECT.
 * Thiếu env -> tính năng tắt (web ẩn nút, không lỗi).
 * State lưu KV 10 phút, dùng 1 lần để chống CSRF; web.js còn gắn state với
 * trình duyệt bằng cookie HttpOnly `oauth_state` để chặn login CSRF.
 * Không log secret/code/token.
 */
const crypto = require('crypto');
const db = require('./database');

const STATE_PREFIX = 'oauth_state:';
const STATE_TTL_MS = 10 * 60 * 1000;
const AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const TOKEN_URL = 'https://discord.com/api/oauth2/token';
const USER_URL = 'https://discord.com/api/users/@me';

// Mặc định chủ dự án yêu cầu để chạy được ngay. LƯU Ý: nên chuyển client secret
// sang env DISCORD_CLIENT_SECRET khi deploy thay vì để trong code.
const DEFAULT_CLIENT_ID = '1571380737540755626';
const DEFAULT_CLIENT_SECRET = 'W5N7skNZH5lWO74ndk3p_q1wgVoZowRC';
/** Domain web chính thức (dùng cho redirect OAuth mặc định). */
const OFFICIAL_DOMAIN = 'https://asynctas.cc.cd';
/**
 * Redirect URI phải TRÙNG TỪNG KÝ TỰ với mục Redirects trong
 * Discord Developer Portal → OAuth2 (https://asynctas.cc.cd/api/auth/discord/callback).
 * Triệu chứng khi lệch:
 * - Lệch ngay lúc authorize: Discord hiện trang "Invalid OAuth2 redirect_uri",
 *   user không quay lại web được (không có toast nào).
 * - Authorize đúng nhưng lúc đổi token lại gửi URI khác: Discord trả HTTP 400
 *   (invalid_grant), web quay về /?discord=error kèm thông báo thử lại.
 */
const OFFICIAL_REDIRECT = `${OFFICIAL_DOMAIN}/api/auth/discord/callback`;

/** Chỉ bật khi có đủ client id + secret + redirect URI. */
function isEnabled({ clientId, clientSecret, redirect } = {}) {
    return !!(String(clientId || '').trim() && String(clientSecret || '').trim() && String(redirect || '').trim());
}

/**
 * Redirect URI:
 * 1. env DISCORD_OAUTH_REDIRECT nếu có.
 * 2. Chạy local (localhost/127.0.0.1/::1, không production): dựng từ host hiện tại, http.
 * 3. Mặc định: domain chính thức https://asynctas.cc.cd.
 */
function resolveRedirect(req = null) {
    const env = String(process.env.DISCORD_OAUTH_REDIRECT || '').trim();
    if (env) return env;
    const host = String((req && req.get && req.get('host')) || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '');
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
    if (local && process.env.NODE_ENV !== 'production') {
        return `http://${host}/api/auth/discord/callback`;
    }
    return OFFICIAL_REDIRECT;
}

/** Cấu hình OAuth (không trả secret qua API public). */
function config(req = null) {
    const clientId = String(process.env.DISCORD_CLIENT_ID || DEFAULT_CLIENT_ID).trim();
    const clientSecret = String(process.env.DISCORD_CLIENT_SECRET || DEFAULT_CLIENT_SECRET).trim();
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
    try { await db.setKv(key, ''); } catch (e) { /* vẫn coi là đã dùng */ }
    try {
        const parsed = JSON.parse(raw);
        return Date.now() - Number(parsed.at || 0) <= STATE_TTL_MS;
    } catch (e) {
        return false;
    }
}

function authorizeUrl(state, req = null) {
    const cfg = config(req);
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'identify');
    url.searchParams.set('redirect_uri', cfg.redirect);
    url.searchParams.set('state', String(state));
    return url.toString();
}

/** Đổi code lấy access token; ném lỗi chung, không trả secret/code ra ngoài. */
async function exchangeCode(code, req = null) {
    const cfg = config(req);
    const body = new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: cfg.redirect,
    });
    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Discord token lỗi HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.access_token) throw new Error('Discord không trả access token.');
    return String(data.access_token);
}

async function fetchUser(accessToken) {
    const res = await fetch(USER_URL, {
        headers: { Authorization: `Bearer ${String(accessToken)}` },
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Discord user lỗi HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.id) throw new Error('Discord không trả user.');
    return { id: String(data.id), username: String(data.username || ''), globalName: String(data.global_name || '') };
}

/** Tên web hợp lệ từ tên Discord: bỏ dấu, chỉ chữ/số/_, 3-24 ký tự, có chữ cái. */
function sanitizeUsername(name, discordId = '') {
    let base = String(name || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd').replace(/Đ/g, 'D')
        .replace(/[^a-zA-Z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 20);
    if (base.length < 3 || !/[A-Za-z]/.test(base)) {
        base = `discord_${String(discordId || '').slice(-6) || 'user'}`;
    }
    return base;
}

module.exports = {
    STATE_PREFIX,
    STATE_TTL_MS,
    DEFAULT_CLIENT_ID,
    DEFAULT_CLIENT_SECRET,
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
