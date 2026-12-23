/**
 * Nhiệm vụ tạo Gmail — duyệt thủ công.
 *
 * Lưu chính trong bảng PostgreSQL `gmail_tasks`. Nếu bảng chưa được tạo trên
 * Supabase, module tự fallback sang bảng `kv` để web vẫn chạy; khi bảng có
 * sẵn, mọi bài gửi mới đi thẳng vào PostgreSQL.
 */
const crypto = require('crypto');
const db = require('./database');
const storage = require('./sql-store');
const economy = require('./economy');
const weekly = require('./weekly');
const { getTodayString, VN_OFFSET_MS } = require('./utils');

const REWARD = 2000; // mặc định / fallback khi chưa đọc được cấu hình admin

/** Mức thưởng hiện hành do admin chỉnh tại Admin → Kinh tế (`economy_config`). */
function reward() {
    try {
        const value = Number(economy.snapshot().googleReward);
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : REWARD;
    } catch (e) {
        return REWARD;
    }
}
// Giữ giá trị chủ dự án yêu cầu, nhưng đọc env trước để đổi không cần deploy code.
const PASSWORD = String(process.env.GMAIL_TASK_PASSWORD || 'Domixi3667khoga@').trim();
const PREFIX = 'gmail_task:';
/** Marker thưởng đã cộng cho từng task, để retry không cộng 2 lần. */
const REWARD_MARKER_PREFIX = 'gmail_reward:';
/** Thưởng BXH Gmail tuần: top 1 đủ điều kiện nhận 2000 coin, mỗi kỳ 1 lần. */
const WEEKLY_TOP_REWARD = 2000;
/** Điều kiện tại thời điểm chốt kỳ: >= 3 link và >= 2 mail đã duyệt trong tuần. */
const WEEKLY_MIN_LINKS = 3;
const WEEKLY_MIN_MAILS = 2;
/** Trạng thái trả thưởng theo kỳ, để không trả 2 lần. */
const WEEKLY_STATE_PREFIX = 'gmail_weekly_payout:';
const SYSTEM_ID = 'system';
const MAX_REASON = 500;

const busy = new Set();
const sweepLocks = new Map();
let pgMissing = false;
let pgRetryAt = 0;

/** Tạm fallback KV khi bảng chưa có; tự thử lại PostgreSQL sau 60s. */
function pgReady() {
    if (!pgMissing) return true;
    if (Date.now() < pgRetryAt) return false;
    pgMissing = false;
    return true;
}

function markPgMissing(e) {
    pgMissing = true;
    pgRetryAt = Date.now() + 60 * 1000;
    console.error('[gmail] PostgreSQL chưa sẵn sàng, dùng KV tạm:', e.message);
}

function parseJson(value) {
    if (!value) return null;
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
        return null;
    }
}

function toTask(row, storage) {
    if (!row) return null;
    return {
        id: String(row.id),
        userId: String(row.user_id != null ? row.user_id : (row.userId || '')),
        userKey: String(row.user_key != null ? row.user_key : (row.userKey || '')),
        username: String(row.username || ''),
        email: String(row.email || '').toLowerCase(),
        password: String(row.password || ''),
        reward: reward(), // luôn dùng mức thưởng hiện hành, kể cả task pending cũ
        status: row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending',
        pinned: row.pinned === true || row.pinned === 'true',
        rejectReason: row.reject_reason != null ? row.reject_reason : (row.rejectReason || null),
        reviewedBy: row.reviewed_by != null ? row.reviewed_by : (row.reviewedBy || null),
        reviewedAt: row.reviewed_at || row.reviewedAt || null,
        notified: row.notified === true || row.notified === 'true',
        coinAfter: row.coin_after != null ? Number(row.coin_after) : null,
        createdAt: row.created_at || row.createdAt || new Date().toISOString(),
        _storage: storage,
    };
}

function toPg(task) {
    return {
        id: task.id,
        user_id: task.userId,
        user_key: task.userKey,
        username: task.username,
        email: task.email,
        password: task.password,
        reward: task.reward,
        status: task.status,
        pinned: !!task.pinned,
        reject_reason: task.rejectReason || null,
        reviewed_by: task.reviewedBy || null,
        reviewed_at: task.reviewedAt || null,
        notified: !!task.notified,
        coin_after: task.coinAfter == null ? null : task.coinAfter,
        created_at: task.createdAt,
    };
}

function publicTask(task) {
    const { _storage, password, ...rest } = task;
    return { ...rest, hasPassword: !!password };
}

