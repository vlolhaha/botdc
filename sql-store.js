/**
 * Kho lưu trữ SQL (PostgreSQL / TiDB Cloud) thay cho GitHub Gist.
 *
 * - Có DATABASE_URL  -> dùng PostgreSQL, schema ở migrations/001_gist_to_postgres.sql.
 * - Không có         -> fallback file JSON cục bộ trong ./data (dev/test), giữ nguyên
 *                       tên file cũ gist-*.json để không phá dữ liệu dev sẵn có.
 *
 * API tương đương gist-store cũ (readJson/writeJson/appendJson/pruneOld + helper
 * chat/order/link/cloud-status) để call site đổi rất ít. Không log DSN/mật khẩu.
 *
 * Nguyên tắc lỗi: khi đã có DATABASE_URL thì KHÔNG âm thầm fallback ghi file local
 * (sẽ chia dữ liệu thành 2 nơi); lỗi SQL được ném ra cho caller xử lý.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./database');

const SCHEMA_PATH = path.join(__dirname, 'migrations', '001_gist_to_postgres.sql');
const ENTRY_TABLE = 'store_entries';

const KINDS = {
    // Giữ lịch sử chat cloud 30 ngày; khi prune vẫn giữ tin mới nhất / hội thoại làm mốc.
    chat: { field: 'messages', days: 30, local: 'gist-chat.json' },
    orders: { field: 'orders', days: 7, local: 'gist-orders.json' },
    links: { field: 'links', days: 7, local: 'gist-links.json' },
    // Trạng thái VMOS + VSPhone do job nền ghi mỗi 5 phút; web/bot chỉ đọc làm fallback.
    cloudstatus: { field: 'items', days: null, local: 'gist-cloud-status.json', doc: true },
};
const ALIASES = {
    chat: 'chat', message: 'chat', messages: 'chat',
    order: 'orders', orders: 'orders', history: 'orders', order_history: 'orders',
    link: 'links', links: 'links', link_stats: 'links', weekly: 'links',
};

// ==================== KẾT NỐI ====================

let pool = null;
let poolUrl = '';
let schemaPromise = null;

function databaseUrl() {
    return (process.env.DATABASE_URL || '').trim();
}

function useSql() {
    return databaseUrl().length > 0;
}

function mode() {
    return useSql() ? 'postgres' : 'local';
}

/** Che DSN/mật khẩu trước khi đưa vào log hoặc message lỗi. */
function maskSecrets(text) {
    let out = String(text == null ? '' : text);
    const url = databaseUrl();
    if (!url) return out;
    out = out.split(url).join('[DATABASE_URL]');
    try {
        const password = decodeURIComponent(new URL(url).password || '');
        if (password) out = out.split(password).join('***');
    } catch (e) { /* URL lạ: chỉ che nguyên chuỗi ở trên */ }
    return out;
}

function sqlError(error) {
    const err = new Error(maskSecrets(error && error.message));
    err.code = error && error.code;
    return err;
}

