/**
 * Rút tiền: user gửi yêu cầu đổi coin lấy thẻ Garena (gửi qua email).
 *
 * Quy đổi (chọn cách "cộng phí", ghi rõ):
 *   value = ceil(vnd / 10000 * withdrawRate)   // giá trị thẻ quy ra coin
 *   fee   = ceil(value * withdrawFee / 100)     // phí rút, mặc định 10%
 *   coins = value + fee                        // số coin bị giữ khi tạo yêu cầu
 * Người dùng trả value + phí; thẻ nhận đúng mệnh giá VND.
 *
 * Lưu trữ KV:
 * - withdraw_requests: JSON array request
 * - withdraw_denominations: JSON array mệnh giá đang bật
 * - withdraw_max_slots: số user tối đa có request pending
 *
 * GIỚI HẠN: khoá chỉ trong 1 process; nhiều instance cần khoá DB cho bước giữ coin.
 */
const crypto = require('crypto');
const db = require('./database');
const economy = require('./economy');
const weekly = require('./weekly');

const REQUESTS_KEY = 'withdraw_requests';
const DENOMINATIONS_KEY = 'withdraw_denominations';
const MAX_SLOTS_KEY = 'withdraw_max_slots';
const MIN_VND = 20000;
const DEFAULT_DENOMINATIONS = [20000];
const DEFAULT_MAX_SLOTS = 10;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const locks = new Map();
/** Hàng đợi trong process cho các thao tác read-modify-write trên KV rút tiền. */
function withWithdrawLock(fn) {
    const name = 'withdraw';
    const previous = locks.get(name) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    locks.set(name, tail);
    return run.finally(() => {
        if (locks.get(name) === tail) locks.delete(name);
    });
}

/**
 * Quy đổi mệnh giá VND sang coin + phí.
 * rate = số coin cho mỗi 10.000đ, feePercent = % phí trên giá trị.
 */
function computeWithdraw(amountVnd, { rate = 9000, feePercent = 10 } = {}) {
    const vnd = Math.max(0, Math.floor(Number(amountVnd) || 0));
    const r = Number(rate) > 0 ? Number(rate) : 9000;
    const feeRate = Math.min(99, Math.max(0, Number(feePercent) || 0));
    const value = Math.ceil((vnd / 10000) * r);
    const fee = Math.ceil((value * feeRate) / 100);
    return { amountVnd: vnd, value, fee, coins: value + fee };
}

function normalizeEmail(value) {
    return String(value || '').trim().toLowerCase();
}

function validEmail(value) {
    const email = normalizeEmail(value);
    return email.length > 3 && email.length <= 254 && EMAIL_RE.test(email);
}