async function save(task) {
    if (task._storage !== 'kv' && pgReady()) {
        try {
            await db.updateGmailTask(task.id, toPg(task));
            return task;
        } catch (e) {
            if (/duplicate|unique/i.test(e.message)) throw e;
            markPgMissing(e);
        }
    }
    await db.setKv(`${PREFIX}${task.id}`, JSON.stringify(toPg(task)));
    task._storage = 'kv';
    return task;
}

async function insert(task) {
    if (pgReady()) {
        try {
            const saved = await db.addGmailTask(toPg(task));
            if (saved) return toTask(saved, 'pg');
        } catch (e) {
            if (/duplicate|unique/i.test(e.message)) {
                throw new Error('Gmail này đã được gửi trước đó. Không gửi trùng tài khoản Google.');
            }
            markPgMissing(e);
        }
    }
    await db.setKv(`${PREFIX}${task.id}`, JSON.stringify(toPg(task)));
    return { ...task, _storage: 'kv' };
}

async function readOne(id) {
    if (pgReady()) {
        try {
            const row = await db.getGmailTask(id);
            if (row) return toTask(row, 'pg');
        } catch (e) {
            markPgMissing(e);
        }
    }
    return toTask(parseJson(await db.getKv(`${PREFIX}${id}`)), 'kv');
}

/** Chuẩn hoá `email|mật khẩu`; trả { email, password } hoặc ném lỗi tiếng Việt. */
function parseSubmission(raw) {
    const text = String(raw || '').trim().replace(/^`+|`+$/g, '').trim();
    if (!text) throw new Error('Dán Gmail và mật khẩu theo dạng email|mật khẩu.');
    const parts = text.split('|');
    if (parts.length !== 2) throw new Error('Định dạng phải là email|mật khẩu.');
    const email = parts[0].trim().toLowerCase();
    const password = parts[1].trim();
    if (!/^[a-z0-9]+@gmail\.com$/.test(email)) {
        throw new Error('Gmail không hợp lệ: chỉ chữ/số, không dấu chấm, phải kết thúc bằng @gmail.com.');
    }
    if (password !== PASSWORD) {
        throw new Error(`Mật khẩu bắt buộc là ${PASSWORD}.`);
    }
    return { email, password };
}

async function listAll() {
    const map = new Map();
    if (pgReady()) {
        try {
            for (const row of await db.listGmailTasks(500)) {
                const task = toTask(row, 'pg');
                if (task) map.set(task.id, task);
            }
        } catch (e) {
            markPgMissing(e);
        }
    }
    try {
        for (const row of await db.listKv(PREFIX)) {
            const task = toTask(parseJson(row.value), 'kv');
            if (task && !map.has(task.id)) map.set(task.id, task);
        }
    } catch (e) { /* KV dự phòng không bắt buộc */ }
    return [...map.values()].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const ap = a.status === 'pending' ? 0 : 1;
        const bp = b.status === 'pending' ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
}

async function listForUser(userId) {
    return (await listAll()).filter(t => String(t.userId) === String(userId));
}

async function submit(user, raw) {
    const { email, password } = parseSubmission(raw);
    const all = await listAll();
    if (all.some(t => t.email === email)) {
        throw new Error('Gmail này đã được gửi trước đó. Không gửi trùng tài khoản Google.');
    }
    const task = {
        id: crypto.randomBytes(10).toString('hex'),
        userId: String(user.id),
        userKey: user.discord_id ? String(user.discord_id) : `web_${user.id}`,
        username: String(user.username || ''),
        email,
        password,
        reward: reward(),
        status: 'pending',
        pinned: false,
        rejectReason: null,
        reviewedBy: null,
        reviewedAt: null,
        notified: false,
        coinAfter: null,
        createdAt: new Date().toISOString(),
        _storage: 'pg',
    };
    return publicTask(await insert(task));
}

/**
 * Key thanh toán hiện tại của task. `userKey` lúc submit có thể là `web_<id>`
 * rồi user mới /connect Discord; khi đó phải cộng vào Discord ID hiện tại.
 */
async function resolveUserKey(task) {
    const fallback = String(task.userKey || (task.userId ? `web_${task.userId}` : ''));
    if (!task.userId) return fallback;
    let user = null;
    try {
        user = await db.getWebUserById(task.userId);
    } catch (e) {
        console.error('[gmail] không resolve được user key:', e.message);
    }
    if (!user) return fallback;
    return user.discord_id ? String(user.discord_id) : `web_${user.id}`;
}

/** Serialize các lần dọn của cùng 1 user trong cùng process. */
async function withSweepLock(userId, fn) {
    const key = String(userId);
    while (sweepLocks.has(key)) await sweepLocks.get(key);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    sweepLocks.set(key, gate);
    try {
        return await fn();
    } finally {
        sweepLocks.delete(key);
        release();
    }
}