function isLocalHost(host) {
    return !host || ['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(host);
}

/** Cấu hình TLS: local thì tắt, TiDB Cloud mặc định bật (verify đầy đủ nếu có CA). */
function sslOptions(url) {
    if (process.env.PGSSL === 'off') return false;
    if (/(?:^|[?&])sslmode=disable(?:&|$)/.test(url)) return false;
    if (/(?:^|[?&])sslmode=/.test(url)) return undefined; // để pg-connection-string tự đọc
    let host = '';
    try { host = new URL(url).hostname; } catch (e) { /* giữ rỗng */ }
    if (isLocalHost(host)) return false;
    return { rejectUnauthorized: String(process.env.PGSSL_REJECT_UNAUTHORIZED || '').toLowerCase() === 'true' };
}

/** Chặn chạy test với DATABASE_URL không phải Postgres local (tránh ghi nhầm DB thật). */
function assertSafeDatabaseTarget(url) {
    if (String(process.env.NODE_ENV || '') !== 'test') return;
    if (String(process.env.SQL_STORE_ALLOW_REMOTE_TEST || '') === '1') return;
    let host = '';
    try { host = new URL(url).hostname; } catch (e) { /* coi như không an toàn */ }
    if (!isLocalHost(host)) {
        throw new Error('Từ chối chạy test với DATABASE_URL không phải Postgres local. '
            + 'Đặt SQL_STORE_ALLOW_REMOTE_TEST=1 nếu thật sự muốn.');
    }
}

function getPool() {
    const url = databaseUrl();
    if (!url) return null;
    assertSafeDatabaseTarget(url);
    if (!pool || poolUrl !== url) {
        const { Pool } = require('pg');
        if (pool) pool.end().catch(() => {});
        pool = new Pool({
            connectionString: url,
            ssl: sslOptions(url),
            max: Math.max(1, parseInt(process.env.PG_POOL_MAX, 10) || 5),
            connectionTimeoutMillis: Math.max(1000, parseInt(process.env.PG_CONNECT_TIMEOUT_MS, 10) || 10000),
            idleTimeoutMillis: 30000,
            // Cho process test/script thoát khi pool rảnh thay vì chờ 30s.
            allowExitOnIdle: true,
            application_name: 'asynctas',
        });
        pool.on('error', err => {
            console.error('[sql-store] lỗi kết nối rảnh:', maskSecrets(err && err.message));
        });
        poolUrl = url;
    }
    return pool;
}

/** Đọc và chạy toàn bộ schema idempotent. Dùng cho script migration/deploy tay. */
async function applySchema() {
    if (!useSql()) throw new Error('Chưa cấu hình DATABASE_URL.');
    const ddl = fs.readFileSync(SCHEMA_PATH, 'utf8');
    try {
        await getPool().query(ddl);
    } catch (e) {
        throw sqlError(e);
    }
}

/** Tự chạy schema 1 lần/process (SQL_STORE_AUTO_MIGRATE=off để tắt). */
function ensureSchema() {
    if (!useSql()) return Promise.resolve();
    if (String(process.env.SQL_STORE_AUTO_MIGRATE || '').toLowerCase() === 'off') return Promise.resolve();
    if (!schemaPromise) {
        schemaPromise = applySchema().catch(err => {
            schemaPromise = null;
            throw err;
        });
    }
    return schemaPromise;
}

function slowThresholdMs() {
    const n = parseInt(process.env.SQL_STORE_SLOW_MS, 10);
    return Number.isFinite(n) && n >= 0 ? n : 2000;
}

async function query(text, params) {
    await ensureSchema();
    const started = Date.now();
    try {
        const res = await getPool().query(text, params);
        const ms = Date.now() - started;
        if (ms >= slowThresholdMs()) console.warn(`[sql-store] truy vấn chậm ${ms}ms`);
        return res;
    } catch (e) {
        console.error(`[sql-store] truy vấn lỗi sau ${Date.now() - started}ms:`, maskSecrets(e && e.message));
        throw sqlError(e);
    }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Transaction nhỏ, rõ biên. Retry khi Postgres báo serialization/deadlock
 * (40001/40P01) vì lúc đó transaction chắc chắn đã rollback, không nhân đôi dữ liệu.
 */
async function withTransaction(fn, { retries = 2 } = {}) {
    await ensureSchema();
    const poolRef = getPool();
    for (let attempt = 0; ; attempt++) {
        const client = await poolRef.connect();
        try {
            await client.query('BEGIN');
            const result = await fn(client);
            await client.query('COMMIT');
            return result;
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            const transient = e && (e.code === '40001' || e.code === '40P01');
            if (transient && attempt < retries) {
                await sleep(50 * (attempt + 1));
                continue;
            }
            throw sqlError(e);
        } finally {
            client.release();
        }
    }
}

/** Khoá tuần tự theo namespace giữa nhiều process (thay cho lock trong 1 process). */
async function lockNamespace(client, namespace) {
    await client.query(
        'INSERT INTO store_locks (namespace) VALUES ($1) ON CONFLICT (namespace) DO NOTHING',
        [namespace],
    );
    await client.query('SELECT 1 FROM store_locks WHERE namespace = $1 FOR UPDATE', [namespace]);
}

/** Đóng pool (test/script). */
async function close() {
    if (!pool) return;
    const current = pool;
    pool = null;
    poolUrl = '';
    schemaPromise = null;
    await current.end().catch(() => {});
}

async function diagnose() {
    if (!useSql()) return { mode: 'local', ok: true };
    const res = await query('SELECT 1 AS ok');
    return { mode: 'postgres', ok: Number(res.rows[0] && res.rows[0].ok) === 1 };
}

// ==================== CẤU HÌNH / FALLBACK FILE LOCAL ====================

function kindFor(namespace) {
    const key = String(namespace || 'chat').toLowerCase();
    return ALIASES[key] || key;
}

function config(kind) {
    return KINDS[kind] || {
        field: 'items',
        days: null,
        local: `gist-${kind}.json`,
    };
}

function empty(kind) {
    return { [config(kind).field]: [] };
}

function dataDir() {
    return process.env.MARKETPLACE_DATA_DIR || path.join(__dirname, 'data');
}

function localPath(kind) {
    return path.join(dataDir(), config(kind).local);
}

function readLocal(kind) {
    try {
        const raw = fs.readFileSync(localPath(kind), 'utf8');
        return normalize(kind, JSON.parse(raw || '{}'));
    } catch (e) {
        return empty(kind);
    }
}

function writeLocal(kind, data) {
    try {
        fs.mkdirSync(dataDir(), { recursive: true });
        const target = localPath(kind);
        const tmp = `${target}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
        fs.renameSync(tmp, target);
    } catch (e) {
        console.error(`[sql-store] không ghi được file local ${kind}:`, e.message);
    }
}

function normalize(kind, data) {
    const field = config(kind).field;
    const rows = data && Array.isArray(data[field]) ? data[field] : [];
    return { ...(data && typeof data === 'object' ? data : {}), [field]: rows };
}

// ==================== HÀNG ĐỢI THEO NAMESPACE (fallback local) ====================
// Với SQL, khoá thật nằm ở DB (store_locks); hàng đợi này vẫn giữ để
// fallback file local và để giảm tranh chấp trong cùng process.
const queues = {};

function withLock(kind, fn) {
    const prev = queues[kind] || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    queues[kind] = next.catch(() => {});
    return next;
}

function timestamp(row) {
    const t = Date.parse(row && row.createdAt);
    return Number.isFinite(t) ? t : 0;
}

function toDate(value) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? new Date(t) : null;
}

function pruneRows(kind, rows) {
    const days = config(kind).days;
    if (!days) return rows;
    const keepMs = days * 24 * 60 * 60 * 1000;
    const now = Date.now();
    return rows.filter(row => {
        const t = timestamp(row);
        return !t || now - t <= keepMs;
    });
}

// ==================== ĐỌC / GHI CHUNG ====================

async function insertEntry(client, namespace, row) {
    await client.query(
        'INSERT INTO store_entries (namespace, data, created_at, expires_at) VALUES ($1, $2::jsonb, $3, $4)',
        [namespace, JSON.stringify(row === undefined ? null : row), toDate(row && row.createdAt), toDate(row && row.expiresAt)],
    );
}

async function read(kind) {
    const cfg = config(kind);
    if (useSql()) {
        if (cfg.doc) {
            const res = await query('SELECT doc FROM store_docs WHERE namespace = $1', [kind]);
            return res.rows[0] ? res.rows[0].doc : empty(kind);
        }
        const res = await query('SELECT data FROM store_entries WHERE namespace = $1 ORDER BY id ASC', [kind]);
        if (!res.rows.length) return empty(kind);
        return normalize(kind, { [cfg.field]: res.rows.map(r => r.data) });
    }
    return readLocal(kind);
}

async function write(kind, data) {
    const cfg = config(kind);
    const payload = normalize(kind, data);
    if (useSql()) {
        if (cfg.doc) {
            await query(
                `INSERT INTO store_docs (namespace, doc) VALUES ($1, $2::jsonb)
                 ON CONFLICT (namespace) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
                [kind, JSON.stringify(payload)],
            );
            return payload;
        }
        await withTransaction(async client => {
            await lockNamespace(client, kind);
            await client.query('DELETE FROM store_entries WHERE namespace = $1', [kind]);
            for (const row of payload[cfg.field] || []) await insertEntry(client, kind, row);
        });
        return payload;
    }
    writeLocal(kind, payload);
    return payload;
}