function parseArray(raw) {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

async function listRequests() {
    const rows = parseArray(await db.getKv(REQUESTS_KEY));
    return rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function saveRequests(rows) {
    await db.setKv(REQUESTS_KEY, JSON.stringify(rows));
    return rows;
}

/** Mệnh giá đang bật: số nguyên >= 20.000đ (MIN_VND), bỏ trùng, tăng dần. */
async function getDenominations() {
    const raw = parseArray(await db.getKv(DENOMINATIONS_KEY));
    const list = raw.map(Number).filter(v => Number.isFinite(v) && v >= MIN_VND);
    const unique = [...new Set(list)].sort((a, b) => a - b);
    return unique.length ? unique : DEFAULT_DENOMINATIONS.slice();
}

async function setDenominations(values) {
    const list = (Array.isArray(values) ? values : String(values || '').split(/[\s,;]+/))
        .map(Number)
        .filter(v => Number.isFinite(v) && v >= MIN_VND)
        .map(v => Math.floor(v));
    const unique = [...new Set(list)].sort((a, b) => a - b).slice(0, 50);
    if (!unique.length) throw new Error(`Cần ít nhất 1 mệnh giá >= ${MIN_VND.toLocaleString('vi-VN')}đ.`);
    await db.setKv(DENOMINATIONS_KEY, JSON.stringify(unique));
    return unique;
}

async function getMaxSlots() {
    const value = parseInt(await db.getKv(MAX_SLOTS_KEY), 10);
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_MAX_SLOTS;
}

async function setMaxSlots(value) {
    const n = Math.max(0, Math.min(100000, parseInt(value, 10) || 0));
    await db.setKv(MAX_SLOTS_KEY, String(n));
    return n;
}

/** Số user khác nhau đang có request pending. */
function pendingUsers(requests) {
    return new Set((requests || []).filter(r => r.status === 'pending').map(r => String(r.userId)));
}

/**
 * Phí rút:
 * - Mặc định = economy.withdrawFee (10%).
 * - Quản lý (có role) CHƯA vượt link trong tuần -> random 20-30%.
 *   "Chưa vượt link" = số link của kỳ hiện tại (weekly.userLinkCount) === 0.
 * Random chọn 1 lần khi tạo yêu cầu và lưu vào request để admin đối soát.
 */
async function resolveFeePercent({ isManager = false, userKey = '' } = {}) {
    const base = Number(economy.snapshot().withdrawFee);
    const normalFee = Number.isFinite(base) && base >= 0 ? base : 10;
    if (!isManager) return { feePercent: normalFee, managerNoLinks: false };
    let links = 0;
    try {
        const period = await weekly.getLinkPeriod();
        links = Number(await weekly.userLinkCount(String(userKey || ''), period)) || 0;
    } catch (e) {
        links = 0;
    }
    if (links > 0) return { feePercent: normalFee, managerNoLinks: false };
    return { feePercent: 20 + crypto.randomInt(0, 11), managerNoLinks: true }; // 20..30
}

/**
 * Tạo yêu cầu: validate -> giữ coin ngay -> lưu pending.
 * Ném lỗi tiếng Việt khi không hợp lệ; hoàn coin nếu lưu thất bại.
 */
async function createRequest({ webUser, userKey, amountVnd, email, isAdmin = false, isManager = false } = {}) {
    if (!webUser) throw new Error('Bạn cần đăng nhập.');
    // Admin (env ADMIN_DISCORD_ID hoặc được cấp qua /op) không được rút tiền.
    // Cờ do web.js tính từ isDiscordAdmin; chặn ở đây để không chỉ ẩn UI.
    if (isAdmin) throw new Error('Tài khoản admin không được tạo yêu cầu rút tiền.');
    const mail = normalizeEmail(email);
    if (!validEmail(mail)) throw new Error('Email không hợp lệ.');
    const vnd = Math.floor(Number(amountVnd) || 0);
    if (vnd < MIN_VND) throw new Error(`Mệnh giá rút tối thiểu ${MIN_VND.toLocaleString('vi-VN')}đ.`);
    const denominations = await getDenominations();
    if (!denominations.includes(vnd)) throw new Error('Mệnh giá không hợp lệ hoặc đã tắt.');
    const config = economy.snapshot();
    const key = String(userKey || '');
    if (!key) throw new Error('Thiếu tài khoản.');
    // Quản lý chưa vượt link tuần này bị phí 20-30% (random 1 lần, lưu vào request).
    const { feePercent, managerNoLinks } = await resolveFeePercent({ isManager, userKey: key });
    const amount = computeWithdraw(vnd, { rate: config.withdrawRate, feePercent });

    return await withWithdrawLock(async () => {
        const requests = await listRequests();
        const maxSlots = await getMaxSlots();
        const pending = pendingUsers(requests);
        if (!pending.has(String(webUser.id)) && maxSlots > 0 && pending.size >= maxSlots) {
            throw new Error('Hiện đã đủ slot rút tiền đang xử lý, vui lòng thử lại sau.');
        }
        // Trừ có điều kiện: không tạo yêu cầu khi thực tế không bị trừ coin.
        const debit = await db.tryDebitCoins(key, amount.coins);
        if (!debit.ok) {
            throw new Error(`Bạn không đủ coin (cần ${amount.coins}). Số dư: ${debit.balance}.`);
        }
        const entry = {
            id: crypto.randomBytes(8).toString('hex'),
            userId: String(webUser.id),
            userKey: key,
            username: String(webUser.username || ''),
            email: mail,
            amountVnd: amount.amountVnd,
            value: amount.value,
            fee: amount.fee,
            feePercent,
            managerNoLinks,
            coins: amount.coins,
            status: 'pending',
            createdAt: new Date().toISOString(),
            paidAt: null,
            rejectedAt: null,
            by: null,
            note: '',
        };
        try {
            requests.push(entry);
            await saveRequests(requests);
        } catch (e) {
            // Không lưu được request: hoàn coin đã giữ.
            await db.updateCoins(key, amount.coins).catch(() => {});
            throw e;
        }
        return { request: entry, newBalance: debit.balance };
    });
}

/** Admin từ chối -> hoàn coin. */
async function rejectRequest(id, adminId = '', note = '') {
    return await withWithdrawLock(async () => {
        const requests = await listRequests();
        const index = requests.findIndex(r => String(r.id) === String(id));
        if (index < 0) throw new Error('Không tìm thấy yêu cầu rút.');
        const row = requests[index];
        if (row.status !== 'pending') throw new Error('Yêu cầu này đã được xử lý.');
        const updated = {
            ...row,
            status: 'rejected',
            rejectedAt: new Date().toISOString(),
            by: String(adminId || ''),
            note: String(note || '').slice(0, 300),
        };
        requests[index] = updated;
        await saveRequests(requests);
        try {
            const newBalance = await db.updateCoins(row.userKey, row.coins);
            return { request: updated, newBalance };
        } catch (e) {
            // Hoàn coin lỗi: trả về pending để admin thử lại.
            requests[index] = row;
            await saveRequests(requests).catch(() => {});
            throw e;
        }
    });
}

/** Admin xác nhận đã thanh toán (không đổi coin). */
async function markPaid(id, adminId = '') {
    return await withWithdrawLock(async () => {
        const requests = await listRequests();
        const index = requests.findIndex(r => String(r.id) === String(id));
        if (index < 0) throw new Error('Không tìm thấy yêu cầu rút.');
        if (requests[index].status !== 'pending') throw new Error('Yêu cầu này đã được xử lý.');
        requests[index] = {
            ...requests[index],
            status: 'paid',
            paidAt: new Date().toISOString(),
            by: String(adminId || ''),
        };
        await saveRequests(requests);
        return requests[index];
    });
}

module.exports = {
    REQUESTS_KEY,
    DENOMINATIONS_KEY,
    MAX_SLOTS_KEY,
    MIN_VND,
    DEFAULT_DENOMINATIONS,
    DEFAULT_MAX_SLOTS,
    computeWithdraw,
    resolveFeePercent,
    normalizeEmail,
    validEmail,
    listRequests,
    getDenominations,
    setDenominations,
    getMaxSlots,
    setMaxSlots,
    pendingUsers,
    createRequest,
    rejectRequest,
    markPaid,
    _withWithdrawLock: withWithdrawLock,
};
