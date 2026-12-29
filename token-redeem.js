/**
 * Token mua hàng trong shop: <vm|vs|ug>-XXXXXXXXXXXXXXXXXXXXXXX (23 ký tự).
 * - Không có hạn sử dụng.
 * - Chỉ dùng được 1 lần (claim bằng cách PATCH KV với điều kiện giá trị cũ,
 *   nên hai request đồng thời không thể cùng lấy được 1 token).
 * - Gắn với một tài khoản trong tồn kho và một purchaseId để phục vụ redeem.
 */
const crypto = require('crypto');
const db = require('./database.js');

const TOKEN_RE = /^(vm|vs|ug)-([A-Za-z0-9]{23})$/;
const KEY_PREFIX = 'redeem_token:';

function providerFromToken(token) {
    const match = TOKEN_RE.exec(String(token || '').trim());
    return match ? match[1] : null;
}

function generateToken(provider) {
    // Tránh ký tự dễ nhầm (0/O, 1/l) khi người dùng copy/dán.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = crypto.randomBytes(23);
    let out = '';
    for (const b of bytes) out += alphabet[b % alphabet.length];
    return `${provider}-${out}`;
}

async function createTokenRecord({ provider, account, purchaseId, userId }) {
    if (!['vm', 'vs', 'ug'].includes(provider)) throw new Error('Provider không hợp lệ.');
    for (let attempt = 0; attempt < 6; attempt++) {
        const token = generateToken(provider);
        const key = KEY_PREFIX + token;
        // Tránh đụng độ với token cũ (gần như không bao giờ, nhưng vẫn kiểm tra).
        if (await db.getKv(key)) continue;
        const record = {
            provider,
            account: String(account || ''),
            purchaseId: String(purchaseId || ''),
            userId: String(userId || ''),
            used: false,
            createdAt: Date.now(),
        };
        await db.setKv(key, JSON.stringify(record));
        return { token, record };
    }
    throw new Error('Không tạo được token, vui lòng thử lại.');
}

async function deleteTokenRecords(tokens) {
    for (const token of tokens || []) {
        if (!token) continue;
        await db.deleteKv(KEY_PREFIX + token).catch(() => {});
    }
}

async function getTokenRecord(token) {
    const raw = await db.getKv(KEY_PREFIX + token);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

/** Claim nguyên tử: chỉ thành công nếu giá trị KV vẫn đúng bản đọc trước đó. */
async function claimTokenRecord(token, expectedRaw) {
    const currentRaw = await db.getKv(KEY_PREFIX + token);
    if (!currentRaw || currentRaw !== expectedRaw) return null;
    let current;
    try { current = JSON.parse(currentRaw); } catch (e) { return null; }
    if (!current || current.used) return null;
    const claimed = { ...current, used: true, claimedAt: Date.now() };
    const ok = await db.claimKv(KEY_PREFIX + token, currentRaw, JSON.stringify(claimed));
    return ok ? claimed : null;
}

module.exports = {
    KEY_PREFIX,
    TOKEN_RE,
    providerFromToken,
    generateToken,
    createTokenRecord,
    deleteTokenRecords,
    getTokenRecord,
    claimTokenRecord,
};