/** Đọc mảng dữ liệu của namespace ('chat' | 'orders' | tuỳ ý). */
async function readJson(namespace, fallback = []) {
    const kind = kindFor(namespace);
    const data = normalize(kind, await read(kind));
    const field = config(kind).field;
    return Array.isArray(data[field]) ? data[field] : fallback;
}

/** Ghi đè nội dung namespace. Mảng được lưu vào field chính của namespace. */
async function writeJson(namespace, value) {
    const kind = kindFor(namespace);
    if (config(kind).doc) throw new Error(`writeJson không hỗ trợ namespace dạng tài liệu: ${kind}`);
    const field = config(kind).field;
    const payload = Array.isArray(value)
        ? { [field]: value }
        : normalize(kind, value && typeof value === 'object' ? value : { [field]: [value] });
    await write(kind, payload);
    return value;
}

/**
 * Thêm 1 phần tử vào namespace; maxItems (nếu có) giữ N phần tử cuối.
 * Dòng đã hết hạn (expiresAt < bây giờ) bị bỏ trước khi thêm để không chiếm chỗ.
 */
async function appendJson(namespace, entry, maxItems = 0) {
    const kind = kindFor(namespace);
    if (config(kind).doc) throw new Error(`appendJson không hỗ trợ namespace dạng tài liệu: ${kind}`);
    const parsedCap = parseInt(maxItems, 10);
    const cap = Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : 0;

    return await withLock(kind, async () => {
        if (useSql()) {
            return await withTransaction(async client => {
                await lockNamespace(client, kind);
                await client.query(
                    'DELETE FROM store_entries WHERE namespace = $1 AND expires_at IS NOT NULL AND expires_at <= now()',
                    [kind],
                );
                await insertEntry(client, kind, entry);
                if (cap) {
                    await client.query(
                        `DELETE FROM store_entries
                         WHERE namespace = $1 AND id NOT IN (
                             SELECT id FROM store_entries WHERE namespace = $1 ORDER BY id DESC LIMIT $2
                         )`,
                        [kind, cap],
                    );
                }
                return entry;
            });
        }

        const field = config(kind).field;
        const data = normalize(kind, readLocal(kind));
        const rows = Array.isArray(data[field]) ? data[field] : [];
        const now = Date.now();
        const alive = rows.filter(row => {
            const expiresAt = Date.parse(row && row.expiresAt);
            return !Number.isFinite(expiresAt) || expiresAt > now;
        });
        alive.push(entry);
        data[field] = cap ? alive.slice(-cap) : alive;
        writeLocal(kind, data);
        return entry;
    });
}

