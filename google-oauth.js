'use strict';
/**
 * Google Identity Services (GIS) — đăng nhập Google bằng ID token.
 *
 * Không dùng client secret: server verify ID token trực tiếp tại
 * https://oauth2.googleapis.com/tokeninfo (audience = client id web công khai).
 * Client id ghi đè bằng env GOOGLE_CLIENT_ID nếu cần.
 *
 * Yêu cầu trên Google Cloud Console (1 lần, làm tay):
 *   Credentials -> OAuth 2.0 Client (Web) -> Authorized JavaScript origins:
 *   https://asynctas.cc.cd   (và http://localhost:<port> nếu dev)
 *
 * Không log token. Không còn luồng redirect/callback.
 */
const DEFAULT_CLIENT_ID = '179994974711-qo5mu8frjajb2istljhphn5qvllo6aqk.apps.googleusercontent.com';
const TOKENINFO_URL = String(process.env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo');
function tokenInfoUrl() { return String(process.env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo'); }
const OFFICIAL_DOMAIN = 'https://asynctas.cc.cd';

function clientId() {
    return String(process.env.GOOGLE_CLIENT_ID || DEFAULT_CLIENT_ID).trim();
}

function config() {
    return { clientId: clientId(), enabled: !!clientId() };
}

function isEnabled() { return !!clientId(); }

/** Verify ID token qua tokeninfo endpoint của Google. Trả về profile. */
async function verifyIdToken(credential) {
    const token = String(credential || '').trim();
    if (!token) throw new Error('Thiếu credential Google.');
    let res;
    try {
        res = await fetch(`${tokenInfoUrl()}?id_token=${encodeURIComponent(token)}`, {
            signal: AbortSignal.timeout(10000),
        });
    } catch (e) {
        throw new Error('Không kết nối được tới Google, thử lại sau.');
    }
    if (!res.ok) throw new Error('Token Google không hợp lệ hoặc đã hết hạn.');
    const data = await res.json().catch(() => null);
    if (!data || !data.sub) throw new Error('Token Google không hợp lệ.');
    if (String(data.aud || '') !== clientId()) throw new Error('Token Google không dành cho ứng dụng này.');
    if (data.email_verified === false || data.email_verified === 'false') {
        throw new Error('Email Google chưa được xác minh.');
    }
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
    DEFAULT_CLIENT_ID,
    TOKENINFO_URL,
    OFFICIAL_DOMAIN,
    isEnabled,
    config,
    verifyIdToken,
    sanitizeUsername,
};
