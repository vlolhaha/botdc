/**
 * Thông báo hệ thống: admin gửi 1 lần -> web user nhận toast/menu, bot đăng lên kênh thông báo.
 * Dùng KV để mọi instance Render cùng thấy một thông báo đang hoạt động.
 */
'use strict';
const db = require('./database');
const storage = require('./sql-store');
const push = require('./push');

const KV_KEY = 'admin_notification';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MESSAGE_LENGTH = 500;
// Notice user lưu trong DB KV (dùng chung giữa instance), tồn tại 30 ngày.
const NOTICE_NAMESPACE = 'user_notices'; // namespace cũ, giữ để migrate dữ liệu
const NOTICE_KEY_PREFIX = 'user-notice:';
const NOTICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

let discordSender = null;

/** Bot (server.js) đăng ký sender: gửi thông báo lên đúng 1 kênh thông báo. */
function setDiscordSender(fn) {
    discordSender = typeof fn === 'function' ? fn : null;
}

function normalizeMessage(value) {
    return String(value == null ? '' : value)
        .replace(/\r/g, '')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

function validateMessage(value, maxLength = MAX_MESSAGE_LENGTH) {
    const message = normalizeMessage(value);
    if (!message) {
        const err = new Error('Nội dung thông báo không được để trống.');
        err.status = 400;
        throw err;
    }
    if (message.length > maxLength) {
        const err = new Error(`Nội dung thông báo tối đa ${maxLength} ký tự.`);
        err.status = 400;
        throw err;
    }
    return message;
}

/** Gửi sang Discord qua bot (không dùng webhook). Không làm hỏng thông báo web nếu bot lỗi. */
async function sendToDiscord(message) {
    if (!discordSender) return { ok: false, error: 'Bot chưa sẵn sàng để gửi thông báo.' };
    try {
        const result = await discordSender(message);
        return { ok: true, channel: 'bot', ...(result && typeof result === 'object' ? result : {}) };
    } catch (e) {
        return { ok: false, error: String(e && e.message || e).slice(0, 300) };
    }
}

/** Lưu thông báo đang hoạt động rồi đẩy sang Discord. */
async function publish({ message, by = '', ttlMs = DEFAULT_TTL_MS } = {}) {
    const text = validateMessage(message);
    const now = Date.now();
    const lifetime = Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS);
    const notification = {
        id: `n-${now}-${Math.random().toString(36).slice(2, 8)}`,
        message: text,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + lifetime).toISOString(),
        by: String(by || ''),
    };
    await db.setKv(KV_KEY, JSON.stringify(notification));
    const discord = await sendToDiscord(text);
    // Push FCM fire-and-forget tới mọi token đang đăng ký (không chặn response).
    push.sendAdminAnnouncement({
        title: 'ASYNCTAS · Thông báo mới',
        body: text,
        data: { type: 'announcement' },
        url: '',
        tag: 'announce',
    }).catch(e => console.error('[push] announce lỗi:', e.message));
    return { notification, discord };
}

// Cache ngắn để tránh đọc KV cho mọi poll mà vẫn đồng bộ nhanh giữa instance.
const NOTICES_CACHE_MS = 10 * 1000;
let noticesCache = { at: 0, rows: [] };
let legacyMigrationPromise = null;

function parseStoredNotice(value) {
    try {
        const row = typeof value === 'string' ? JSON.parse(value) : value;
        return row && typeof row === 'object' && row.id && row.userId && row.message ? row : null;
    } catch (e) { return null; }
}

/** Chuyển notice cũ khỏi file/SQL namespace local sang KV dùng chung giữa instance. */
async function migrateLegacyNotices() {
    if (!legacyMigrationPromise) {
        legacyMigrationPromise = (async () => {
            const legacy = await storage.readJson(NOTICE_NAMESPACE, []);
            const rows = Array.isArray(legacy) ? legacy : [];
            const now = Date.now();
            const active = rows.filter(row => row && row.id && row.userId && row.message
                && (!row.expiresAt || Date.parse(row.expiresAt) > now));
            for (const row of active) {
                await db.setKv(`${NOTICE_KEY_PREFIX}${row.id}`, JSON.stringify(row));
            }
            if (rows.length) await storage.writeJson(NOTICE_NAMESPACE, []);
            return active;
        })().catch(error => {
            legacyMigrationPromise = null;
            throw error;
        });
    }
    return legacyMigrationPromise;
}

async function readNoticeRows() {
    const now = Date.now();
    if (noticesCache.at && now - noticesCache.at < NOTICES_CACHE_MS) return noticesCache.rows;
    try {
        await migrateLegacyNotices();
        const stored = await db.listKv(NOTICE_KEY_PREFIX);
        const rows = [];
        for (const item of stored || []) {
            const row = parseStoredNotice(item && item.value);
            if (!row) continue;
            if (row.expiresAt && Date.parse(row.expiresAt) <= now) {
                await db.deleteKv(item.key).catch(() => {});
                continue;
            }
            rows.push(row);
        }
        noticesCache = { at: now, rows };
    } catch (e) {
        // Kho lỗi: giữ cache cũ; không biến lỗi backend thành danh sách rỗng.
    }
    return noticesCache.rows;
}

/** Lưu 1 thông báo riêng cho user vào DB KV dùng chung giữa mọi instance. */
async function pushUserNotice(userId, message, { ttlMs = NOTICE_TTL_MS } = {}) {
    const id = String(userId || '').trim();
    if (!id) return null;
    const text = validateMessage(message);
    const entry = {
        id: `un-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        userId: id,
        message: text,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + Math.max(60 * 1000, Number(ttlMs) || NOTICE_TTL_MS)).toISOString(),
    };
    // Mỗi notice có key riêng để ghi atomically; không bị mất khi deploy/restart
    // hoặc khi request kế tiếp được xử lý bởi instance khác.
    await db.setKv(`${NOTICE_KEY_PREFIX}${entry.id}`, JSON.stringify(entry));
    noticesCache = { at: 0, rows: [] }; // lần đọc sau lấy dữ liệu mới
    return entry;
}

/** Thông báo riêng của user theo nhiều khoá (web user id / Discord id / balance key), còn hạn 7 ngày. */
async function listUserNotices(userIds) {
    const keys = new Set((Array.isArray(userIds) ? userIds : [userIds])
        .map(value => String(value || '').trim()).filter(Boolean));
    if (!keys.size) return [];
    const rows = await readNoticeRows();
    const now = Date.now();
    return (Array.isArray(rows) ? rows : [])
        .filter(row => row && keys.has(String(row.userId)) && (!row.expiresAt || Date.parse(row.expiresAt) > now))
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
}

/** Thông báo hiện tại (null nếu hết hạn/chưa có). */
async function current() {
    const raw = await db.getKv(KV_KEY);
    if (!raw) return null;
    let notification;
    try { notification = JSON.parse(raw); } catch (e) { return null; }
    if (!notification || !notification.id || !notification.message) return null;
    if (notification.expiresAt && Date.parse(notification.expiresAt) <= Date.now()) return null;
    return notification;
}

async function clear() {
    await db.setKv(KV_KEY, '');
}

module.exports = {
    pushUserNotice,
    listUserNotices,
    KV_KEY,
    DEFAULT_TTL_MS,
    NOTICE_TTL_MS,
    NOTICE_KEY_PREFIX,
    MAX_MESSAGE_LENGTH,
    setDiscordSender,
    normalizeMessage,
    validateMessage,
    sendToDiscord,
    publish,
    current,
    clear,
};