/** Xoá phần tử cũ hơn `days`, trả về mảng còn lại. */
async function pruneOld(namespace, dateField = 'createdAt', days = 7) {
    const kind = kindFor(namespace);
    const fieldName = String(dateField || 'createdAt');
    const cutoffMs = Date.now() - Math.max(0, Number(days) || 0) * 86400000;

    return await withLock(kind, async () => {
        if (useSql()) {
            await withTransaction(async client => {
                await lockNamespace(client, kind);
                if (fieldName === 'createdAt') {
                    // created_at được tách sẵn khi ghi; dòng thiếu/ngày sai có created_at NULL nên được giữ.
                    await client.query(
                        'DELETE FROM store_entries WHERE namespace = $1 AND created_at IS NOT NULL AND created_at < $2',
                        [kind, new Date(cutoffMs)],
                    );
                } else {
                    // Field bất kỳ: lọc trong JS để không cast ngày sai trong SQL và không abort transaction.
                    const rows = await client.query(
                        'SELECT id, data FROM store_entries WHERE namespace = $1 ORDER BY id ASC',
                        [kind],
                    );
                    const ids = rows.rows.filter(r => {
                        const t = Date.parse(r.data && r.data[fieldName]);
                        return Number.isFinite(t) && t < cutoffMs;
                    }).map(r => r.id);
                    if (ids.length) {
                        await client.query('DELETE FROM store_entries WHERE id = ANY($1::bigint[])', [ids]);
                    }
                }
            });
            return await readJson(namespace, []);
        }

        const field = config(kind).field;
        const data = normalize(kind, readLocal(kind));
        const val = row => {
            const t = Date.parse(row && row[fieldName]);
            return Number.isFinite(t) ? t : 0;
        };
        data[field] = (Array.isArray(data[field]) ? data[field] : []).filter(row => !val(row) || val(row) >= cutoffMs);
        writeLocal(kind, data);
        return data[field];
    });
}

// ==================== CHAT ====================
/**
 * Đọc chat từ cloud. Cloud giữ 30 ngày + 1 tin mới nhất / hội thoại (pruneChat);
 * không lọc thêm theo ngày ở đây để giữ được "tin mới nhất" neo hội thoại.
 * Tin cũ hơn được lưu phía client (localStorage).
 */
/**
 * Khi chưa có DATABASE_URL nhưng Supabase REST đã bật, chat lưu vào bảng
 * chat_messages để không mất khi redeploy (đĩa Render tạm).
 */
function chatUsesDb() {
    return !useSql() && typeof db.isRemote === 'function' && db.isRemote()
        && typeof db.listChatMessages === 'function';
}

// Cache ngắn hạn để contacts + conversation + unread count trong cùng 1 lần poll
// không đọc lại toàn bộ bảng chat 3-4 lần. Invalidate ngay khi ghi tin mới.
const CHAT_READ_CACHE_MS = 2000;
let chatReadCache = null;

function invalidateChatCache() { chatReadCache = null; }

async function listMessages() {
    const now = Date.now();
    if (chatReadCache && now - chatReadCache.at < CHAT_READ_CACHE_MS) return chatReadCache.rows;
    let rows;
    if (chatUsesDb()) {
        try {
            const dbRows = await db.listChatMessages();
            rows = (dbRows || []).filter(Boolean);
        } catch (e) {
            console.error('[chat] đọc Supabase lỗi, fallback local:', e.message);
        }
    }
    if (!rows) {
        const data = await read('chat');
        rows = (data.messages || []).filter(Boolean);
    }
    rows = rows.slice().sort((a, b) => timestamp(a) - timestamp(b));
    chatReadCache = { at: now, rows };
    return rows;
}

async function listConversation(meId, partnerId) {
    const me = String(meId);
    const partner = String(partnerId);
    return (await listMessages()).filter(m =>
        (String(m.from) === me && String(m.to) === partner) ||
        (String(m.from) === partner && String(m.to) === me));
}

