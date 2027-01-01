/**
 * 2FA dùng chung cho web và bot: mã 6 chữ số, đổi mỗi 15 giây (TOTP step=15s).
 * Không cần dependency ngoài; secret được lưu dạng base32 trên user.
 */
'use strict';
const crypto = require('crypto');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30; // chuẩn TOTP (Google Authenticator/Authy...); otpauth URI dùng period=30
const WINDOW = 1; // chấp nhận mã của kỳ trước/sau để bù sai lệch đồng hồ
const LOCK_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const CODE_RE = /^\d{6}$/;

function base32Encode(buffer) {
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
    return output;
}

function base32Decode(text) {
    const clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
    if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error('Secret 2FA không hợp lệ.');
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const ch of clean) {
        const index = BASE32.indexOf(ch);
        if (index < 0) throw new Error('Secret 2FA không hợp lệ.');
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function generateSecret(byteLength = 20) {
    return base32Encode(crypto.randomBytes(byteLength));
}

function totp(secret, nowMs = Date.now()) {
    const key = base32Decode(secret);
    const counter = Math.floor(Math.floor(nowMs / 1000) / STEP_SECONDS);
    const buf = Buffer.alloc(8);
    buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    buf.writeUInt32BE(counter >>> 0, 4);
    const hmac = crypto.createHmac('sha1', key).update(buf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary = ((hmac[offset] & 0x7f) << 24)
        | (hmac[offset + 1] << 16)
        | (hmac[offset + 2] << 8)
        | hmac[offset + 3];
    return String(binary % 1000000).padStart(6, '0');
}

function currentCode(secret) {
    return totp(secret);
}

/**
 * URI otpauth để authenticator quét QR. Label dạng `ISSUER:account`, mỗi phần
 * được encode riêng để account có ký tự đặc biệt (khoảng trắng, @, dấu hai chấm...) vẫn đúng.
 */
function buildOtpauthUri({ secret, account, issuer = 'ASYNCTAS' } = {}) {
    const issuerText = String(issuer == null ? '' : issuer).trim() || 'ASYNCTAS';
    const accountText = String(account == null ? '' : account).trim();
    const cleanSecret = String(secret || '').replace(/[\s=-]/g, '').toUpperCase();
    const label = `${encodeURIComponent(issuerText)}:${encodeURIComponent(accountText)}`;
    const params = new URLSearchParams({
        secret: cleanSecret,
        issuer: issuerText,
        algorithm: 'SHA1',
        digits: '6',
        period: '30',
    });
    return `otpauth://totp/${label}?${params.toString()}`;
}

function safeEqualText(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function verifyCode(secret, code, nowMs = Date.now()) {
    if (!secret) return false;
    const input = String(code == null ? '' : code).trim();
    if (!CODE_RE.test(input)) return false;
    const stepMs = STEP_SECONDS * 1000;
    const base = Math.floor(nowMs / stepMs) * stepMs;
    for (let delta = -WINDOW; delta <= WINDOW; delta++) {
        if (safeEqualText(totp(secret, base + delta * stepMs), input)) return true;
    }
    return false;
}

module.exports = {
    STEP_SECONDS,
    WINDOW,
    LOCK_MS,
    MAX_ATTEMPTS,
    CODE_RE,
    base32Encode,
    base32Decode,
    generateSecret,
    totp,
    currentCode,
    verifyCode,
    buildOtpauthUri,
};