/** Tự dọn xu bị kẹt ở `web_<id>` sau khi user đã /connect Discord. */
async function sweepStrandedCoins(userId, rows = null, force = false) {
    if (!userId) return 0;
    const tasks = rows || await listForUser(userId);
    if (!force && !tasks.some(t => t.status === 'approved')) return 0;
    let user = null;
    try {
        user = await db.getWebUserById(userId);
    } catch (e) {
        console.error('[gmail] không dọn được xu cũ:', e.message);
        return 0;
    }
    if (!user || !user.discord_id) return 0;
    const legacyKey = `web_${user.id}`;
    const currentKey = String(user.discord_id);

    return withSweepLock(user.id, async () => {
        const markerKey = `gmail_swept:${currentKey}`;
        let done = null;
        try {
            const raw = await db.getKv(markerKey);
            done = raw ? JSON.parse(raw) : null;
        } catch (e) { done = null; }
        const movedBefore = done && String(done.legacyKey) === legacyKey
            ? Number(done.amount) || 0 : 0;
        const stranded = await db.getCoins(legacyKey);
        // `movedBefore` tránh cộng lại số đã chuyển nếu bước trừ key cũ bị ngắt.
        const toMove = stranded - movedBefore;
        if (toMove <= 0) return 0;
        await db.updateCoins(currentKey, toMove);
        // Marker chỉ có giá trị trong lúc chuyển; reset sau khi trừ key cũ để
        // xu kẹt phát sinh sau đó vẫn được dọn.
        await db.setKv(markerKey, JSON.stringify({
            legacyKey, amount: toMove, at: new Date().toISOString(),
        }));
        await db.updateCoins(legacyKey, -toMove);
        await db.setKv(markerKey, JSON.stringify({
            legacyKey, amount: 0, at: new Date().toISOString(),
        }));
        return toMove;
    });
}

async function approve(id, adminKey) {
    if (busy.has(id)) throw new Error('Gmail này đang được xử lý.');
    busy.add(id);
    try {
        const task = await readOne(id);
        if (!task) throw new Error('Không tìm thấy Gmail.');
        if (task.status !== 'pending') throw new Error('Gmail này đã được xử lý.');
        const key = await resolveUserKey(task);
        await sweepStrandedCoins(task.userId, [task], true);
        task.userKey = key;
        task.reward = reward();
        // Marker trước khi cộng xu: retry sau khi process chết không cộng 2 lần.
        const markerKey = `${REWARD_MARKER_PREFIX}${task.id}`;
        let marker = null;
        try { marker = JSON.parse(await db.getKv(markerKey) || 'null'); } catch (e) { marker = null; }
        if (marker && marker.status === 'paying') {
            throw new Error('Thưởng Gmail đang được xử lý, kiểm tra lại trước khi duyệt.');
        }
        if (!marker || marker.status === 'failed') {
            await db.setKv(markerKey, JSON.stringify({ status: 'paying', at: new Date().toISOString() }));
            try {
                task.coinAfter = await db.updateCoins(key, task.reward);
                await db.setKv(markerKey, JSON.stringify({
                    status: 'paid', amount: task.reward, balance: task.coinAfter, at: new Date().toISOString(),
                }));
            } catch (e) {
                await db.setKv(markerKey, JSON.stringify({ status: 'failed', error: e.message, at: new Date().toISOString() })).catch(() => {});
                throw e;
            }
        } else if (marker.balance != null) {
            // Đã cộng ở lần trước: không cộng lại, chỉ chốt trạng thái.
            task.coinAfter = Number(marker.balance);
        }
        task.status = 'approved';
        task.reviewedAt = new Date().toISOString();
        task.reviewedBy = String(adminKey || '');
        await save(task);
        return publicTask(task);
    } finally {
        busy.delete(id);
    }
}

async function reject(id, adminKey, reason) {
    if (busy.has(id)) throw new Error('Gmail này đang được xử lý.');
    busy.add(id);
    try {
        const task = await readOne(id);
        if (!task) throw new Error('Không tìm thấy Gmail.');
        if (task.status !== 'pending') throw new Error('Gmail này đã được xử lý.');
        task.rejectReason = String(reason || '').trim().slice(0, MAX_REASON)
            || 'Gmail không hợp lệ hoặc không sử dụng được.';
        task.status = 'rejected';
        task.reviewedAt = new Date().toISOString();
        task.reviewedBy = String(adminKey || '');
        await save(task);
        try {
            await storage.addMessage({
                id: `gmail_reject_${task.id}`,
                from: SYSTEM_ID,
                to: task.userId,
                content: [
                    'Yêu cầu Gmail bị từ chối.',
                    `Gmail: ${task.email}`,
                    `Lý do: ${task.rejectReason}`,
                    'Bạn có thể tạo Gmail mới và gửi lại nhiệm vụ.',
                ].join('\n'),
                createdAt: new Date().toISOString(),
            });
            task.notified = true;
            await save(task);
        } catch (e) {
            console.error('[gmail] không gửi được thông báo system:', e.message);
        }
        return publicTask(task);
    } finally {
        busy.delete(id);
    }
}