// Attachment chat: chỉ metadata + dữ liệu base64 (không có binary thô ngoài SQL).
// Giới hạn 1MB (raw bytes) để không phình DB.
const CHAT_ATTACHMENT_MAX_BYTES = 1024 * 1024;
const CHAT_ATTACHMENT_MIME = /^(image\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|video\/mp4|video\/webm|application\/pdf|text\/plain|application\/zip|application\/x-zip-compressed|application\/octet-stream)$/i;

function sanitizeAttachment(att) {
    if (!att || typeof att !== 'object') return null;
    const name = String(att.name || 'file').slice(0, 120).replace(/[\r\n\t]/g, ' ').trim() || 'file';
    const mime = String(att.mime || att.type || 'application/octet-stream').slice(0, 120).trim().toLowerCase();
    if (!CHAT_ATTACHMENT_MIME.test(mime)) return null;
    const data = String(att.data || '').replace(/\s+/g, '');
    // base64 chuẩn (có thể có padding)
    if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) return null;
    const size = Buffer.byteLength(data, 'base64');
    if (!Number.isFinite(size) || size <= 0 || size > CHAT_ATTACHMENT_MAX_BYTES) return null;
    return { name, mime, size, data };
}

async function addMessage(message) {
    const row = {
        id: message.id,
        from: String(message.from),
        to: String(message.to),
        content: String(message.content || ''),
        createdAt: message.createdAt || new Date().toISOString(),
    };
    const att = sanitizeAttachment(message.attachment);
    if (att) row.attachment = att;
    if (chatUsesDb()) {
        try {
            await db.addChatMessage(row);
            invalidateChatCache();
            await pruneChat(config('chat').days);
            return row;
        } catch (e) {
            console.error('[chat] ghi Supabase lỗi, fallback local:', e.message);
        }
    }
    const writePromise = appendJson('chat', row, 0);
    invalidateChatCache();
    await writePromise;
    await pruneChat(config('chat').days);
    return row;
}

/**
 * Xoá tin > N ngày khỏi cloud, NHƯNG giữ lại 1 tin mới nhất của mỗi hội thoại
 * (để danh bạ vẫn có mốc). Tin cũ được client lưu riêng.
 */
async function pruneChat(days = 7) {
    const cutoffMs = Date.now() - (Number(days) || 7) * 86400000;
    if (chatUsesDb()) {
        try {
            const rows = await db.listChatMessages(5000);
            const latestByPair = new Map();
            for (const m of rows) {
                const a = String(m.from || '');
                const b = String(m.to || '');
                const pair = a < b ? `${a}\t${b}` : `${b}\t${a}`;
                const t = Date.parse(m.createdAt) || 0;
                const prev = latestByPair.get(pair);
                if (!prev || t >= prev.t) latestByPair.set(pair, { id: m.id, t });
            }
            const keepIds = new Set([...latestByPair.values()].map(v => v.id));
            const ids = rows.filter(m => {
                if (keepIds.has(m.id)) return false;
                const t = Date.parse(m.createdAt) || 0;
                return t > 0 && t < cutoffMs;
            }).map(m => m.id);
            if (ids.length) await db.deleteChatMessages(ids);
        } catch (e) {
            console.error('[chat] prune Supabase lỗi:', e.message);
        }
        return;
    }
    if (useSql()) {
        await withTransaction(async client => {
            await lockNamespace(client, 'chat');
            const rows = await client.query(
                'SELECT id, data, created_at FROM store_entries WHERE namespace = $1 ORDER BY id ASC',
                ['chat'],
            );
            // id tin mới nhất mỗi cặp hội thoại
            const latestByPair = new Map();
            for (const r of rows.rows) {
                const m = r.data || {};
                const a = String(m.from || '');
                const b = String(m.to || '');
                const pair = a < b ? `${a}\t${b}` : `${b}\t${a}`;
                const t = Date.parse(m.createdAt) || (r.created_at ? r.created_at.getTime() : 0) || 0;
                const prev = latestByPair.get(pair);
                if (!prev || t >= prev.t) latestByPair.set(pair, { id: r.id, t });
            }
            const keepIds = new Set([...latestByPair.values()].map(v => v.id));
            const ids = rows.rows.filter(r => {
                if (keepIds.has(r.id)) return false;
                const t = Date.parse((r.data && r.data.createdAt)) || (r.created_at ? r.created_at.getTime() : 0);
                return Number.isFinite(t) && t > 0 && t < cutoffMs;
            }).map(r => r.id);
            if (ids.length) {
                await client.query('DELETE FROM store_entries WHERE id = ANY($1::bigint[])', [ids]);
            }
        });
        return;
    }
    const data = normalize('chat', readLocal('chat'));
    const rows = Array.isArray(data.messages) ? data.messages : [];
    const latestByPair = new Map();
    for (const m of rows) {
        const a = String(m.from || '');
        const b = String(m.to || '');
        const pair = a < b ? `${a}\t${b}` : `${b}\t${a}`;
        const t = Date.parse(m.createdAt) || 0;
        const prev = latestByPair.get(pair);
        if (!prev || t >= prev.t) latestByPair.set(pair, { id: m.id, t });
    }
    const keepIds = new Set([...latestByPair.values()].map(v => v.id));
    data.messages = rows.filter(m => {
        if (keepIds.has(m.id)) return true;
        const t = Date.parse(m.createdAt) || 0;
        return !t || t >= cutoffMs;
    });
    writeLocal('chat', data);
}

