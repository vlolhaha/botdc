/**
 * Giftcode: mã dùng 1 lần (bảng gift_codes) + event code dùng nhiều lần nhưng
 * mỗi user chỉ 1 lần, giới hạn theo thời gian hoặc số user (KV giftcode_events).
 */
'use strict';
const crypto = require('crypto');
const db = require('./database');

const EVENTS_KV = 'giftcode_events';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(prefix = 'GIFT') {
    const bytes = crypto.randomBytes(10);
    let code = '';
    for (let i = 0; i < 10; i += 1) code += CODE_CHARS[bytes[i] % CODE_CHARS.length];
    return `${prefix}-${code}`;
}

// Một lock trong process cho các thao tác đọc-sửa-ghi event trong KV.
let lock = Promise.resolve();
function withLock(fn) {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
}

/** Lỗi đọc KV được ném ra (không coi là rỗng) để không ghi đè mất event. */
async function readEvents() {
    const raw = await db.getKv(EVENTS_KV);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((entry) => entry && entry.code && Number(entry.amount) > 0) : [];
}

async function writeEvents(list) {
    // Giữ 200 event MỚI NHẤT (slice đầu sẽ mất event vừa thêm khi > 200).
    await db.setKv(EVENTS_KV, JSON.stringify((list || []).slice(-200)));
}

function eventStatus(entry, now = Date.now()) {
    const uses = entry.uses && typeof entry.uses === 'object' ? entry.uses : {};
    const used = Object.keys(uses).length;
    const maxUses = Number(entry.maxUses) || 0;
    const expiresAt = Number(entry.expiresAt) || 0;
    const expired = expiresAt > 0 && expiresAt <= now;
    const exhausted = maxUses > 0 && used >= maxUses;
    return { used, maxUses, expiresAt, expired, exhausted, active: !expired && !exhausted };
}

function publicEvent(entry, now = Date.now()) {
    return {
        code: entry.code,
        amount: Number(entry.amount) || 0,
        createdAt: entry.createdAt || null,
        createdBy: entry.createdBy || '',
        ...eventStatus(entry, now),
    };
}

async function listEvents() {
    const now = Date.now();
    return (await readEvents())
        .map((entry) => publicEvent(entry, now))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function createEvent({ code, amount, maxUses = 0, ttlMs = 0, createdBy = '' } = {}) {
    const value = Math.floor(Number(amount));
    if (!Number.isFinite(value) || value <= 0) throw new Error('Số xu phải > 0.');
    const normalized = String(code || '').trim().toUpperCase() || generateCode('EVENT');
    if (!/^[A-Z0-9_-]{3,40}$/.test(normalized)) throw new Error('Mã chỉ gồm A-Z, 0-9, _ hoặc - (3-40 ký tự).');

    return withLock(async () => {
        const list = await readEvents();
        if (list.some((entry) => String(entry.code).toUpperCase() === normalized)) throw new Error('Mã này đã tồn tại.');
        const entry = {
            code: normalized,
            amount: value,
            maxUses: Math.max(0, Math.floor(Number(maxUses) || 0)),
            expiresAt: Number(ttlMs) > 0 ? Date.now() + Math.max(60 * 1000, Number(ttlMs)) : 0,
            createdAt: Date.now(),
            createdBy: String(createdBy || ''),
            uses: {},
        };
        list.push(entry);
        await writeEvents(list);
        return publicEvent(entry);
    });
}

async function removeEvent(code) {
    const normalized = String(code || '').trim().toUpperCase();
    return withLock(async () => {
        const list = await readEvents();
        const next = list.filter((entry) => String(entry.code).toUpperCase() !== normalized);
        if (next.length === list.length) return false;
        await writeEvents(next);
        return true;
    });
}

/**
 * Đổi code: thử mã dùng 1 lần trước, rồi event code.
 * Trả { amount, kind, code } hoặc null; ném lỗi khi event hết hạn/hết lượt/đã dùng.
 */
async function redeem(userId, code) {
    const raw = String(code || '').trim();
    if (!raw) return null;

    const single = await db.redeemGiftCode(raw);
    if (single) return { amount: Number(single) || 0, kind: 'single', code: raw };

    return withLock(async () => {
        const list = await readEvents();
        const index = list.findIndex((entry) => String(entry.code).toUpperCase() === raw.toUpperCase());
        if (index === -1) return null;
        const entry = list[index];
        const status = eventStatus(entry);
        if (status.expired) throw new Error('Event giftcode đã hết hạn.');
        if (status.exhausted) throw new Error('Event giftcode đã hết lượt.');
        const key = String(userId || '');
        if (!entry.uses || typeof entry.uses !== 'object') entry.uses = {};
        if (Object.prototype.hasOwnProperty.call(entry.uses, key)) throw new Error('Bạn đã dùng event giftcode này rồi.');
        entry.uses[key] = Date.now();
        list[index] = entry;
        await writeEvents(list);
        return { amount: Number(entry.amount) || 0, kind: 'event', code: entry.code, userId: key };
    });
}

/** Trả lại code khi cộng xu thất bại sau redeem() (best-effort). */
async function restore(redeemed) {
    if (!redeemed) return false;
    if (redeemed.kind === 'single') return await db.unredeemGiftCode(redeemed.code);
    return withLock(async () => {
        const list = await readEvents();
        const index = list.findIndex((entry) => String(entry.code).toUpperCase() === String(redeemed.code).toUpperCase());
        if (index === -1) return false;
        const entry = list[index];
        // Chỉ xoá lượt của chính user này, không đụng lượt của người khác.
        if (entry.uses && redeemed.userId && Object.prototype.hasOwnProperty.call(entry.uses, redeemed.userId)) {
            delete entry.uses[redeemed.userId];
            list[index] = entry;
            await writeEvents(list);
            return true;
        }
        return false;
    });
}

module.exports = {
    EVENTS_KV,
    generateCode,
    listEvents,
    createEvent,
    removeEvent,
    redeem,
    restore,
    eventStatus,
    publicEvent,
};
