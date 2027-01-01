'use strict';
/**
 * Push notification backend — FCM v1 (HTTP), thuần Node, không cần package
 * firebase-admin. Xác thực service account bằng JWT RS256 (tự ký bằng crypto).
 *
 * Lưu KV:
 *   fcm:token:<token>      -> { token, userId, ownerKey, platform, updatedAt }
 *   fcm:index:web:<id>     -> [fcmTokenString]   (cho 1 web user)
 *   fcm:index:owner:<key>  -> [fcmTokenString]   (cho 1 danh tính, vd discord_id)
 *   fcm:service-account    -> JSON service account (admin tự nhập; không bao giờ trả về client)
 *
 * Service account có thể đặt qua env FIREBASE_SERVICE_ACCOUNT (JSON string) hoặc
 * KV qua admin (nhập trong Dashboard). FCM_BASE_URL có thể đổi để test.
 */
const crypto = require('crypto');
const db = require('./database');

const TOKEN_PREFIX = 'fcm:token:';
const INDEX_USER_PREFIX = 'fcm:index:web:';
const INDEX_OWNER_PREFIX = 'fcm:index:owner:';
const SERVICE_ACCOUNT_KV = 'fcm:service-account';
const MAX_TOKENS_PER_USER = 10;
const MAX_TOKENS_PER_OWNER = 20;
const MAX_TITLE = 120;
const MAX_BODY = 500;
const FCM_BASE_URL = String(process.env.FCM_BASE_URL || 'https://fcm.googleapis.com').replace(/\/+$/, '');
const FCM_TOKEN_URL = String(process.env.FCM_TOKEN_URL || 'https://oauth2.googleapis.com/token');
const PROJECT_ID_DEFAULT = 'asynctas';

let accessTokenCache = { token: null, expiresAt: 0 };

function normalizeServiceAccount(j) {
    if (!j || typeof j !== 'object') return null;
    const projectId = String(j.project_id || j.projectId || '').trim();
    const clientEmail = String(j.client_email || j.clientEmail || '').trim();
    let privateKey = String(j.private_key || j.privateKey || '').trim();
    if (!projectId || !clientEmail || !privateKey) return null;
    // Một số JSON lưu private_key ở dạng một dòng với \n thoát.
    privateKey = privateKey.replace(/\\n/g, '\n');
    if (!privateKey.includes('BEGIN PRIVATE KEY')) return null;
    return { projectId, clientEmail, privateKey };
}

function serviceAccountFromEnv() {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) return null;
    try {
        return normalizeServiceAccount(JSON.parse(raw));
    } catch (e) {
        console.error('[push] FIREBASE_SERVICE_ACCOUNT không parse được:', e.message);
        return null;
    }
}

/** Service account: env ưu tiên, fallback KV do admin nhập. */
async function getServiceAccount() {
    const env = serviceAccountFromEnv();
    if (env) return env;
    try {
        const raw = await db.getKv(SERVICE_ACCOUNT_KV);
        if (!raw) return null;
        return normalizeServiceAccount(JSON.parse(raw));
    } catch (e) {
        console.error('[push] không đọc được service account KV:', e.message);
        return null;
    }
}

/** Lưu/xoá service account do admin nhập (không log nội dung). */
async function saveServiceAccount(json) {
    const normalized = normalizeServiceAccount(json);
    if (!normalized) throw new Error('Service account không hợp lệ (cần project_id, client_email, private_key).');
    await db.setKv(SERVICE_ACCOUNT_KV, JSON.stringify(normalized));
    accessTokenCache = { token: null, expiresAt: 0 };
    return { projectId: normalized.projectId, clientEmail: normalized.clientEmail };
}

async function clearServiceAccount() {
    await db.deleteKv(SERVICE_ACCOUNT_KV).catch(() => {});
    accessTokenCache = { token: null, expiresAt: 0 };
}

async function serviceAccountConfigured() {
    return !!(await getServiceAccount());
}

