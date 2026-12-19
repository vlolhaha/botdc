/**
 * Khoá tài khoản khi bị ban/tempban - áp dụng cả web lẫn Discord.
 *
 * KV `account_bans` = { "<key>": { until: epoch|null, reason, by, at } }
 * - `until` null = vĩnh viễn; quá `until` coi như tự mở (không cần xoá tay).
 * - Key là Discord ID hoặc web user id; khi kiểm tra truyền cả hai.
 *
 * GIỚI HẠN: khoá trong 1 process; nhiều instance cần khoá DB.
 */
const db = require('./database');

const KV_KEY = 'account_bans';

let lockChain = Promise.resolve();
function withLock(fn) {
    const run = lockChain.then(fn, fn);
    lockChain = run.catch(() => {});
    return run;
}

/**
 * Đọc map khoá. Lỗi đọc KV được NÉM RA (không coi là rỗng) để caller không
 * ghi đè làm mất toàn bộ dữ liệu khoá.
 */
async function readAll() {
    const raw = await db.getKv(KV_KEY);
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        throw new Error('Dữ liệu account_bans hỏng, không ghi đè.');
    }
}

async function writeAll(map) {
    await db.setKv(KV_KEY, JSON.stringify(map || {}));
}

/** Khoá 1 key: until null/rỗng = vĩnh viễn. Trả entry đã lưu. */
async function lock(key, until = null, reason = '', by = '') {
    const id = String(key || '').trim();
    if (!id) throw new Error('Thiếu key tài khoản.');
    const untilMs = until == null ? null : Number(until);
    return await withLock(async () => {
        const map = await readAll();
        map[id] = {
            until: Number.isFinite(untilMs) && untilMs > 0 ? untilMs : null,
            reason: String(reason || '').slice(0, 300),
            by: String(by || '').slice(0, 120),
            at: Date.now(),
        };
        await writeAll(map);
        return { key: id, ...map[id] };
    });
}

/** Mở khoá 1 key; trả true nếu có entry bị xoá. */
async function unlock(key) {
    const id = String(key || '').trim();
    if (!id) return false;
    return await withLock(async () => {
        const map = await readAll();
        const existed = !!map[id];
        delete map[id];
        if (existed) await writeAll(map);
        return existed;
    });
}

const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Parse thời hạn "10m" | "2h" | "3d" | "1d12h" -> { ms, label, until }.
 * Tối đa 30 ngày; sai/0 -> null.
 */
function parseDuration(value, now = Date.now()) {
    const text = String(value || '').trim().toLowerCase();
    const match = /^(?:(\d{1,3})d)?(?:(\d{1,3})h)?(?:(\d{1,3})m)?$/.exec(text);
    if (!match || (!match[1] && !match[2] && !match[3])) return null;
    const days = Number(match[1]) || 0;
    const hours = Number(match[2]) || 0;
    const minutes = Number(match[3]) || 0;
    const ms = Math.min(MAX_DURATION_MS, ((days * 24 + hours) * 60 + minutes) * 60 * 1000);
    if (!(ms > 0)) return null;
    // Label theo ms ĐÃ CLAMP để không báo "99d" khi thực tế chỉ khoá 30 ngày.
    const totalMinutes = Math.floor(ms / 60000);
    const label = [
        Math.floor(totalMinutes / 1440) && `${Math.floor(totalMinutes / 1440)}d`,
        Math.floor((totalMinutes % 1440) / 60) && `${Math.floor((totalMinutes % 1440) / 60)}h`,
        totalMinutes % 60 && `${totalMinutes % 60}m`,
    ].filter(Boolean).join(' ') || '1m';
    return { ms, label, until: now + ms };
}

function isExpired(entry, now = Date.now()) {
    return !entry || (entry.until != null && Number(entry.until) <= now);
}

/** Còn bao lâu: Infinity nếu vĩnh viễn, 0 nếu đã hết/không khoá. */
function remainingMs(entry, now = Date.now()) {
    if (!entry || isExpired(entry, now)) return 0;
    if (entry.until == null) return Infinity;
    return Math.max(0, Number(entry.until) - now);
}

/**
 * Tìm lock đang hiệu lực trong danh sách key (web id, Discord id...).
 * Trả { key, until, reason, by, at, remainingMs } hoặc null.
 */
async function findLock(keys, now = Date.now()) {
    const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean).map(String);
    if (!list.length) return null;
    const map = await readAll();
    for (const key of list) {
        const entry = map[key];
        if (!entry || isExpired(entry, now)) continue;
        return { key, until: entry.until == null ? null : Number(entry.until), reason: String(entry.reason || ''), by: String(entry.by || ''), at: Number(entry.at) || 0, remainingMs: remainingMs(entry, now) };
    }
    return null;
}

async function isLocked(keys, now = Date.now()) {
    return !!(await findLock(keys, now));
}

/** Khoá Discord id và web user id đã liên kết (nếu có). */
async function lockIdentity(discordId, until = null, reason = '', by = '') {
    const id = String(discordId || '').trim();
    if (!id) throw new Error('Thiếu Discord ID.');
    await lock(id, until, reason, by);
    try {
        const webUser = await db.getWebUserByDiscordId(id);
        if (webUser) await lock(webUser.id, until, reason, by);
    } catch (e) { /* lỗi DB: vẫn khoá Discord id */ }
}

/** Mở khoá Discord id và web user id đã liên kết (nếu có). */
async function unlockIdentity(discordId) {
    const id = String(discordId || '').trim();
    if (!id) return false;
    let removed = await unlock(id);
    try {
        const webUser = await db.getWebUserByDiscordId(id);
        if (webUser && await unlock(webUser.id)) removed = true;
    } catch (e) { /* lỗi DB: vẫn đã mở khoá Discord id */ }
    return removed;
}

/** Lock của 1 Discord id (tự tra thêm web user id đã liên kết). */
async function findLockForDiscord(discordId) {
    const keys = [String(discordId || '')];
    try {
        const webUser = await db.getWebUserByDiscordId(String(discordId));
        if (webUser) keys.push(String(webUser.id));
    } catch (e) { /* lỗi DB: vẫn kiểm tra Discord id */ }
    return await findLock(keys);
}

/** Danh sách entry còn hiệu lực cho admin xem. */
async function listActive(now = Date.now()) {
    const map = await readAll();
    return Object.entries(map)
        .filter(([, entry]) => entry && !isExpired(entry, now))
        .map(([key, entry]) => ({
            key,
            until: entry.until == null ? null : Number(entry.until),
            reason: String(entry.reason || ''),
            by: String(entry.by || ''),
            at: Number(entry.at) || 0,
            remainingMs: remainingMs(entry, now),
        }))
        .sort((a, b) => b.at - a.at);
}

module.exports = {
    KV_KEY,
    lock,
    unlock,
    isLocked,
    findLock,
    findLockForDiscord,
    lockIdentity,
    unlockIdentity,
    remainingMs,
    isExpired,
    parseDuration,
    MAX_DURATION_MS,
    listActive,
};
