/**
 * Tiện ích dùng chung.
 */
const crypto = require('crypto');

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const LINK_TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const LINK_TOKEN_LENGTH = 64;
/** Token liên kết Discord có hạn 30 ngày; reset sẽ cấp token mới và vô hiệu token cũ. */
const LINK_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Date object đã dịch sang giờ VN (UTC+7). */
function vnNow() {
    return new Date(Date.now() + VN_OFFSET_MS);
}

/** Chuỗi ngày YYYY-MM-DD theo giờ VN. */
function getTodayString(date = vnNow()) {
    return date.toISOString().split('T')[0];
}

/** Khoá tuần VN (thứ Hai đầu tuần) dạng YYYY-MM-DD, dùng cho rate limit theo tuần. */
function getWeekString(date = vnNow()) {
    const day = (date.getUTCDay() + 6) % 7; // 0 = thứ Hai
    const monday = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day);
    return new Date(monday).toISOString().split('T')[0];
}

/** Thời điểm 00:00 hôm sau theo giờ VN (dùng để hết hạn lịch sử link). */
function nextVnMidnightIso() {
    const nowVn = vnNow();
    const nextVnDate = Date.UTC(nowVn.getUTCFullYear(), nowVn.getUTCMonth(), nowVn.getUTCDate() + 1);
    return new Date(nextVnDate - VN_OFFSET_MS).toISOString();
}

/** Sinh token 64 ký tự (chữ hoa + chữ thường + số), đảm bảo có đủ cả 3 loại. */
function generateLinkToken() {
    const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const lower = 'abcdefghijklmnopqrstuvwxyz';
    const digits = '0123456789';
    const chars = [];
    const pick = (set) => set[crypto.randomInt(0, set.length)];
    chars.push(pick(upper), pick(lower), pick(digits));
    while (chars.length < LINK_TOKEN_LENGTH) chars.push(pick(LINK_TOKEN_ALPHABET));
    // Fisher–Yates với nguồn ngẫu nhiên an toàn
    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

/** Sinh token chưa tồn tại trong DB (tối đa 10 lần thử). */
async function generateUniqueLinkToken(db) {
    for (let i = 0; i < 10; i++) {
        const token = generateLinkToken();
        const existing = await db.getWebUserByLinkToken(token);
        if (!existing) return token;
    }
    throw new Error('Không sinh được token duy nhất, thử lại sau.');
}

function sha256(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function randomId() {
    return crypto.randomUUID();
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, stored) {
    try {
        const [scheme, salt, hash] = String(stored).split('$');
        if (scheme !== 'scrypt' || !salt || !hash) return false;
        const derived = crypto.scryptSync(String(password), salt, 64);
        const expected = Buffer.from(hash, 'hex');
        return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    } catch (e) {
        return false;
    }
}

module.exports = {
    VN_OFFSET_MS,
    LINK_TOKEN_LENGTH,
    LINK_TOKEN_TTL_MS,
    vnNow,
    getTodayString,
    getWeekString,
    nextVnMidnightIso,
    generateLinkToken,
    generateUniqueLinkToken,
    sha256,
    randomId,
    hashPassword,
    verifyPassword,
};