function b64url(buf) {
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getAccessToken(sa) {
    if (accessTokenCache.token && accessTokenCache.expiresAt > Date.now() + 60 * 1000) return accessTokenCache.token;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({
        iss: sa.clientEmail,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: FCM_TOKEN_URL,
        iat: now,
        exp: now + 3600,
    }));
    const unsigned = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    const signature = signer.sign(sa.privateKey, 'base64');
    const jwt = `${unsigned}.${b64url(signature)}`;
    const res = await fetch(FCM_TOKEN_URL, { signal: AbortSignal.timeout(10_000),
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwt,
        }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        throw new Error(`Xác thực OAuth2 FCM thất bại (HTTP ${res.status}): ${String(data.error_description || data.error || '').slice(0, 200)}`);
    }
    accessTokenCache = {
        token: data.access_token,
        expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    };
    return accessTokenCache.token;
}

/** Gửi 1 thông báo đến 1 token. Trả { ok, invalid? }. */
async function sendOnce(sa, accessToken, token, { title, body, data = {}, url, tag }) {
    const safeTitle = String(title || '').slice(0, MAX_TITLE);
    const safeBody = String(body || '').slice(0, MAX_BODY);
    const message = {
        token,
        notification: { title: safeTitle, body: safeBody },
        data: { title: safeTitle, body: safeBody, ...stringifyData(data) },
        android: {
            priority: 'high',
            notification: {
                channel_id: 'chat_messages',
                tag: String(tag || 'chat').slice(0, 64) || 'chat',
                priority: 'high',
            },
        },
    };
    if (url) message.data.url = String(url).slice(0, 500);
    const res = await fetch(`${FCM_BASE_URL}/v1/projects/${encodeURIComponent(sa.projectId)}/messages:send`, { signal: AbortSignal.timeout(15_000),
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(message),
    });
    const payload = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true };
    const errCode = String((payload && payload.error && payload.error.code) || '');
    const isInvalidToken = res.status === 404
        || errCode === 'messaging/registration-token-not-registered'
        || errCode === 'messaging/invalid-argument'
        || errCode === 'INVALID_ARGUMENT'
        || /not.?registered/i.test(String(payload && payload.error && payload.error.message || ''));
    console.error(`[push] FCM gửi lỗi (${res.status}): ${String(payload && payload.error && payload.error.message || '').slice(0, 200)}`);
    return { ok: false, invalid: !!isInvalidToken, status: res.status };
}

function stringifyData(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
        if (v === undefined || v === null) continue;
        out[String(k).slice(0, 64)] = String(v).slice(0, 400);
    }
    return out;
}

async function readIndex(prefix, key) {
    try {
        const raw = await db.getKv(prefix + String(key));
        const list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? [...new Set(list.map(t => String(t)))].filter(Boolean) : [];
    } catch (e) { return []; }
}

async function writeIndex(prefix, key, tokens) {
    const list = [...new Set((tokens || []).map(t => String(t)).filter(Boolean))].slice(0, MAX_TOKENS_PER_USER * 2);
    await db.setKv(prefix + String(key), JSON.stringify(list));
}

async function addToIndex(prefix, key, token) {
    const list = await readIndex(prefix, key);
    if (!list.includes(token)) list.push(token);
    await writeIndex(prefix, key, list);
}

async function removeFromIndex(prefix, key, token) {
    const list = (await readIndex(prefix, key)).filter(t => t !== token);
    await writeIndex(prefix, key, list);
}