/**
 * Số tin chưa đọc của partner: tin partner gửi SAU mốc đã đọc (hoặc sau lần
 * user reply cuối, tuỳ mốc nào mới hơn). Hàm thuần để test được.
 */
function unreadFromMessages(messages, me, partner, lastReadAt = 0) {
    let lastSent = 0;
    for (const m of messages) {
        if (String(m.from) === me && String(m.to) === partner) lastSent = Math.max(lastSent, timestamp(m));
    }
    const until = Math.max(lastSent, Number(lastReadAt) || 0);
    return messages.filter(m =>
        String(m.from) === partner && String(m.to) === me && timestamp(m) > until).length;
}

/** Mốc đã đọc của user cho từng hội thoại (KV), 0 nếu chưa đọc. */
function readMarkerKey(userId, partnerId) {
    return `chat_read:${String(userId)}:${String(partnerId)}`;
}

async function getLastReadAt(userId, partnerId) {
    try { return Number(await db.getKv(readMarkerKey(userId, partnerId))) || 0; }
    catch (e) { return 0; }
}

/** Đánh dấu hội thoại đã đọc tới thời điểm `at` (chỉ tiến, không lùi). */
async function markConversationRead(userId, partnerId, at = Date.now()) {
    const when = Number(at) || Date.now();
    const current = await getLastReadAt(userId, partnerId);
    if (when <= current) return current;
    await db.setKv(readMarkerKey(userId, partnerId), String(when));
    return when;
}

/** Số tin từ partner (hoặc mọi người) mà user chưa đọc (đã trừ mốc đã đọc/reply). */
async function getUnreadCount(userId, partnerId = null) {
    const me = String(userId);
    const messages = await listMessages();
    const partners = partnerId
        ? [String(partnerId)]
        : [...new Set(messages
            .filter(m => String(m.to) === me || String(m.from) === me)
            .map(m => String(m.from) === me ? String(m.to) : String(m.from))
            .filter(id => id && id !== me))];
    const markers = await Promise.all(partners.map(partner => getLastReadAt(me, partner)));
    return partners.reduce((total, partner, i) =>
        total + unreadFromMessages(messages, me, partner, markers[i]), 0);
}

async function listContacts(userId, resolveDisplay = null) {
    const me = String(userId);
    const messages = (await listMessages()).filter(m => String(m.from) === me || String(m.to) === me);
    const partners = [...new Set(messages.map(m => String(m.from) === me ? String(m.to) : String(m.from)))];
    const drafts = [];
    for (const partner of partners) {
        if (!partner || partner === me) continue;
        const thread = messages.filter(m =>
            (String(m.from) === me && String(m.to) === partner) ||
            (String(m.from) === partner && String(m.to) === me));
        const last = thread[thread.length - 1];
        if (!last) continue;
        drafts.push({ partner, last, unread: unreadFromMessages(messages, me, partner, 0) });
    }
    // Hiển thị tên + mốc đã đọc song song thay vì tuần tự từng partner (N+1 latency).
    const contacts = await Promise.all(drafts.map(async ({ partner, last }) => {
        const [display, readAt] = await Promise.all([
            typeof resolveDisplay === 'function' ? Promise.resolve(resolveDisplay(partner)) : Promise.resolve(partner),
            getLastReadAt(me, partner),
        ]);
        return {
            userId: partner,
            display,
            lastMessage: String(last.content || ''),
            updatedAt: last.createdAt,
            unread: unreadFromMessages(messages, me, partner, readAt),
        };
    }));
    contacts.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return contacts;
}