async function setPinned(id, pinned) {
    const task = await readOne(id);
    if (!task) throw new Error('Không tìm thấy Gmail.');
    task.pinned = !!pinned;
    await save(task);
    return publicTask(task);
}

/** Số Gmail đã duyệt theo từng user — dùng cho bảng xếp hạng. */
async function leaderboard(limit = 10) {
    const counts = new Map();
    const keyCache = new Map();
    for (const task of await listAll()) {
        if (task.status !== 'approved') continue;
        let key = keyCache.get(task.userId);
        if (key === undefined) {
            key = await resolveUserKey(task);
            keyCache.set(task.userId, key);
        }
        if (!key) continue;
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()]
        .map(([user_id, count]) => ({ user_id, count, coins: count * reward() }))
        .sort((a, b) => b.count - a.count || String(a.user_id).localeCompare(String(b.user_id)))
        .slice(0, Math.max(1, Math.min(100, Number(limit) || 10)));
}

/** Ngày VN (YYYY-MM-DD) của một mốc ISO; '' nếu không đọc được. */
function vnDateString(value) {
    const time = Date.parse(String(value || ''));
    if (!Number.isFinite(time)) return '';
    return getTodayString(new Date(time + VN_OFFSET_MS));
}

/**
 * BXH Gmail theo tuần: chỉ tính mail ĐÃ DUYỆT, mốc thời gian reviewedAt
 * (fallback createdAt), quy đổi ngày giờ VN và nằm trong [period, today].
 * Trả [{ user_id, count, username }] đã gộp theo key thanh toán hiện tại.
 */
async function weeklyLeaderboard(period, today = getTodayString()) {
    const from = String(period || today);
    const to = String(today || from);
    const keyCache = new Map();
    const rows = new Map();
    for (const task of await listAll()) {
        if (task.status !== 'approved') continue;
        const day = vnDateString(task.reviewedAt || task.createdAt);
        if (!day || day < from || day > to) continue;
        let key = keyCache.get(task.userId);
        if (key === undefined) {
            key = await resolveUserKey(task);
            keyCache.set(task.userId, key);
        }
        if (!key) continue;
        const row = rows.get(key) || { user_id: key, count: 0, username: '' };
        row.count++;
        if (!row.username && task.username) row.username = task.username;
        rows.set(key, row);
    }
    return [...rows.values()].sort((a, b) => b.count - a.count || String(a.user_id).localeCompare(String(b.user_id)));
}

/**
 * Chọn người thắng từ BXH đã sắp xếp: lấy người ĐẦU TIÊN đủ điều kiện
 * (>= 2 mail trong tuần và >= 3 link trong tuần). Top 1 không đủ thì xét
 * tiếp người kế tiếp cho đến khi có người đủ hoặc hết BXH.
 */
function pickWeeklyWinner(board, linkCounts = {}) {
    for (const row of board || []) {
        const links = Number(linkCounts[row.user_id] != null ? linkCounts[row.user_id] : row.links) || 0;
        if (Number(row.count) >= WEEKLY_MIN_MAILS && links >= WEEKLY_MIN_LINKS) {
            return { ...row, links };
        }
    }
    return null;
}

/** Người thắng Gmail tuần: dựng BXH + đếm link từng ứng viên rồi chọn. */
async function weeklyTopWinner(period, today = getTodayString()) {
    const board = await weeklyLeaderboard(period, today);
    const linkCounts = {};
    for (const row of board) linkCounts[row.user_id] = await weekly.userLinkCount(row.user_id, period);
    return pickWeeklyWinner(board, linkCounts);
}

async function notifyGmailWeeklyWebhook(winner, period) {
    const url = process.env.LEADERBOARD_WEBHOOK_URL;
    if (!url) return;
    try {
        await fetch(`${url}?wait=true`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                allowed_mentions: { parse: [] },
                embeds: [{
                    title: '🏆 Thưởng BXH Gmail tuần',
                    description: `Kỳ **${period}** · Top 1: **${winner.username || winner.user_id}** · ${winner.count} mail · ${winner.links} link · +${WEEKLY_TOP_REWARD} coin`,
                    color: 0xF1C40F,
                    timestamp: new Date().toISOString(),
                }],
            }),
        });
    } catch (e) { console.error('[gmail] gửi webhook lỗi:', e.message); }
}