/** Đăng ký/làm mới token. Trả về số token hiện còn của user. */
async function registerToken({ token, userId, ownerKey, platform } = {}) {
    const t = String(token || '').trim();
    if (!/^[A-Za-z0-9_\-]{20,300}$/.test(t)) throw new Error('Token FCM không hợp lệ.');
    const u = String(userId || '').trim();
    const o = String(ownerKey || '').trim() || (u ? `web_${u}` : '');
    if (!u) throw new Error('Thiếu userId.');
    // Giới hạn token/user: giữ token mới nhất.
    // Lưu KV token
    await db.setKv(TOKEN_PREFIX + t, JSON.stringify({ token: t, userId: u, ownerKey: o, platform: String(platform || 'android'), updatedAt: new Date().toISOString() }));
    await addToIndex(INDEX_USER_PREFIX, u, t);
    if (o) {
        await addToIndex(INDEX_OWNER_PREFIX, o, t);
        // Giới hạn token/danh tính: giữ 20 token mới nhất.
        const owned = await readIndex(INDEX_OWNER_PREFIX, o);
        if (owned.length > MAX_TOKENS_PER_OWNER) {
            const drop = owned.slice(0, owned.length - MAX_TOKENS_PER_OWNER);
            for (const tk of drop) await unregisterToken(tk).catch(() => {});
        }
    }
    // Giảm bớt token thừa: bảo toàn 10 token mới nhất của user.
    const tokens = await readIndex(INDEX_USER_PREFIX, u);
    if (tokens.length > MAX_TOKENS_PER_USER) {
        const rows = await Promise.all(tokens.map(async tk => {
            try {
                const raw = await db.getKv(TOKEN_PREFIX + tk);
                const rec = raw ? JSON.parse(raw) : null;
                return { tk, at: Date.parse(rec && rec.updatedAt) || 0 };
            } catch (e) { return { tk, at: 0 }; }
        }));
        rows.sort((a, b) => b.at - a.at);
        const keep = new Set(rows.slice(0, MAX_TOKENS_PER_USER).map(r => r.tk));
        for (const row of rows) {
            if (!keep.has(row.tk)) await unregisterToken(row.tk).catch(() => {});
        }
    }
    return { ok: true, tokens: await readIndex(INDEX_USER_PREFIX, u) };
}

async function unregisterToken(token) {
    const t = String(token || '').trim();
    if (!t) return;
    const raw = await db.getKv(TOKEN_PREFIX + t).catch(() => null);
    if (!raw) return;
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    await db.deleteKv(TOKEN_PREFIX + t).catch(() => {});
    if (rec && rec.userId) await removeFromIndex(INDEX_USER_PREFIX, rec.userId, t).catch(() => {});
    if (rec && rec.ownerKey) await removeFromIndex(INDEX_OWNER_PREFIX, rec.ownerKey, t).catch(() => {});
}

async function tokensForUser(userId) {
    const list = await readIndex(INDEX_USER_PREFIX, userId);
    const valid = [];
    for (const tk of list) {
        if (await db.getKv(TOKEN_PREFIX + tk).catch(() => null)) valid.push(tk);
    }
    return valid;
}

async function tokensForOwner(ownerKey) {
    const list = await readIndex(INDEX_OWNER_PREFIX, ownerKey);
    const valid = [];
    for (const tk of list) {
        if (await db.getKv(TOKEN_PREFIX + tk).catch(() => null)) valid.push(tk);
    }
    return valid;
}

async function sendToTokens(tokens, payload) {
    const sa = await getServiceAccount();
    if (!sa) return { ok: false, configured: false, sent: 0, total: tokens.length };
    const accessToken = await getAccessToken(sa);
    const results = await Promise.all(tokens.map(async tk => {
        try {
            return { token: tk, ...(await sendOnce(sa, accessToken, tk, payload)) };
        } catch (e) {
            return { token: tk, ok: false, error: String(e.message || e).slice(0, 200) };
        }
    }));
    await Promise.all(results.filter(r => r.invalid).map(r => unregisterToken(r.token).catch(() => {})));
    const sent = results.filter(r => r.ok).length;
    return { ok: sent > 0, configured: true, sent, total: tokens.length };
}

/** Gửi đến 1 web user (theo userId). Không ném lỗi; gọi fire-and-forget. */
async function sendToUser(userId, { title, body, data, url, tag } = {}) {
    try {
        const tokens = await tokensForUser(userId);
        if (!tokens.length) return { ok: false, configured: false, sent: 0, total: 0 };
        return await sendToTokens(tokens, { title, body, data, url, tag });
    } catch (e) {
        console.error('[push] sendToUser lỗi:', e.message);
        return { ok: false, configured: false, sent: 0, total: 0, error: e.message };
    }
}