// ==================== LỊCH SỬ ĐƠN HÀNG ====================
async function listOrders(userId = null) {
    let orders = (await read('orders')).orders.slice();
    if (userId != null) {
        const me = String(userId);
        orders = orders.filter(o => String(o.buyer_id) === me || String(o.seller_id) === me);
    }
    return orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function getOrder(id) {
    return (await read('orders')).orders.find(o => String(o.id) === String(id)) || null;
}

async function upsertOrder(order) {
    return await withLock('orders', async () => {
        const row = { ...order };
        if (!row.createdAt) row.createdAt = new Date().toISOString();

        if (useSql()) {
            await withTransaction(async client => {
                await lockNamespace(client, 'orders');
                const res = await client.query(
                    'SELECT id, data FROM store_entries WHERE namespace = $1 ORDER BY id ASC',
                    ['orders'],
                );
                const idx = res.rows.findIndex(r => String(r.data && r.data.id) === String(row.id));
                if (idx >= 0) {
                    const merged = { ...res.rows[idx].data, ...row };
                    await client.query(
                        'UPDATE store_entries SET data = $2::jsonb, created_at = $3, expires_at = $4 WHERE id = $1',
                        [res.rows[idx].id, JSON.stringify(merged), toDate(merged.createdAt), toDate(merged.expiresAt)],
                    );
                } else {
                    await insertEntry(client, 'orders', row);
                }
                await client.query(
                    'DELETE FROM store_entries WHERE namespace = $1 AND created_at IS NOT NULL AND created_at < $2',
                    ['orders', new Date(Date.now() - config('orders').days * 86400000)],
                );
            });
            return row;
        }

        const data = normalize('orders', readLocal('orders'));
        const idx = data.orders.findIndex(o => String(o.id) === String(row.id));
        if (idx >= 0) data.orders[idx] = { ...data.orders[idx], ...row };
        else data.orders.push(row);
        data.orders = pruneRows('orders', data.orders);
        writeLocal('orders', data);
        return row;
    });
}

// ==================== LINK STATS 7 NGÀY ====================
/** Ghi 1 lần vượt link kèm kỳ; giữ 7 ngày rồi tự prune. */
async function recordLink(userId, provider, period) {
    if (!userId) return null;
    const row = {
        userId: String(userId),
        provider: String(provider || ''),
        period: period ? String(period) : '',
        createdAt: new Date().toISOString(),
    };
    await appendJson('links', row, 0);
    await pruneOld('links', 'createdAt', 7);
    return row;
}

async function linkEvents(period = null) {
    const rows = await readJson('links');
    if (period == null) return rows;
    return rows.filter(r => !r.period || String(r.period) === String(period));
}

/** Tổng số link theo user trong 1 kỳ — dùng để khôi phục khi deploy mất DB local. */
async function aggregateLinkCounts(period) {
    const map = new Map();
    for (const row of await linkEvents(period)) {
        const id = String(row.userId || row.user_id || '');
        if (!id) continue;
        map.set(id, (map.get(id) || 0) + 1);
    }
    return [...map].map(([user_id, count]) => ({ user_id, period: String(period || ''), count }));
}

async function userLinkCount(userId, period) {
    const id = String(userId);
    return (await linkEvents(period)).filter(r => String(r.userId || r.user_id) === id).length;
}

// ==================== VMOS CLOUD STATUS (job nền ghi, web/bot chỉ đọc) ====================
async function readCloudStatus() {
    const data = await read('cloudstatus');
    const state = data && data.state;
    return state && typeof state === 'object' && !Array.isArray(state) ? state : null;
}

async function writeCloudStatus(state) {
    const payload = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
    await write('cloudstatus', { state: payload });
    return payload;
}

// ==================== SHOP STOCK ====================
function parseStockLines(text) {
    return String(text || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));
}

async function ensureStockRow(client, itemId) {
    await client.query(
        "INSERT INTO shop_stock (item_id, lines) VALUES ($1, '') ON CONFLICT (item_id) DO NOTHING",
        [itemId],
    );
    const res = await client.query('SELECT lines FROM shop_stock WHERE item_id = $1 FOR UPDATE', [itemId]);
    return res.rows[0] ? String(res.rows[0].lines || '') : '';
}

async function getStockLines(itemId) {
    const res = await query('SELECT lines FROM shop_stock WHERE item_id = $1', [String(itemId)]);
    // Trả về null nếu chưa có hàng trong shop_stock (để caller có thể seed từ stock_content).
    // Trả về '' nếu hàng tồn tại nhưng lines rỗng.
    return res.rows[0] ? String(res.rows[0].lines || '') : null;
}

/** Đọc tồn nhiều sản phẩm trong 1 query (thay N+1 khi load danh sách shop/admin). */
async function getStockLinesMap(itemIds) {
    const ids = [...new Set((itemIds || []).map(String).filter(Boolean))];
    if (!ids.length || !useSql()) return new Map();
    const res = await query('SELECT item_id, lines FROM shop_stock WHERE item_id = ANY($1::text[])', [ids]);
    const map = new Map();
    for (const row of res.rows || []) map.set(String(row.item_id), String(row.lines || ''));
    return map;
}

async function putStockLines(itemId, text) {
    await query(
        `INSERT INTO shop_stock (item_id, lines, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (item_id) DO UPDATE SET lines = EXCLUDED.lines, updated_at = now()`,
        [String(itemId), String(text == null ? '' : text)],
    );
}