/**
 * Trả thưởng Gmail tuần, idempotent theo kỳ:
 * - Chỉ chạy Chủ nhật (trừ force).
 * - Trạng thái lưu KV `gmail_weekly_payout:<period>`: paid/paying thì không trả lại.
 * - Ghi payout riêng với period "<period>#gmail" nên không cộng trùng thưởng link weekly.
 */
async function runWeeklyGmailPayout(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const today = opts.today || getTodayString();
    if (!opts.force && !weekly.isSundayVn()) return { skipped: 'not-sunday' };
    const period = String(opts.period || await weekly.getLinkPeriod());
    const stateKey = WEEKLY_STATE_PREFIX + period;
    let state = null;
    const raw = await db.getKv(stateKey);
    if (raw) { try { state = JSON.parse(raw); } catch (e) { state = null; } }
    if (state && (state.status === 'paid' || state.status === 'paying')) {
        return { skipped: 'already-paid', period };
    }
    const winner = await weeklyTopWinner(period, today);
    if (!winner) {
        await db.setKv(stateKey, JSON.stringify({ status: 'no-winner', period, at: new Date().toISOString() }));
        return { period, skipped: 'no-eligible' };
    }
    const at = new Date().toISOString();
    // Đánh dấu trước khi cộng xu: process chết giữa chừng cũng không trả lần 2.
    await db.setKv(stateKey, JSON.stringify({ status: 'paying', period, winner, reward: WEEKLY_TOP_REWARD, at }));
    try {
        const balance = await db.updateCoins(winner.user_id, WEEKLY_TOP_REWARD);
        await db.setKv(stateKey, JSON.stringify({ status: 'paid', period, winner, reward: WEEKLY_TOP_REWARD, balance, at }));
        await db.createPayout({
            id: crypto.randomUUID(),
            period: `${period}#gmail`,
            total: WEEKLY_TOP_REWARD,
            details: [{ rank: 1, user_id: winner.user_id, count: winner.count, links: winner.links, reward: WEEKLY_TOP_REWARD, balance }],
        }).catch(e => console.error('[gmail] không ghi được payout:', e.message));
        await notifyGmailWeeklyWebhook(winner, period);
        console.log(`[gmail] Thưởng tuần ${period}: ${winner.user_id} +${WEEKLY_TOP_REWARD} coin (${winner.count} mail, ${winner.links} link).`);
        return { period, reward: WEEKLY_TOP_REWARD, winner, balance };
    } catch (e) {
        // Chưa chắc xu đã cộng: đánh dấu failed để người vận hành kiểm tra trước khi chạy lại.
        await db.setKv(stateKey, JSON.stringify({ status: 'failed', period, winner, error: e.message, at }));
        throw e;
    }
}

/** Quét mọi user có Gmail đã duyệt, dọn xu kẹt mà không cần user mở lại web. */
async function reconcileAll() {
    const userIds = new Set();
    for (const task of await listAll()) {
        if (task.status === 'approved' && task.userId) userIds.add(task.userId);
    }
    let moved = 0;
    for (const userId of userIds) moved += await sweepStrandedCoins(userId, [], true);
    return { users: userIds.size, moved };
}

async function summary(userId) {
    const rows = await listForUser(userId);
    await sweepStrandedCoins(userId, rows);
    const count = status => rows.filter(t => t.status === status).length;
    return {
        reward: reward(),
        submissions: rows.map(publicTask),
        pending: count('pending'),
        approved: count('approved'),
        rejected: count('rejected'),
    };
}

module.exports = {
    REWARD,
    reward,
    PASSWORD,
    SYSTEM_ID,
    WEEKLY_TOP_REWARD,
    WEEKLY_MIN_LINKS,
    WEEKLY_MIN_MAILS,
    WEEKLY_STATE_PREFIX,
    vnDateString,
    weeklyLeaderboard,
    pickWeeklyWinner,
    weeklyTopWinner,
    runWeeklyGmailPayout,
    parseSubmission,
    listAll: async () => (await listAll()).map(publicTask),
    listAdmin: async () => (await listAll()).map(({ _storage, ...task }) => task),
    listForUser: async userId => (await listForUser(userId)).map(publicTask),
    submit,
    approve,
    reject,
    setPinned,
    leaderboard,
    summary,
    reconcileAll,
};