/** Gửi đến danh tính (discord_id hoặc web_<id>). */
async function sendToOwner(ownerKey, { title, body, data, url, tag } = {}) {
    try {
        const tokens = ownerKey ? await tokensForOwner(ownerKey) : [];
        if (!tokens.length) return { ok: false, configured: false, sent: 0, total: 0 };
        return await sendToTokens(tokens, { title, body, data, url, tag });
    } catch (e) {
        console.error('[push] sendToOwner lỗi:', e.message);
        return { ok: false, configured: false, sent: 0, total: 0, error: e.message };
    }
}

/** Thông báo hệ thống (admin publish): gửi tới MỌI token đang đăng ký. */
async function sendAdminAnnouncement({ title, body, data, url, tag } = {}) {
    try {
        const rows = await db.listKv(TOKEN_PREFIX).catch(() => []);
        const tokens = [];
        for (const row of rows || []) {
            if (!row || !row.value) continue;
            try {
                const rec = JSON.parse(row.value);
                if (rec && rec.token) tokens.push(rec.token);
            } catch (e) { /* bỏ qua */ }
        }
        if (!tokens.length) return { ok: false, configured: false, sent: 0, total: 0 };
        return await sendToTokens(tokens, { title, body, data: { type: 'announcement', ...stringifyData(data) }, url, tag: tag || 'announce' });
    } catch (e) {
        console.error('[push] sendAdminAnnouncement lỗi:', e.message);
        return { ok: false, configured: false, sent: 0, total: 0, error: e.message };
    }
}

/** Thông báo chat: title = tên người gửi, data = { type:'chat', peer:<fromId> }. */
async function notifyChatMessage({ toUserId, senderId, senderName, content, hasAttachment, origin }) {
    try {
        const safeSender = String(senderName || 'ASYNCTAS').slice(0, 60);
        const preview = hasAttachment
            ? '📎 Đính kèm'
            : String(content || '').replace(/\s+/g, ' ').trim().slice(0, MAX_BODY);
        const url = `${origin}/#messages?peer=${encodeURIComponent(String(senderId))}`;
        return await sendToUser(toUserId, {
            title: safeSender,
            body: preview || 'Tin nhắn mới',
            data: { type: 'chat', peer: String(senderId), url },
            url,
            tag: 'chat',
        });
    } catch (e) {
        console.error('[push] notifyChatMessage lỗi:', e.message);
        return { ok: false, configured: false, sent: 0, total: 0, error: e.message };
    }
}

/** Gửi 1 tin thử (admin). */
async function sendTest(token, { title, body, url } = {}) {
    const sa = await getServiceAccount();
    if (!sa) throw new Error('Push chưa cấu hình (thiếu service account).');
    const accessToken = await getAccessToken(sa);
    return await sendOnce(sa, accessToken, token, {
        title: title || 'ASYNCTAS',
        body: body || 'Tin thử — nếu bạn thấy thông báo này, push đang hoạt động.',
        data: { type: 'test', url },
        url,
        tag: 'test',
    });
}

/** Xoá toàn bộ token FCM của 1 user (dùng khi logout). */
async function unregisterUserTokens(userId) {
    const u = String(userId || '').trim();
    if (!u) return 0;
    const tokens = await readIndex(INDEX_USER_PREFIX, u).catch(() => []);
    let removed = 0;
    for (const t of tokens) {
        try { await unregisterToken(t); removed++; } catch (e) { /* bỏ qua */ }
    }
    await db.setKv(INDEX_USER_PREFIX + u, '[]').catch(() => {});
    return removed;
}

module.exports = {
    registerToken,
    unregisterToken,
    unregisterUserTokens,
    sendToUser,
    sendToOwner,
    sendAdminAnnouncement,
    notifyChatMessage,
    sendTest,
    serviceAccountConfigured,
    getServiceAccount,
    saveServiceAccount,
    clearServiceAccount,
    tokensForUser,
    tokensForOwner,
    MAX_TOKENS_PER_USER,
};