async function addStockLines(itemId, lines) {
    const added = (Array.isArray(lines) ? lines : parseStockLines(lines)).map(String);
    if (!added.length) return null;
    return await withTransaction(async client => {
        const current = parseStockLines(await ensureStockRow(client, String(itemId)));
        const merged = [...current, ...added];
        await client.query(
            'UPDATE shop_stock SET lines = $2, updated_at = now() WHERE item_id = $1',
            [String(itemId), merged.length ? merged.join('\n') : '# HẾT HÀNG\n'],
        );
        return merged.length;
    });
}

async function takeStockLines(itemId, quantity) {
    const qty = Math.max(1, parseInt(quantity, 10) || 1);
    return await withTransaction(async client => {
        const current = parseStockLines(await ensureStockRow(client, String(itemId)));
        if (current.length < qty) throw new Error(`Kho chỉ còn ${current.length} tài khoản.`);
        const accounts = current.slice(0, qty);
        const remaining = current.slice(qty);
        await client.query(
            'UPDATE shop_stock SET lines = $2, updated_at = now() WHERE item_id = $1',
            [String(itemId), remaining.length ? remaining.join('\n') : '# HẾT HÀNG\n'],
        );
        return { accounts, remaining: remaining.length };
    });
}

async function deleteStock(itemId) {
    await query('DELETE FROM shop_stock WHERE item_id = $1', [String(itemId)]);
}

// ==================== PLUGIN SOURCE ====================
async function getPluginSource(pluginId) {
    const res = await query('SELECT filename, code FROM plugin_sources WHERE plugin_id = $1', [String(pluginId)]);
    return res.rows[0] ? { filename: res.rows[0].filename, code: String(res.rows[0].code || '') } : null;
}

async function putPluginSource(pluginId, filename, code) {
    await query(
        `INSERT INTO plugin_sources (plugin_id, filename, code, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (plugin_id) DO UPDATE SET filename = EXCLUDED.filename, code = EXCLUDED.code, updated_at = now()`,
        [String(pluginId), filename ? String(filename) : null, String(code == null ? '' : code)],
    );
}

async function deletePluginSource(pluginId) {
    await query('DELETE FROM plugin_sources WHERE plugin_id = $1', [String(pluginId)]);
}

// ==================== SCRIPT UGPHONE TẠM ====================
async function putSnippet(content, ttlMs = 7 * 86400000) {
    const id = crypto.randomBytes(16).toString('hex');
    const expires = new Date(Date.now() + Math.max(60000, Number(ttlMs) || 0));
    await query('DELETE FROM ug_snippets WHERE expires_at IS NOT NULL AND expires_at <= now()');
    await query(
        'INSERT INTO ug_snippets (id, content, expires_at) VALUES ($1, $2, $3)',
        [id, String(content == null ? '' : content), expires],
    );
    return id;
}

async function getSnippet(id) {
    const res = await query(
        'SELECT content FROM ug_snippets WHERE id = $1 AND (expires_at IS NULL OR expires_at > now())',
        [String(id)],
    );
    return res.rows[0] ? String(res.rows[0].content || '') : null;
}

async function deleteSnippet(id) {
    await query('DELETE FROM ug_snippets WHERE id = $1', [String(id)]);
}

// ==================== DẤU MỐC MIGRATE ====================
async function migrationDone(name) {
    const res = await query('SELECT 1 FROM store_migrations WHERE name = $1', [String(name)]);
    return res.rows.length > 0;
}

async function markMigration(name) {
    await query('INSERT INTO store_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [String(name)]);
}

/** Xoá dấu mốc để migrate lại 1 bước (script/test). */
async function clearMigration(name) {
    await query('DELETE FROM store_migrations WHERE name = $1', [String(name)]);
}

module.exports = {
    // Chế độ / kết nối
    useSql,
    mode,
    getPool,
    applySchema,
    ensureSchema,
    diagnose,
    close,
    maskSecrets,

    // Cloud status
    readCloudStatus,
    writeCloudStatus,

    // API theo CONTRACT.md
    readJson,
    writeJson,
    appendJson,
    pruneOld,

    // Link stats 7 ngày
    recordLink,
    linkEvents,
    aggregateLinkCounts,
    userLinkCount,

    // Helper nội bộ
    read,
    write,
    getUnreadCount,
    unreadFromMessages,
    getLastReadAt,
    markConversationRead,
    listMessages,
    listConversation,
    addMessage,
    pruneChat,
    sanitizeAttachment,
    CHAT_ATTACHMENT_MAX_BYTES,
    listContacts,
    listOrders,
    getOrder,
    upsertOrder,

    // Shop stock / plugin source / snippet
    getStockLines,
    getStockLinesMap,
    putStockLines,
    addStockLines,
    takeStockLines,
    deleteStock,
    getPluginSource,
    putPluginSource,
    deletePluginSource,
    putSnippet,
    getSnippet,
    deleteSnippet,

    // Dấu mốc migrate
    migrationDone,
    markMigration,
    clearMigration,
};
