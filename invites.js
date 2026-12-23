/**
 * Acap/Meows Invite — mã mời lưu trong SQL store, hoa hồng nạp 5%, BXH và bonus vượt link.
 * - Mỗi user có đúng 1 code; code có dạng MW-XXXXXXXX và link /?invite=CODE.
 * - 1 account chỉ bind 1 code, không bind lại.
 * - Cùng IP + browser fingerprint chỉ được gắn với 1 inviter: các bind sau counted=false.
 * - Invite chỉ tính vào BXH/bonus sau 24h kể từ lúc nhập code (không cần online liên tục).
 */
'use strict';
const crypto = require('crypto');
const db = require('./database');
const storage = require('./sql-store');

const CODE_KIND = 'invites';
const BIND_KIND = 'invite_bindings';
const LEDGER_KIND = 'invite_commissions';
const COMMISSION_RATE = 0.05;
const BONUS_RATE = 0.05;
const BONUS_MIN_INVITES = 15;
const COUNT_AFTER_MS = 24 * 60 * 60 * 1000;
const CODE_PREFIX = 'MW-';

function sha(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function balanceKey(user) {
    if (!user) return '';
    return user.discord_id ? String(user.discord_id) : `web_${user.id}`;
}

function baseUrl() {
    return String(process.env.RENDER_DOMAIN || 'https://meows.vn').replace(/\/$/, '');
}

function userKeyOf(row) {
    return String(row && (row.userKey || row.user_key || row.inviterKey || row.inviter_id) || '');
}

async function allCodes() {
    const rows = await storage.readJson(CODE_KIND, []);
    return Array.isArray(rows) ? rows : [];
}

async function allBindings() {
    const rows = await storage.readJson(BIND_KIND, []);
    return Array.isArray(rows) ? rows : [];
}

async function allLedger() {
    const rows = await storage.readJson(LEDGER_KIND, []);
    return Array.isArray(rows) ? rows : [];
}

function newCode() {
    // Bỏ ký tự dễ nhầm (I/O/0/1) để người dùng dễ đọc khi copy tay.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = CODE_PREFIX;
    for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(0, alphabet.length)];
    return code;
}

/** Lấy (hoặc tạo) code của 1 user. Code lưu ở SQL store, KV chỉ làm cache tra cứu nhanh. */
async function ensureCode(user) {
    if (!user || !user.id) return null;
    const key = balanceKey(user);
    const cacheKey = `invite_code:${user.id}`;
    const cached = await db.getKv(cacheKey);
    if (cached) return parseCode(cached);

    const codes = await allCodes();
    let row = codes.find(c => String(c.userId || c.user_id) === String(user.id) || (key && String(c.userKey) === key));
    if (!row) {
        let code = newCode();
        while (codes.some(c => String(c.code).toUpperCase() === code)) code = newCode();
        row = {
            code,
            userId: String(user.id),
            userKey: key,
            username: String(user.username || ''),
            createdAt: new Date().toISOString(),
        };
        await storage.appendJson(CODE_KIND, row);
    }
    await db.setKv(cacheKey, JSON.stringify(row));
    await db.setKv(`invite_lookup:${row.code}`, JSON.stringify(row));
    return parseCode(row);
}

function parseCode(row) {
    if (!row) return null;
    try {
        return typeof row === 'string' ? JSON.parse(row) : row;
    } catch (e) {
        return null;
    }
}

async function resolveCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return null;
    const cached = await db.getKv(`invite_lookup:${clean}`);
    if (cached) return parseCode(cached);
    const row = (await allCodes()).find(c => String(c.code).toUpperCase() === clean);
    if (row) await db.setKv(`invite_lookup:${clean}`, JSON.stringify(row));
    return row || null;
}

/** Thông tin code/link của user hiện tại, kèm số invite đã đủ 24h. */
async function infoFor(user) {
    const codeRow = await ensureCode(user);
    const key = balanceKey(user);
    const count = await activeCount(key);
    const mine = (await allBindings()).find(b => String(b.inviteeKey) === key || String(b.inviteeId) === String(user.id));
    return {
        code: codeRow ? codeRow.code : '',
        link: codeRow ? `${baseUrl()}/?invite=${encodeURIComponent(codeRow.code)}` : '',
        count,
        bonusActive: count > BONUS_MIN_INVITES,
        bonusRate: count > BONUS_MIN_INVITES ? BONUS_RATE : 0,
        threshold: BONUS_MIN_INVITES + 1,
        commissionRate: COMMISSION_RATE,
        bound: !!mine,
        boundCode: mine ? String(mine.code || '') : '',
        counted: mine ? mine.counted !== false : null,
        boundAt: mine ? mine.boundAt : null,
        eligibleAt: mine ? mine.eligibleAt : null,
    };
}

/**
 * Đăng ký dùng mã mời. Trả lỗi bằng Error có .status để route trả HTTP code.
 * counted=false khi IP+fingerprint đã từng dùng invite trước đó.
 */
