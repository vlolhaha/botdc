/**
 * Yêu cầu donate trong mục Chuyển tiền.
 *
 * Lưu KV `donate_requests`: mảng
 *   { id, userId, ownerKey, username, amount, message, createdAt,
 *     status: 'open'|'done'|'cancelled', donors: [{ userId, userKey, amount, fee, createdAt }] }
 *
 * Quy tắc:
 * - Mỗi user tối đa 5 yêu cầu đang mở.
 * - Số coin yêu cầu: tối thiểu 1, không giới hạn tối đa.
 * - Người donate trả amount + phí 5% (giống phí chuyển coin); chủ yêu cầu nhận đủ amount.
 * - Không tự donate cho chính mình.
 * - Yêu cầu chuyển 'done' khi tổng donate >= amount.
 *
 * GIỚI HẠN: khoá trong 1 process; nhiều instance cần khoá DB.
 */
const crypto = require('crypto');
const db = require('./database');

const REQUESTS_KEY = 'donate_requests';
const MAX_OPEN = 5;
const FEE_RATE = 0.05;
const MAX_MESSAGE = 200;

const locks = new Map();
function withLock(fn) {
    const name = 'donate';
    const previous = locks.get(name) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    locks.set(name, tail);
    return run.finally(() => { if (locks.get(name) === tail) locks.delete(name); });
}

/** Phí donate: làm tròn LÊN 5% (cùng công thức chuyển coin). */
function computeDonation(amount) {
    const value = Math.max(0, Math.floor(Number(amount) || 0));
    const fee = Math.ceil(value * FEE_RATE);
    return { amount: value, fee, total: value + fee };
}

/** Lỗi đọc KV được ném ra (không coi là rỗng) để không ghi đè mất yêu cầu donate. */
async function readRequests() {
    const raw = await db.getKv(REQUESTS_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter(row => row && row.id) : [];
}

async function writeRequests(list) {
    await db.setKv(REQUESTS_KEY, JSON.stringify(list || []));
    return list || [];
}

function openCountFor(list, userId) {
    return (list || []).filter(row => String(row.userId) === String(userId) && row.status === 'open').length;
}

/** Số coin đã donate cho 1 yêu cầu. */
function donatedTotal(row) {
    return (row && Array.isArray(row.donors) ? row.donors : []).reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
}

function publicRequest(row) {
    const donated = donatedTotal(row);
    return {
        id: String(row.id),
        userId: String(row.userId),
        username: String(row.username || ''),
        amount: Number(row.amount) || 0,
        donated,
        remaining: Math.max(0, (Number(row.amount) || 0) - donated),
        message: String(row.message || ''),
        createdAt: row.createdAt,
        status: row.status || 'open',
        donors: (row.donors || []).map(d => ({ userId: String(d.userId), amount: Number(d.amount) || 0, fee: Number(d.fee) || 0, createdAt: d.createdAt })),
    };
}

async function listRequests() {
    return (await readRequests()).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function createRequest({ webUser, userKey, amount, message } = {}) {
    if (!webUser) throw new Error('Bạn cần đăng nhập.');
    const value = Math.floor(Number(amount) || 0);
    if (!Number.isFinite(value) || value < 1) throw new Error('Số coin yêu cầu tối thiểu là 1.');
    const text = String(message || '').trim().slice(0, MAX_MESSAGE);
    return await withLock(async () => {
        const list = await readRequests();
        if (openCountFor(list, webUser.id) >= MAX_OPEN) {
            throw new Error(`Bạn đã có ${MAX_OPEN} yêu cầu donate đang mở, hãy huỷ bớt.`);
        }
        const row = {
            id: crypto.randomBytes(8).toString('hex'),
            userId: String(webUser.id),
            ownerKey: String(userKey || ''),
            username: String(webUser.username || ''),
            amount: value,
            message: text,
            createdAt: new Date().toISOString(),
            status: 'open',
            donors: [],
        };
        list.push(row);
        await writeRequests(list);
        return publicRequest(row);
    });
}

async function cancelRequest(id, userId) {
    return await withLock(async () => {
        const list = await readRequests();
        const index = list.findIndex(row => String(row.id) === String(id));
        if (index < 0) throw new Error('Không tìm thấy yêu cầu donate.');
        if (String(list[index].userId) !== String(userId)) throw new Error('Chỉ chủ yêu cầu mới huỷ được.');
        if (list[index].status !== 'open') throw new Error('Yêu cầu này không còn mở.');
        list[index].status = 'cancelled';
        list[index].cancelledAt = new Date().toISOString();
        await writeRequests(list);
        return publicRequest(list[index]);
    });
}

/**
 * Donate vào 1 yêu cầu: trừ (amount + phí) của người gửi, cộng đúng amount cho chủ.
 * Không tự donate cho chính mình.
 */
async function donate(id, { donorUser, donorKey, amount } = {}) {
    if (!donorUser) throw new Error('Bạn cần đăng nhập.');
    const pay = Math.floor(Number(amount) || 0);
    if (!Number.isFinite(pay) || pay < 1) throw new Error('Số coin donate tối thiểu là 1.');
    const key = String(donorKey || '');
    if (!key) throw new Error('Thiếu tài khoản.');

    return await withLock(async () => {
        const list = await readRequests();
        const index = list.findIndex(row => String(row.id) === String(id));
        if (index < 0) throw new Error('Không tìm thấy yêu cầu donate.');
        const row = list[index];
        if (row.status !== 'open') throw new Error('Yêu cầu này đã đóng.');
        if (String(row.userId) === String(donorUser.id)) throw new Error('Không thể tự donate cho chính mình.');
        const remaining = Math.max(0, (Number(row.amount) || 0) - donatedTotal(row));
        if (remaining <= 0) throw new Error('Yêu cầu này đã nhận đủ.');
        if (pay > remaining) throw new Error(`Yêu cầu chỉ cần thêm ${remaining} coin.`);

        const { fee, total } = computeDonation(pay);
        const debit = await db.tryDebitCoins(key, total);
        if (!debit.ok) throw new Error(`Bạn không đủ coin (cần ${total} gồm phí ${fee}). Số dư: ${debit.balance}.`);
        try {
            await db.updateCoins(row.ownerKey, pay);
        } catch (e) {
            // Cộng cho chủ lỗi: hoàn lại đủ cho người donate.
            await db.updateCoins(key, total).catch(() => {});
            throw e;
        }
        row.donors = Array.isArray(row.donors) ? row.donors : [];
        row.donors.push({
            userId: String(donorUser.id), userKey: key, amount: pay, fee, createdAt: new Date().toISOString(),
        });
        if (donatedTotal(row) >= (Number(row.amount) || 0)) row.status = 'done';
        try {
            await writeRequests(list);
        } catch (e) {
            // Ghi yêu cầu lỗi trong khi coin đã chuyển: hoàn tác cả hai phía.
            await db.updateCoins(key, total).catch(() => {});
            await db.updateCoins(row.ownerKey, -pay).catch(() => {});
            throw e;
        }
        // debit.balance đã là số dư SAU khi trừ total.
        return { request: publicRequest(row), fee, total, newBalance: debit.balance };
    });
}

module.exports = {
    REQUESTS_KEY,
    MAX_OPEN,
    FEE_RATE,
    MAX_MESSAGE,
    computeDonation,
    donatedTotal,
    publicRequest,
    listRequests,
    createRequest,
    cancelRequest,
    donate,
    _withLock: withLock,
};