async function bindInvite({ invitee, code, ip = '', fingerprint = '', deviceId = '' } = {}) {
    if (!invitee || !invitee.id) throw httpError(401, 'Cần đăng nhập.');
    const row = await resolveCode(code);
    if (!row) throw httpError(400, 'Mã invite không tồn tại.');

    const inviteeKey = balanceKey(invitee);
    if (String(row.userId) === String(invitee.id) || (inviteeKey && String(row.userKey) === inviteeKey)) {
        throw httpError(400, 'Không thể tự mời chính mình.');
    }

    const bindings = await allBindings();
    if (bindings.some(b => String(b.inviteeId) === String(invitee.id))) {
        throw httpError(409, 'Tài khoản này đã dùng một mã invite. Mỗi tài khoản chỉ nhập 1 mã.');
    }

    const ipHash = sha(ip || 'unknown');
    // IP + browser fingerprint là cặp duy nhất; deviceId không được tính vào cặp này.
    const fpHash = sha(fingerprint || 'unknown');
    const seen = bindings.some(b => String(b.ipHash) === ipHash && String(b.fingerprintHash) === fpHash);
    const now = Date.now();
    const binding = {
        id: `inv-${now}-${crypto.randomBytes(4).toString('hex')}`,
        code: String(row.code),
        inviterId: String(row.userId),
        inviterKey: String(row.userKey || ''),
        inviterName: String(row.username || ''),
        inviteeId: String(invitee.id),
        inviteeKey,
        inviteeName: String(invitee.username || ''),
        ipHash,
        fingerprintHash: fpHash,
        counted: !seen,
        reason: seen ? 'duplicate_ip_fingerprint' : '',
        boundAt: new Date(now).toISOString(),
        eligibleAt: new Date(now + COUNT_AFTER_MS).toISOString(),
        createdAt: new Date(now).toISOString(),
    };
    await storage.appendJson(BIND_KIND, binding);
    return binding;
}

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
}

/** Số invite hợp lệ (đã bind đúng规则 và đã quá 24h). */
async function activeCount(inviterKey) {
    if (!inviterKey) return 0;
    const now = Date.now();
    const bindings = await allBindings();
    return bindings.filter(b =>
        b.counted !== false &&
        String(b.inviterKey || '') === String(inviterKey) &&
        now - Date.parse(b.boundAt || b.createdAt || 0) >= COUNT_AFTER_MS).length;
}

/** BXH invite: trả row dạng { user_id, value } để web.decorate() dùng chung. */
async function leaderboard(limit = 10) {
    const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const now = Date.now();
    const sums = new Map();
    for (const b of await allBindings()) {
        if (b.counted === false) continue;
        if (now - Date.parse(b.boundAt || b.createdAt || 0) < COUNT_AFTER_MS) continue;
        const key = String(b.inviterKey || '');
        if (!key) continue;
        sums.set(key, (sums.get(key) || 0) + 1);
    }
    return [...sums.entries()]
        .map(([user_id, value]) => ({ user_id, value }))
        .sort((a, b) => b.value - a.value || a.user_id.localeCompare(b.user_id))
        .slice(0, n);
}

/** Cộng hoa hồng 5% cho inviter khi invitee nạp thành công. Idempotent theo sourceId. */
/**
 * Hàng đợi theo sourceId: check ledger + append + cộng xu chạy tuần tự trong process.
 * GIỚI HẠN: nhiều instance vẫn cần khoá/unique index ở nơi lưu ledger.
 */
const commissionLocks = new Map();
function withCommissionLock(marker, fn) {
    const name = String(marker);
    const previous = commissionLocks.get(name) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    commissionLocks.set(name, tail);
    return run.finally(() => {
        if (commissionLocks.get(name) === tail) commissionLocks.delete(name);
    });
}

async function creditCommission({ sourceId, inviteeKey, coins } = {}) {
    const result = { commission: 0, inviterKey: '' };
    const marker = String(sourceId || '');
    if (!marker || !inviteeKey || !(Number(coins) > 0)) return result;

    // Serialize theo sourceId: 2 lần gọi đồng thời không cùng qua bước check ledger.
    return await withCommissionLock(marker, async () => {
        const ledger = await allLedger();
        if (ledger.some(row => String(row.sourceId) === marker)) return result;

        const binding = (await allBindings()).find(b => String(b.inviteeKey) === String(inviteeKey));
        // Hoa hồng chỉ áp dụng cho invite đã hợp lệ (đã quá 24h kể từ lúc nhập mã).
        if (!binding || binding.counted === false || !binding.inviterKey ||
            Date.now() - Date.parse(binding.boundAt || binding.createdAt || 0) < COUNT_AFTER_MS) return result;
        const commission = Math.floor(Number(coins) * COMMISSION_RATE);
        if (commission < 1) return result;

        // Ghi ledger trước để webhook replay không cộng lại lần 2.
        await storage.appendJson(LEDGER_KIND, {
            sourceId: marker,
            bindingId: binding.id,
            inviterKey: binding.inviterKey,
            inviteeKey: String(inviteeKey),
            coins: Number(coins),
            commission,
            createdAt: new Date().toISOString(),
        });
        await db.updateCoins(binding.inviterKey, commission);
        result.commission = commission;
        result.inviterKey = binding.inviterKey;
        return result;
    });
}

/** Reward vượt link sau bonus +5% nếu user đã mời >15 người hợp lệ. */
async function linkRewardFor(userKey, baseReward) {
    const base = Math.max(0, Number(baseReward) || 0);
    const count = await activeCount(String(userKey || ''));
    const bonus = count > BONUS_MIN_INVITES ? Math.floor(base * BONUS_RATE) : 0;
    return { reward: base + bonus, base, bonus, count, rate: bonus ? BONUS_RATE : 0 };
}

module.exports = {
    CODE_KIND, BIND_KIND, LEDGER_KIND,
    COMMISSION_RATE, BONUS_RATE, BONUS_MIN_INVITES, COUNT_AFTER_MS,
    balanceKey, ensureCode, resolveCode, infoFor, bindInvite,
    activeCount, leaderboard, creditCommission, linkRewardFor,
};
