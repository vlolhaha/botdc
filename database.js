/**
 * Lớp truy cập dữ liệu.
 *
 * - Nếu có SUPABASE_URL + SUPABASE_KEY  -> dùng Supabase REST (production).
 * - Nếu không có                        -> dùng file JSON cục bộ (dev / demo).
 *
 * Nhờ lớp fallback này, web dashboard có thể chạy thử ngay mà không cần
 * cấu hình Supabase. Khi deploy thật chỉ cần điền 2 biến môi trường trên.
 */
const fs = require('fs');
const path = require('path');
const { sha256, generateUniqueLinkToken, LINK_TOKEN_TTL_MS } = require('./utils');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const USE_LOCAL = !(SUPABASE_URL && SUPABASE_KEY);
const LOCAL_FILE = process.env.LOCAL_DB_FILE || path.join(__dirname, 'data', 'local-db.json');
/** Nhãn cập nhật theo từng user: web so sánh nhãn này để auto reload khi coin đổi. */
const COIN_VERSION_PREFIX = 'coin_version:';

const EMPTY_DB = {
    user_coins: [],
    sessions: [],
    gift_codes: [],
    daily_limits: [],
    admins: [],
    kv: [],
    web_users: [],
    web_sessions: [],
    link_stats: [],
    shop_items: [],
    purchases: [],
    transfers: [],
    payouts: [],
    plugins: [],
    // Marketplace / seller / ACOIN
    sellers: [],
    shops: [],
    orders: [],
    reviews: [],
    complaints: [],
    acoin_balances: [],
    // Vcoin: chỉ phát sinh từ nạp tiền, giá trị 1:1 với coin, tiêu được như coin
    // nhưng KHÔNG chuyển sang coin/ACOIN và KHÔNG rút được.
    vcoin_balances: [],
    device_accounts: [],
    gmail_tasks: [],
    card2k_orders: [],
    card2k_deposits: [],
    link_history: [],
    publisher_links: [],
    chat_messages: [],
};

let local = null;

function localDb() {
    if (local) return local;
    try {
        if (fs.existsSync(LOCAL_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8'));
            local = { ...EMPTY_DB, ...parsed };
        } else {
            local = JSON.parse(JSON.stringify(EMPTY_DB));
        }
    } catch (e) {
        console.error('[DB] Không đọc được local db, tạo mới:', e.message);
        local = JSON.parse(JSON.stringify(EMPTY_DB));
    }
    return local;
}

function persist() {
    try {
        fs.mkdirSync(path.dirname(LOCAL_FILE), { recursive: true });
        const tmp = `${LOCAL_FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(local, null, 2));
        fs.renameSync(tmp, LOCAL_FILE);
    } catch (e) {
        console.error('[DB] Không ghi được local db:', e.message);
    }
}

function table(name) {
    const db = localDb();
    if (!Array.isArray(db[name])) db[name] = [];
    return db[name];
}

function same(a, b) {
    if (typeof a === 'boolean' || typeof b === 'boolean') return Boolean(a) === Boolean(b);
    return String(a) === String(b);
}

function findOne(name, filter) {
    return table(name).find(row => Object.entries(filter).every(([k, v]) => same(row[k], v))) || null;
}

function findMany(name, filter = {}) {
    return table(name).filter(row => Object.entries(filter).every(([k, v]) => same(row[k], v)));
}

function insert(name, row) {
    const record = { ...row };
    table(name).push(record);
    persist();
    return record;
}

function patchRows(name, filter, patch) {
    const rows = findMany(name, filter);
    for (const row of rows) Object.assign(row, patch);
    if (rows.length) persist();
    return rows;
}

function removeRows(name, filter) {
    const db = localDb();
    const before = db[name].length;
    db[name] = db[name].filter(row => !Object.entries(filter).every(([k, v]) => same(row[k], v)));
    if (db[name].length !== before) persist();
    return before - db[name].length;
}

// ---- Helper dùng chung cho các bảng mới (seller / marketplace) ----
function filterSuffix(filter) {
    return Object.entries(filter || {})
        .map(([k, v]) => `${k}=eq.${encodeURIComponent(typeof v === 'boolean' ? String(v) : String(v))}`)
        .join('&');
}

function sortRows(rows, order) {
    if (!order) return rows;
    const [field, dir] = String(order).split('.');
    return [...rows].sort((a, b) => {
        const av = a[field] == null ? '' : a[field];
        const bv = b[field] == null ? '' : b[field];
        const cmp = String(av).localeCompare(String(bv));
        return dir === 'desc' ? -cmp : cmp;
    });
}

async function listRows(name, filter = {}, order = null, limit = 1000) {
    const n = Math.min(5000, Math.max(1, parseInt(limit, 10) || 1000));
    if (USE_LOCAL) {
        let rows = findMany(name, filter);
        if (order) rows = sortRows(rows, order);
        return rows.slice(0, n);
    }
    const qs = [];
    const f = filterSuffix(filter);
    if (f) qs.push(f);
    if (order) qs.push(`order=${order}`);
    qs.push(`limit=${n}`);
    return await supabaseFetch(`${name}?select=*&${qs.join('&')}`);
}

async function getRow(name, filter) {
    const rows = await listRows(name, filter, null, 1);
    return rows[0] || null;
}

async function insertRow(name, row) {
    if (USE_LOCAL) return insert(name, row);
    const res = await supabaseFetch(name, 'POST', row);
    return res && res[0];
}

async function patchRowsGeneric(name, filter, patch) {
    if (USE_LOCAL) return patchRows(name, filter, patch);
    const f = filterSuffix(filter);
    if (!f) return [];
    return await supabaseFetch(`${name}?${f}`, 'PATCH', patch);
}

async function removeRowsGeneric(name, filter) {
    if (USE_LOCAL) return removeRows(name, filter);
    const f = filterSuffix(filter);
    if (!f) return 0;
    await supabaseFetch(`${name}?${f}`, 'DELETE');
    return 1;
}

async function upsertRow(name, filter, row) {
    const existing = await getRow(name, filter);
    if (existing) {
        const updated = await patchRowsGeneric(name, filter, row);
        return (updated && updated[0]) || { ...existing, ...row };
    }
    return await insertRow(name, row);
}

async function supabaseFetch(endpoint, method = 'GET', body = null, extraHeaders = {}) {
    const options = {
        method,
        headers: {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
            ...extraHeaders,
        },
    };
    if (body !== null) options.body = JSON.stringify(body);

    const res = await fetch(`${SUPABASE_URL}/rest/v1/${endpoint}`, { ...options, signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
        const err = await res.text();
        throw new Error(`Supabase Error: ${res.status} ${res.statusText} - ${err}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
}

const enc = encodeURIComponent;

/** Row bảng chat_messages → shape chuẩn mà giao diện chat đang dùng. */
function mapChatMessage(row) {
    if (!row) return null;
    return {
        id: String(row.id),
        from: String(row.from_id),
        to: String(row.to_id),
        content: String(row.content || ''),
        attachment: row.attachment || null,
        createdAt: row.created_at || row.createdAt || null,
    };
}

/**
 * Hàng đợi theo key cho read-modify-write số dư.
 * GIỚI HẠN: chỉ serialize trong 1 process; nhiều instance vẫn cần RPC/khoá
 * nguyên tử ở DB để tránh mất delta.
 */
const balanceLocks = new Map();
let coinRpcUnavailable = false;
function withBalanceLock(key, fn) {
    const name = String(key);
    const previous = balanceLocks.get(name) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    balanceLocks.set(name, tail);
    return run.finally(() => {
        if (balanceLocks.get(name) === tail) balanceLocks.delete(name);
    });
}

module.exports = {
    mode: USE_LOCAL ? 'local' : 'supabase',
    _withBalanceLock: withBalanceLock,

    // ==================== XU ====================
    async getCoins(userId) {
        if (USE_LOCAL) {
            const row = findOne('user_coins', { user_id: String(userId) });
            return row ? Number(row.balance) || 0 : 0;
        }
        const res = await supabaseFetch(`user_coins?user_id=eq.${enc(userId)}`);
        return res.length > 0 ? Number(res[0].balance) || 0 : 0;
    },

    /** Đọc số dư nhiều user trong 1 query (dùng cho admin overview, tránh N+1). */
    async getCoinsMap(userIds) {
        const map = new Map();
        const rows = USE_LOCAL
            ? findMany('user_coins')
            : await supabaseFetch('user_coins?select=user_id,balance');
        for (const row of rows || []) {
            const id = String(row.user_id);
            if (!userIds || userIds.has(id)) map.set(id, Number(row.balance) || 0);
        }
        return map;
    },

    async updateCoins(userId, amount) {
        const delta = Number(amount) || 0;
        if (USE_LOCAL) {
            let row = findOne('user_coins', { user_id: String(userId) });
            if (!row) {
                row = { user_id: String(userId), balance: 0 };
                table('user_coins').push(row);
            }
            row.balance = (Number(row.balance) || 0) + delta;
            if (row.balance < 0) row.balance = 0;
            persist();
            await module.exports.bumpCoinVersion(userId);
            return row.balance;
        }
        // RPC ở DB serialize được giữa nhiều process/instance; lock local giữ tương thích
        // cho các request trong process và cho deployment chưa chạy schema mới.
        return await withBalanceLock(`coin:${userId}`, async () => {
            let newBalance;
            if (!coinRpcUnavailable) {
                try {
                    const result = await supabaseFetch('rpc/increment_user_coins', 'POST', {
                        p_user_id: String(userId), p_delta: delta,
                    });
                    if (result === null || result === undefined || result === '') {
                        throw new Error('RPC increment_user_coins không trả số dư.');
                    }
                    newBalance = Number(result);
                    if (!Number.isFinite(newBalance)) throw new Error('RPC increment_user_coins trả số dư không hợp lệ.');
                } catch (error) {
                    const message = String(error && error.message || error);
                    const missingRpc = /PGRST202|Could not find the function.*increment_user_coins|function .*increment_user_coins.*(not exist|not found|schema cache)/i.test(message);
                    if (!missingRpc) throw error;
                    coinRpcUnavailable = true;
                    console.warn('[coins] RPC increment_user_coins chưa có; tạm dùng fallback read/modify/write. Chạy supabase_setup.sql để bật cộng xu atomic.');
                }
            }
            if (newBalance === undefined) {
                const rows = await supabaseFetch(`user_coins?user_id=eq.${enc(userId)}`);
                const current = rows.length > 0 ? Number(rows[0].balance) || 0 : 0;
                newBalance = Math.max(0, current + delta);
                if (rows.length === 0) {
                    await supabaseFetch('user_coins', 'POST', { user_id: String(userId), balance: newBalance });
                } else {
                    await supabaseFetch(`user_coins?user_id=eq.${enc(userId)}`, 'PATCH', { balance: newBalance });
                }
            }
            await module.exports.bumpCoinVersion(userId);
            return newBalance;
        });
    },

    /**
     * Trừ coin có điều kiện: chỉ trừ khi số dư >= amount.
     * Khoá riêng `debit:*` (không lồng vào khoá `coin:*` của updateCoins) nên
     * 2 lần mua đồng thời không cùng qua bước kiểm tra.
     */
    async tryDebitCoins(userId, amount) {
        const cost = Math.max(0, Math.floor(Number(amount) || 0));
        if (cost <= 0) return { ok: true, balance: await module.exports.getCoins(userId) };
        return await withBalanceLock(`debit:coin:${userId}`, async () => {
            const current = await module.exports.getCoins(userId);
            if (current < cost) return { ok: false, balance: current };
            return { ok: true, balance: await module.exports.updateCoins(userId, -cost) };
        });
    },

    // ==================== VCOIN (chỉ nạp mới có, 1 Vcoin = 1 coin) ====================
    async getVcoin(userId) {
        try {
            if (USE_LOCAL) {
                const row = findOne('vcoin_balances', { user_id: String(userId) });
                return row ? Number(row.balance) || 0 : 0;
            }
            const res = await supabaseFetch(`vcoin_balances?user_id=eq.${enc(userId)}`);
            return res.length > 0 ? Number(res[0].balance) || 0 : 0;
        } catch (e) {
            // Bảng chưa tạo / lỗi mạng: coi như 0 Vcoin, không làm hỏng /api/me.
            console.error('[vcoin] getVcoin thất bại:', e && e.message);
            return 0;
        }
    },

    async updateVcoin(userId, amount) {
        const delta = Number(amount) || 0;
        if (USE_LOCAL) {
            let row = findOne('vcoin_balances', { user_id: String(userId) });
            if (!row) {
                row = { user_id: String(userId), balance: 0 };
                table('vcoin_balances').push(row);
            }
            row.balance = (Number(row.balance) || 0) + delta;
            if (row.balance < 0) row.balance = 0;
            persist();
            await module.exports.bumpCoinVersion(userId);
            return row.balance;
        }
        return await withBalanceLock(`vcoin:${userId}`, async () => {
            const rows = await supabaseFetch(`vcoin_balances?user_id=eq.${enc(userId)}`);
            const current = rows.length > 0 ? Number(rows[0].balance) || 0 : 0;
            const next = Math.max(0, current + delta);
            if (rows.length === 0) {
                await supabaseFetch('vcoin_balances', 'POST', { user_id: String(userId), balance: next });
            } else {
                await supabaseFetch(`vcoin_balances?user_id=eq.${enc(userId)}`, 'PATCH', { balance: next });
            }
            await module.exports.bumpCoinVersion(userId);
            return next;
        });
    },

    /** Trừ riêng Vcoin (phí quảng cáo). Không đụng coin. */
    async tryDebitVcoin(userId, amount) {
        const cost = Math.max(0, Math.floor(Number(amount) || 0));
        const key = String(userId);
        if (cost <= 0) return { ok: true, vcoin: await module.exports.getVcoin(key) };
        return await withBalanceLock(`debit:vcoin:${key}`, async () => {
            const current = await module.exports.getVcoin(key);
            if (current < cost) return { ok: false, vcoin: current };
            return { ok: true, vcoin: await module.exports.updateVcoin(key, -cost) };
        });
    },

    /**
     * Tiêu tiền mua hàng: ưu tiên Vcoin trước, thiếu mới trừ coin.
     * Vcoin có giá trị 1:1 nhưng không rút/chuyển được nên tiêu trước để giữ coin rút được.
     * Trả { ok, vcoinSpent, coinSpent, vcoin, balance, spendable } để hoàn tiền đúng ví khi lỗi.
     */
    async tryDebitSpendable(userId, amount) {
        const cost = Math.max(0, Math.floor(Number(amount) || 0));
        const key = String(userId);
        if (cost <= 0) {
            const [vcoin, balance] = await Promise.all([
                module.exports.getVcoin(key), module.exports.getCoins(key),
            ]);
            return { ok: true, vcoinSpent: 0, coinSpent: 0, vcoin, balance, spendable: vcoin + balance };
        }
        return await withBalanceLock(`spend:${key}`, async () => {
            const [vcoin, coin] = await Promise.all([
                module.exports.getVcoin(key), module.exports.getCoins(key),
            ]);
            if (vcoin + coin < cost) return { ok: false, vcoin, balance: coin, spendable: vcoin + coin };
            const vcoinSpent = Math.min(vcoin, cost);
            const coinSpent = cost - vcoinSpent;
            const nextVcoin = vcoin - vcoinSpent;
            const nextCoin = coin - coinSpent;
            if (vcoinSpent) await module.exports.updateVcoin(key, -vcoinSpent);
            if (coinSpent) await module.exports.updateCoins(key, -coinSpent);
            return { ok: true, vcoinSpent, coinSpent, vcoin: nextVcoin, balance: nextCoin, spendable: nextVcoin + nextCoin };
        });
    },

    /** Hoàn lại đúng ví đã trừ khi giao dịch mua thất bại. */
    async creditSpent(userId, debit) {
        const v = Math.max(0, Math.floor(Number(debit && debit.vcoinSpent) || 0));
        const c = Math.max(0, Math.floor(Number(debit && debit.coinSpent) || 0));
        if (v) await module.exports.updateVcoin(userId, v);
        if (c) await module.exports.updateCoins(userId, c);
    },

    async getTopCoins(limit = 10) {
        const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
        if (USE_LOCAL) {
            return findMany('user_coins')
                .filter(r => Number(r.balance) > 0)
                .sort((a, b) => Number(b.balance) - Number(a.balance))
                .slice(0, n)
                .map(r => ({ user_id: r.user_id, balance: Number(r.balance) }));
        }
        return await supabaseFetch(`user_coins?select=user_id,balance&balance=gt.0&order=balance.desc&limit=${n}`);
    },

    // ==================== SESSION VƯỢT LINK ====================
    /**
     * Thời điểm hết hạn của session vượt link.
     * Ưu tiên cột expires_at nếu có; không có thì suy ra từ created_at:
     * link sống đến 00:00 giờ VN kế tiếp (giống link_history). Row quá cũ
     * hoặc thiếu dữ liệu ngày tạo thì coi như không hết hạn (tương thích cũ).
     */
    sessionExpiry(row) {
        if (!row) return 0;
        const explicit = Date.parse(row.expires_at);
        if (Number.isFinite(explicit)) return explicit;
        const created = Date.parse(row.created_at);
        if (!Number.isFinite(created)) return 0;
        const vn = created + 7 * 3600 * 1000;
        const nextMidnightVn = Math.floor(vn / 86400000) * 86400000 + 86400000;
        return nextMidnightVn - 7 * 3600 * 1000;
    },

    async deleteSession(sid) {
        if (USE_LOCAL) { removeRows('sessions', { id: String(sid) }); return; }
        await supabaseFetch(`sessions?id=eq.${enc(sid)}`, 'DELETE').catch(() => {});
    },

    /** Đọc session mà không xóa — dùng cho bước xác minh trình duyệt trước khi nhận xu. */
    async getSession(sid) {
        const row = USE_LOCAL
            ? (findOne('sessions', { id: String(sid) }) || null)
            : ((await supabaseFetch(`sessions?id=eq.${enc(sid)}`))[0] || null);
        // Link hết hạn: xoá luôn row và coi như không tồn tại.
        if (row && module.exports.sessionExpiry(row) && module.exports.sessionExpiry(row) <= Date.now()) {
            await module.exports.deleteSession(sid);
            return null;
        }
        return row;
    },

    async getAndDeleteSession(sid) {
        let row;
        if (USE_LOCAL) {
            row = findOne('sessions', { id: String(sid) });
            if (row) removeRows('sessions', { id: String(sid) });
        } else {
            // DELETE có trả row: 2 request claim đồng thời chỉ 1 nhận được session.
            const res = await supabaseFetch(`sessions?id=eq.${enc(sid)}`, 'DELETE');
            row = res && res.length ? res[0] : null;
        }
        // Row đã bị xoá; hết hạn thì không cho claim (trả null).
        if (row && module.exports.sessionExpiry(row) && module.exports.sessionExpiry(row) <= Date.now()) return null;
        return row || null;
    },

    async createSession(sid, userId, provider, { createdAt } = {}) {
        const row = { id: String(sid), user_id: String(userId), provider, created_at: createdAt || new Date().toISOString() };
        if (USE_LOCAL) return insert('sessions', row);
        await supabaseFetch('sessions', 'POST', row);
    },

    // ==================== GIFT CODE ====================
    async redeemGiftCode(code) {
        if (USE_LOCAL) {
            const row = findOne('gift_codes', { code: String(code), is_used: false });
            if (!row) return null;
            row.is_used = true;
            persist();
            return Number(row.amount);
        }
        // UPDATE có điều kiện is_used=false: 2 lần redeem đồng thời chỉ 1 lần trả row.
        const res = await supabaseFetch(`gift_codes?code=eq.${enc(code)}&is_used=eq.false`, 'PATCH', { is_used: true });
        if (!res || res.length === 0) return null;
        return Number(res[0].amount);
    },

    /** Trả lại giftcode khi cộng xu thất bại (redeem đã đánh dấu used). */
    async unredeemGiftCode(code) {
        if (USE_LOCAL) {
            const row = findOne('gift_codes', { code: String(code) });
            if (!row) return false;
            row.is_used = false;
            persist();
            return true;
        }
        const res = await supabaseFetch(`gift_codes?code=eq.${enc(code)}`, 'PATCH', { is_used: false });
        return !!(res && res.length);
    },

    async createGiftCode(code, amount) {
        if (USE_LOCAL) return insert('gift_codes', { code, amount: Number(amount), is_used: false, created_at: new Date().toISOString() });
        await supabaseFetch('gift_codes', 'POST', { code, amount: Number(amount) });
    },

    // ==================== GIỚI HẠN NGÀY ====================
    async checkDailyLimit(userId, provider, dateStr) {
        if (USE_LOCAL) {
            const row = findOne('daily_limits', { user_id: String(userId), provider, date_str: dateStr });
            return row ? Number(row.count) || 0 : 0;
        }
        const res = await supabaseFetch(`daily_limits?user_id=eq.${enc(userId)}&provider=eq.${enc(provider)}&date_str=eq.${enc(dateStr)}`);
        return res.length > 0 ? Number(res[0].count) || 0 : 0;
    },

    async increaseDailyLimit(userId, provider, dateStr) {
        if (USE_LOCAL) {
            let row = findOne('daily_limits', { user_id: String(userId), provider, date_str: dateStr });
            if (!row) {
                row = { user_id: String(userId), provider, date_str: dateStr, count: 0 };
                table('daily_limits').push(row);
            }
            row.count = (Number(row.count) || 0) + 1;
            persist();
            return row.count;
        }
        const current = await this.checkDailyLimit(userId, provider, dateStr);
        if (current === 0) {
            await supabaseFetch('daily_limits', 'POST', { user_id: String(userId), provider, date_str: dateStr, count: 1 });
        } else {
            await supabaseFetch(`daily_limits?user_id=eq.${enc(userId)}&provider=eq.${enc(provider)}&date_str=eq.${enc(dateStr)}`, 'PATCH', { count: current + 1 });
        }
    },

    /** Giảm 1 lượt daily đã đánh dấu - rollback khi cộng thưởng lỗi. */
    async decreaseDailyLimit(userId, provider, dateStr) {
        if (USE_LOCAL) {
            const row = findOne('daily_limits', { user_id: String(userId), provider, date_str: dateStr });
            if (!row) return 0;
            row.count = Math.max(0, (Number(row.count) || 0) - 1);
            persist();
            return row.count;
        }
        const current = await module.exports.checkDailyLimit(userId, provider, dateStr);
        if (current <= 0) return 0;
        await supabaseFetch(`daily_limits?user_id=eq.${enc(userId)}&provider=eq.${enc(provider)}&date_str=eq.${enc(dateStr)}`, 'PATCH', { count: current - 1 });
        return current - 1;
    },

    // ==================== ADMIN DISCORD ====================
    async isAdmin(userId) {
        if (USE_LOCAL) return !!findOne('admins', { user_id: String(userId) });
        const res = await supabaseFetch(`admins?user_id=eq.${enc(userId)}`);
        return res.length > 0;
    },
    async addAdmin(userId, addedBy) {
        if (USE_LOCAL) {
            if (findOne('admins', { user_id: String(userId) })) return;
            return insert('admins', { user_id: String(userId), added_by: String(addedBy || ''), created_at: new Date().toISOString() });
        }
        await supabaseFetch('admins', 'POST', { user_id: String(userId), added_by: String(addedBy || '') });
    },
    async removeAdmin(userId) {
        if (USE_LOCAL) return removeRows('admins', { user_id: String(userId) });
        await supabaseFetch(`admins?user_id=eq.${enc(userId)}`, 'DELETE');
    },
    async listAdmins() {
        if (USE_LOCAL) return findMany('admins');
        return await supabaseFetch('admins?select=*');
    },

    // ==================== KV ====================
    async getKv(key) {
        if (USE_LOCAL) {
            const row = findOne('kv', { key: String(key) });
            return row ? row.value : null;
        }
        const res = await supabaseFetch(`kv?key=eq.${enc(key)}`);
        return res.length > 0 ? res[0].value : null;
    },
    async setKv(key, value) {
        if (USE_LOCAL) {
            let row = findOne('kv', { key: String(key) });
            if (!row) {
                row = { key: String(key), value: String(value) };
                table('kv').push(row);
            } else {
                row.value = String(value);
            }
            persist();
            return;
        }
        const res = await supabaseFetch(`kv?key=eq.${enc(key)}`);
        if (res.length === 0) await supabaseFetch('kv', 'POST', { key: String(key), value: String(value) });
        else await supabaseFetch(`kv?key=eq.${enc(key)}`, 'PATCH', { value: String(value) });
    },
        /**
     * Claim KV nguyên tử: chỉ ghi newValue khi giá trị hiện tại vẫn = expectedValue.
     * Dùng cho token một lần dùng: hai request đồng thời chỉ 1 request thắng.
     */
    async claimKv(key, expectedValue, newValue) {
        if (USE_LOCAL) {
            const row = findOne('kv', { key: String(key) });
            if (!row || row.value !== String(expectedValue)) return false;
            row.value = String(newValue);
            persist();
            return true;
        }
        const filter = `kv?key=eq.${enc(String(key))}&value=eq.${enc(String(expectedValue))}`;
        const res = await supabaseFetch(filter, 'PATCH', { value: String(newValue) });
        return Array.isArray(res) && res.length > 0;
    },

    /** Ghi KV chỉ khi key CHƯA tồn tại (insert-if-absent). Dùng để claim slug nguyên tử: trả true nếu thắng. */
    async insertKvExclusive(key, value) {
        const k = String(key);
        if (USE_LOCAL) {
            const row = findOne('kv', { key: k });
            if (row) return false;
            insertRow('kv', { key: k, value: String(value) });
            return true;
        }
        try {
            const res = await supabaseFetch('kv?on_conflict=key', 'POST', { key: k, value: String(value) }, { Prefer: 'return=representation,resolution=ignore-duplicates' });
            return Array.isArray(res) && res.length > 0;
        } catch (e) {
            // Conflict (đã có row) -> mất claim, không phải lỗi mạng
            if (/409|duplicate/i.test(String(e.message || ''))) return false;
            throw e;
        }
    },

    /** Xoá hẳn 1 key KV (dọn hết hạn không để lại row rỗng). */
    async deleteKv(key) {
        if (USE_LOCAL) {
            removeRows('kv', { key: String(key) });
            return;
        }
        await supabaseFetch(`kv?key=eq.${enc(key)}`, 'DELETE');
    },
    /** Tăng nhãn coin của 1 user; web âm thầm so sánh nhãn và reload khi khác nhau. */
    async bumpCoinVersion(userId) {
        try {
            const key = COIN_VERSION_PREFIX + String(userId);
            const current = Number(await module.exports.getKv(key)) || 0;
            await module.exports.setKv(key, String(current + 1));
        } catch (e) { /* không làm hỏng giao dịch coin */ }
    },
    async getCoinVersion(userId) {
        try { return String(await module.exports.getKv(COIN_VERSION_PREFIX + String(userId)) || '0'); }
        catch (e) { return '0'; }
    },
    /** Liệt kê KV theo prefix (dùng để tìm Discord theo tên, kể cả tên lạ). */
    async listKv(prefix = '') {
        const p = String(prefix || '');
        if (USE_LOCAL) {
            return table('kv')
                .filter(row => !p || String(row.key).startsWith(p))
                .map(row => ({ key: String(row.key), value: row.value }));
        }
        const filter = p ? `&key=like.${enc(`${p}%`)}` : '';
        const rows = await supabaseFetch(`kv?select=key,value${filter}`);
        return (rows || []).map(row => ({ key: String(row.key), value: row.value }));
    },

    // ==================== WEB USER ====================
    async createWebUser(user) {
        const record = {
            id: user.id,
            username: user.username,
            username_lower: user.username.toLowerCase(),
            password_hash: user.password_hash,
            link_token: user.link_token,
            // hash là giá trị dùng để xác thực; token plaintext chỉ để hiển thị cho user.
            link_token_hash: user.link_token_hash || (user.link_token ? sha256(user.link_token) : null),
            link_token_expires_at: user.link_token_expires_at
                || (user.link_token ? new Date(Date.now() + LINK_TOKEN_TTL_MS).toISOString() : null),
            twofa_enabled: !!user.twofa_enabled,
            twofa_secret: user.twofa_secret || null,
            twofa_failed_attempts: Number(user.twofa_failed_attempts) || 0,
            twofa_lock_until: user.twofa_lock_until || null,
            discord_id: user.discord_id || null,
            created_at: user.created_at || new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        if (USE_LOCAL) return insert('web_users', record);
        const res = await supabaseFetch('web_users', 'POST', record);
        return res && res[0];
    },

    async getWebUserById(id) {
        if (USE_LOCAL) return findOne('web_users', { id: String(id) });
        const res = await supabaseFetch(`web_users?id=eq.${enc(id)}`);
        return res.length ? res[0] : null;
    },

    async getWebUserByUsername(username) {
        if (USE_LOCAL) return findOne('web_users', { username_lower: String(username).toLowerCase() });
        const res = await supabaseFetch(`web_users?username_lower=eq.${enc(String(username).toLowerCase())}`);
        return res.length ? res[0] : null;
    },

    async getWebUserByLinkToken(token) {
        const raw = String(token == null ? '' : token);
        if (!raw) return null;
        const hash = sha256(raw);

        if (USE_LOCAL) {
            // Token không có hạn riêng: chỉ mất hiệu lực khi user reset/tạo token mới.
            return findOne('web_users', { link_token_hash: hash })
                || findOne('web_users', { link_token: raw }); // fallback cho row cũ chưa backfill hash
        }
        let user = null;
        try {
            const res = await supabaseFetch(`web_users?link_token_hash=eq.${enc(hash)}`);
            user = res.length ? res[0] : null;
        } catch (e) {
            user = null; // DB cũ chưa có cột hash: thử fallback bên dưới
        }
        if (!user) {
            try {
                const legacy = await supabaseFetch(`web_users?link_token=eq.${enc(raw)}`);
                user = legacy.length ? legacy[0] : null;
            } catch (e) { user = null; }
        }
        return user;
    },

    /** Cấp token mới: ghi đè hash => token cũ vô hiệu ngay. Không đặt hạn. */
    async rotateLinkToken(userId) {
        const token = await generateUniqueLinkToken(module.exports);
        const user = await module.exports.updateWebUser(userId, {
            link_token: token,
            link_token_hash: sha256(token),
            link_token_expires_at: null,
        });
        return { token, expiresAt: null, user };
    },

    async getWebUserByDiscordId(discordId) {
        if (USE_LOCAL) return findOne('web_users', { discord_id: String(discordId) });
        const res = await supabaseFetch(`web_users?discord_id=eq.${enc(discordId)}`);
        return res.length ? res[0] : null;
    },

    async updateWebUser(id, patch) {
        const data = { ...patch, updated_at: new Date().toISOString() };
        if (USE_LOCAL) {
            const rows = patchRows('web_users', { id: String(id) }, data);
            return rows[0] || null;
        }
        const res = await supabaseFetch(`web_users?id=eq.${enc(id)}`, 'PATCH', data);
        return res && res[0];
    },

    async listWebUsers(limit = 500) {
        const n = Math.min(2000, Math.max(1, parseInt(limit, 10) || 500));
        if (USE_LOCAL) {
            return [...table('web_users')]
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        return await supabaseFetch(`web_users?select=*&order=created_at.desc&limit=${n}`);
    },

    /**
     * Tìm web user theo username / id / discord_id (không phân biệt hoa thường).
     * Query rỗng trả user mới nhất. Giới hạn tối đa 50 dòng.
     */
    async searchWebUsers(query, limit = 20) {
        const n = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
        const q = String(query || '').trim().toLowerCase();
        if (!q) return await module.exports.listWebUsers(n);
        if (USE_LOCAL) {
            return [...table('web_users')]
                .filter(u => String(u.username || '').toLowerCase().includes(q)
                    || String(u.id || '').toLowerCase().includes(q)
                    || String(u.discord_id || '').toLowerCase().includes(q))
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        // Không strip ký tự khỏi dữ liệu: chỉ bỏ ký tự phá cú pháp PostgREST và
        // escape wildcard của ilike (%, _) để username "foo_bar" vẫn khớp đúng.
        const safe = q.replace(/[(),*]/g, ' ').replace(/([\\%_])/g, '\\$1').trim();
        if (!safe) return await module.exports.listWebUsers(n);
        const pattern = enc(`*${safe}*`);
        return await supabaseFetch(`web_users?select=*&or=(username.ilike.${pattern},id.ilike.${pattern},discord_id.ilike.${pattern})&order=created_at.desc&limit=${n}`);
    },

    async getWebUsersByIds(ids) {
        const list = [...new Set((ids || []).filter(Boolean).map(String))];
        if (!list.length) return [];
        if (USE_LOCAL) return findMany('web_users').filter(u => list.includes(String(u.id)));
        return await supabaseFetch(`web_users?select=*&id=in.(${list.map(enc).join(',')})`);
    },

    async getWebUsersByDiscordIds(ids) {
        const list = [...new Set((ids || []).filter(Boolean).map(String))];
        if (!list.length) return [];
        if (USE_LOCAL) return findMany('web_users').filter(u => list.includes(String(u.discord_id)));
        return await supabaseFetch(`web_users?select=*&discord_id=in.(${list.map(enc).join(',')})`);
    },

    // ==================== WEB SESSION ====================
    async createWebSession(id, userId, expiresAt) {
        const record = { id, user_id: String(userId), expires_at: expiresAt, created_at: new Date().toISOString() };
        if (USE_LOCAL) return insert('web_sessions', record);
        const res = await supabaseFetch('web_sessions', 'POST', record);
        return res && res[0];
    },

    async getWebSession(id) {
        if (USE_LOCAL) {
            const row = findOne('web_sessions', { id: String(id) });
            if (!row) return null;
            if (new Date(row.expires_at).getTime() < Date.now()) {
                removeRows('web_sessions', { id: String(id) });
                return null;
            }
            return row;
        }
        const res = await supabaseFetch(`web_sessions?id=eq.${enc(id)}`);
        if (!res.length) return null;
        if (new Date(res[0].expires_at).getTime() < Date.now()) {
            await supabaseFetch(`web_sessions?id=eq.${enc(id)}`, 'DELETE');
            return null;
        }
        return res[0];
    },

    async deleteWebSession(id) {
        if (USE_LOCAL) return removeRows('web_sessions', { id: String(id) });
        await supabaseFetch(`web_sessions?id=eq.${enc(id)}`, 'DELETE');
    },

    async deleteWebSessionsForUser(userId, exceptId = null) {
        if (USE_LOCAL) {
            const db = localDb();
            const before = db.web_sessions.length;
            db.web_sessions = db.web_sessions.filter(s => String(s.user_id) !== String(userId) || (exceptId && s.id === exceptId));
            if (db.web_sessions.length !== before) persist();
            return;
        }
        const suffix = exceptId ? `&id=neq.${enc(exceptId)}` : '';
        await supabaseFetch(`web_sessions?user_id=eq.${enc(userId)}${suffix}`, 'DELETE');
    },

    // ==================== LINK STATS (BXH vượt link) ====================
    async incrementLinkCount(userId, period) {
        if (USE_LOCAL) {
            let row = findOne('link_stats', { user_id: String(userId), period: String(period) });
            if (!row) {
                row = { user_id: String(userId), period: String(period), count: 0, updated_at: new Date().toISOString() };
                table('link_stats').push(row);
            }
            row.count = (Number(row.count) || 0) + 1;
            row.updated_at = new Date().toISOString();
            persist();
            return row.count;
        }
        const res = await supabaseFetch(`link_stats?user_id=eq.${enc(userId)}&period=eq.${enc(period)}`);
        if (!res.length) {
            await supabaseFetch('link_stats', 'POST', { user_id: String(userId), period: String(period), count: 1, updated_at: new Date().toISOString() });
            return 1;
        }
        const next = (Number(res[0].count) || 0) + 1;
        await supabaseFetch(`link_stats?user_id=eq.${enc(userId)}&period=eq.${enc(period)}`, 'PATCH', { count: next, updated_at: new Date().toISOString() });
        return next;
    },

    async getLinkCount(userId, period) {
        if (USE_LOCAL) {
            const row = findOne('link_stats', { user_id: String(userId), period: String(period) });
            return row ? Number(row.count) || 0 : 0;
        }
        const res = await supabaseFetch(`link_stats?user_id=eq.${enc(userId)}&period=eq.${enc(period)}`);
        return res.length ? Number(res[0].count) || 0 : 0;
    },

    /** BXH tuần: mặc định chỉ lấy user có >=5 link. Truyền minCount=0 để lấy mọi người. */
    async getLinkLeaderboard(period, limit = 10, minCount = 5) {
        const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
        const min = Math.max(0, parseInt(minCount, 10) || 0);
        if (USE_LOCAL) {
            return findMany('link_stats', { period: String(period) })
                .filter(r => Number(r.count) >= Math.max(1, min))
                .sort((a, b) => Number(b.count) - Number(a.count))
                .slice(0, n)
                .map(r => ({ user_id: r.user_id, period: r.period, count: Number(r.count) }));
        }
        const countFilter = min > 0 ? `count=gte.${min}` : 'count=gt.0';
        return await supabaseFetch(`link_stats?select=user_id,period,count&period=eq.${enc(period)}&${countFilter}&order=count.desc&limit=${n}`);
    },

    /** Gộp số link của key cũ (web_<id>) sang key mới (discord id) trong 1 kỳ. */
    async mergeLinkStats(fromKey, toKey, period) {
        if (String(fromKey) === String(toKey)) return;
        if (USE_LOCAL) {
            const from = findOne('link_stats', { user_id: String(fromKey), period: String(period) });
            if (!from || Number(from.count) <= 0) return;
            let to = findOne('link_stats', { user_id: String(toKey), period: String(period) });
            if (!to) {
                to = { user_id: String(toKey), period: String(period), count: 0, updated_at: new Date().toISOString() };
                table('link_stats').push(to);
            }
            to.count = (Number(to.count) || 0) + Number(from.count);
            to.updated_at = new Date().toISOString();
            from.count = 0;
            persist();
            return;
        }
        const from = await supabaseFetch(`link_stats?user_id=eq.${enc(fromKey)}&period=eq.${enc(period)}`);
        if (!from.length || Number(from[0].count) <= 0) return;
        const to = await supabaseFetch(`link_stats?user_id=eq.${enc(toKey)}&period=eq.${enc(period)}`);
        const merged = (to.length ? Number(to[0].count) || 0 : 0) + Number(from[0].count);
        if (!to.length) await supabaseFetch('link_stats', 'POST', { user_id: String(toKey), period: String(period), count: merged, updated_at: new Date().toISOString() });
        else await supabaseFetch(`link_stats?user_id=eq.${enc(toKey)}&period=eq.${enc(period)}`, 'PATCH', { count: merged, updated_at: new Date().toISOString() });
        await supabaseFetch(`link_stats?user_id=eq.${enc(fromKey)}&period=eq.${enc(period)}`, 'PATCH', { count: 0 });
    },
    // ==================== SHOP ITEMS ====================
    async createShopItem(item) {
        const record = {
            id: item.id,
            name: item.name,
            description: item.description || '',
            price: Number(item.price) || 0,
            logo_url: item.logo_url || '',
            category: item.category || 'shop',
            gist_id: item.gist_id || null,
            gist_filename: item.gist_filename || null,
            stock: Number(item.stock) || 0,
            stock_content: item.stock_content || null,
            active: item.active !== false,
            // Marketplace: sản phẩm thuộc shop của seller (null = item/admin cũ)
            shop_id: item.shop_id || null,
            currency: item.currency === 'acoin' ? 'acoin' : 'coin',
            price_value: item.price_value === undefined ? Number(item.price) || 0 : Number(item.price_value) || 0,
            max_lines: Math.min(2000, Math.max(1, parseInt(item.max_lines, 10) || 2000)),
            line_count: Number(item.line_count) || 0,
            created_by: item.created_by || null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        if (USE_LOCAL) return insert('shop_items', record);
        const res = await supabaseFetch('shop_items', 'POST', record);
        return res && res[0];
    },

    async getShopItems(activeOnly = true) {
        if (USE_LOCAL) {
            return [...table('shop_items')]
                .filter(i => !activeOnly || i.active !== false)
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        }
        const filter = activeOnly ? '&active=eq.true' : '';
        return await supabaseFetch(`shop_items?select=*${filter}&order=created_at.desc`);
    },

    async getShopItem(id) {
        if (USE_LOCAL) return findOne('shop_items', { id: String(id) });
        const res = await supabaseFetch(`shop_items?id=eq.${enc(id)}`);
        return res.length ? res[0] : null;
    },

    /** Sản phẩm của 1 user-shop (không lẫn item/admin). */
    async getShopItemsByShop(shopId, activeOnly = true) {
        if (USE_LOCAL) {
            return findMany('shop_items', { shop_id: String(shopId) })
                .filter(i => !activeOnly || i.active !== false)
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        }
        const filter = `shop_id=eq.${encodeURIComponent(String(shopId))}${activeOnly ? '&active=eq.true' : ''}`;
        return await supabaseFetch(`shop_items?select=*&${filter}&order=created_at.desc`);
    },

    async updateShopItem(id, patch) {
        const data = { ...patch, updated_at: new Date().toISOString() };
        if (USE_LOCAL) {
            const rows = patchRows('shop_items', { id: String(id) }, data);
            return rows[0] || null;
        }
        const res = await supabaseFetch(`shop_items?id=eq.${enc(id)}`, 'PATCH', data);
        return res && res[0];
    },

    async deleteShopItem(id) {
        if (USE_LOCAL) return removeRows('shop_items', { id: String(id) });
        await supabaseFetch(`shop_items?id=eq.${enc(id)}`, 'DELETE');
    },

    // ==================== PURCHASES ====================
    async createPurchase(purchase) {
        const record = {
            id: purchase.id,
            web_user_id: String(purchase.web_user_id),
            item_id: String(purchase.item_id),
            item_name: purchase.item_name,
            quantity: Number(purchase.quantity) || 1,
            unit_price: Number(purchase.unit_price) || 0,
            total_price: Number(purchase.total_price) || 0,
            accounts: purchase.accounts || '',
            created_at: new Date().toISOString(),
        };
        // Chỉ gửi khi có để DB cũ chưa chạy ALTER vẫn mua hàng thường được.
        if (purchase.api_order_id !== undefined) record.api_order_id = String(purchase.api_order_id || '');
        if (USE_LOCAL) return insert('purchases', record);
        const res = await supabaseFetch('purchases', 'POST', record);
        return res && res[0];
    },

    /** Cập nhật đơn đã tạo (dùng cho đơn API trả tài khoản sau khi mua). */
    async updatePurchase(id, patch = {}) {
        const data = {};
        if (patch.accounts !== undefined) data.accounts = String(patch.accounts || '');
        if (patch.api_order_id !== undefined) data.api_order_id = String(patch.api_order_id || '');
        if (!Object.keys(data).length) return null;
        if (USE_LOCAL) {
            const rows = patchRows('purchases', { id: String(id) }, data);
            return rows[0] || null;
        }
        const res = await supabaseFetch(`purchases?id=eq.${enc(id)}`, 'PATCH', data);
        return res && res[0];
    },

    async getPurchasesByUser(webUserId, limit = 100) {
        const n = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
        if (USE_LOCAL) {
            return findMany('purchases', { web_user_id: String(webUserId) })
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        return await supabaseFetch(`purchases?select=*&web_user_id=eq.${enc(webUserId)}&order=created_at.desc&limit=${n}`);
    },

    async getAllPurchases(limit = 200) {
        const n = Math.min(1000, Math.max(1, parseInt(limit, 10) || 200));
        if (USE_LOCAL) {
            return [...table('purchases')]
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        return await supabaseFetch(`purchases?select=*&order=created_at.desc&limit=${n}`);
    },

    // ==================== TRANSFERS ====================
    async createTransfer(transfer) {
        const record = {
            id: transfer.id,
            from_user_id: String(transfer.from_user_id),
            from_label: transfer.from_label || '',
            to_label: transfer.to_label || '',
            to_balance_key: String(transfer.to_balance_key || ''),
            amount: Number(transfer.amount) || 0,
            fee: Number(transfer.fee) || 0,
            created_at: new Date().toISOString(),
        };
        if (USE_LOCAL) return insert('transfers', record);
        const res = await supabaseFetch('transfers', 'POST', record);
        return res && res[0];
    },

    async getTransfersByUser(webUserId, limit = 50) {
        const n = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
        if (USE_LOCAL) {
            return findMany('transfers', { from_user_id: String(webUserId) })
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        return await supabaseFetch(`transfers?select=*&from_user_id=eq.${enc(webUserId)}&order=created_at.desc&limit=${n}`);
    },

    // ==================== PAYOUTS ====================
    async createPayout(payout) {
        const record = {
            id: payout.id,
            period: String(payout.period),
            total: Number(payout.total) || 0,
            details: typeof payout.details === 'string' ? payout.details : JSON.stringify(payout.details || []),
            created_at: new Date().toISOString(),
        };
        if (USE_LOCAL) return insert('payouts', record);
        const res = await supabaseFetch('payouts', 'POST', record);
        return res && res[0];
    },

    async getPayouts(limit = 50) {
        const n = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
        if (USE_LOCAL) {
            return [...table('payouts')]
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        return await supabaseFetch(`payouts?select=*&order=created_at.desc&limit=${n}`);
    },

    // ==================== BXH VƯỢT LINK TỔNG (mọi kỳ) ====================
    /** Tổng số link đã vượt của 1 user qua mọi kỳ (dùng để mở quà VMOS free). */
    async getAllTimeLinkCount(userId) {
        const key = String(userId);
        let rows;
        if (USE_LOCAL) {
            rows = findMany('link_stats', { user_id: key });
        } else {
            rows = await supabaseFetch(`link_stats?select=count&user_id=eq.${encodeURIComponent(key)}&limit=5000`);
        }
        return (rows || []).reduce((sum, row) => sum + (Number(row.count) || 0), 0);
    },

    async getAllTimeLinkLeaderboard(limit = 10) {
        const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
        let rows;
        if (USE_LOCAL) {
            rows = findMany('link_stats');
        } else {
            rows = await supabaseFetch('link_stats?select=user_id,count&limit=5000');
        }
        const totals = new Map();
        for (const row of rows || []) {
            const key = String(row.user_id);
            totals.set(key, (totals.get(key) || 0) + (Number(row.count) || 0));
        }
        return [...totals.entries()]
            .filter(([, count]) => count > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, n)
            .map(([user_id, count]) => ({ user_id, count }));
    },

    // ==================== PLUGIN MODULE ====================
    async createPlugin(plugin) {
        const record = {
            id: plugin.id,
            name: plugin.name,
            source_url: plugin.source_url || '',
            gist_id: plugin.gist_id || null,
            gist_filename: plugin.gist_filename || null,
            enabled: plugin.enabled !== false,
            last_loaded_at: plugin.last_loaded_at || null,
            error: plugin.error || null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        if (USE_LOCAL) return insert('plugins', record);
        const res = await supabaseFetch('plugins', 'POST', record);
        return res && res[0];
    },

    async getPlugin(id) {
        if (USE_LOCAL) return findOne('plugins', { id: String(id) });
        const res = await supabaseFetch(`plugins?id=eq.${enc(id)}`);
        return res.length ? res[0] : null;
    },

    async getPlugins(limit = 100) {
        const n = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
        if (USE_LOCAL) {
            return [...table('plugins')]
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .slice(0, n);
        }
        return await supabaseFetch(`plugins?select=*&order=created_at.desc&limit=${n}`);
    },

    async updatePlugin(id, patch) {
        const data = { ...patch, updated_at: new Date().toISOString() };
        if (USE_LOCAL) {
            const rows = patchRows('plugins', { id: String(id) }, data);
            return rows[0] || null;
        }
        const res = await supabaseFetch(`plugins?id=eq.${enc(id)}`, 'PATCH', data);
        return res && res[0];
    },

    async deletePlugin(id) {
        if (USE_LOCAL) return removeRows('plugins', { id: String(id) });
        await supabaseFetch(`plugins?id=eq.${enc(id)}`, 'DELETE');
    },

    // ==================== SELLER / MARKETPLACE ====================
    async getSeller(userId) {
        return await getRow('sellers', { user_id: String(userId) });
    },
    async upsertSeller(seller) {
        const row = {
            user_id: String(seller.user_id),
            status: seller.status || 'pending',
            note: seller.note || '',
            created_at: seller.created_at || new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        return await upsertRow('sellers', { user_id: row.user_id }, row);
    },
    async updateSeller(userId, patch) {
        const rows = await patchRowsGeneric('sellers', { user_id: String(userId) }, { ...patch, updated_at: new Date().toISOString() });
        return rows && rows[0];
    },
    async listSellers() {
        return await listRows('sellers', {}, 'created_at.desc', 2000);
    },
    async deleteSeller(userId) {
        return await removeRowsGeneric('sellers', { user_id: String(userId) });
    },

    async createShop(record) {
        const row = {
            id: record.id,
            owner_id: String(record.owner_id),
            name: record.name,
            description: record.description || '',
            logo_url: record.logo_url || '',
            background_url: record.background_url || '',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        return await insertRow('shops', row);
    },
    async getShop(id) {
        return await getRow('shops', { id: String(id) });
    },
    async getShopsByOwner(userId) {
        return await listRows('shops', { owner_id: String(userId) }, 'created_at.desc', 200);
    },
    async listShops() {
        return await listRows('shops', {}, 'created_at.desc', 2000);
    },
    async updateShop(id, patch) {
        const rows = await patchRowsGeneric('shops', { id: String(id) }, { ...patch, updated_at: new Date().toISOString() });
        return rows && rows[0];
    },
    async deleteShop(id) {
        return await removeRowsGeneric('shops', { id: String(id) });
    },

    async createOrder(record) {
        const row = {
            id: record.id,
            buyer_id: String(record.buyer_id),
            seller_id: String(record.seller_id),
            shop_id: String(record.shop_id),
            shop_name: record.shop_name || '',
            product_id: String(record.product_id),
            item_name: record.item_name || '',
            quantity: Number(record.quantity) || 1,
            total: Number(record.total) || 0,
            currency: record.currency === 'acoin' ? 'acoin' : 'coin',
            status: record.status || 'pending',
            viewed: !!record.viewed,
            payout_state: record.payout_state || 'pending',
            seller_amount: Number(record.seller_amount) || 0,
            hold_until: record.hold_until || null,
            accounts: record.accounts || '',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        return await insertRow('orders', row);
    },
    async getOrder(id) {
        return await getRow('orders', { id: String(id) });
    },
    async listOrders(filter = {}, limit = 2000) {
        return await listRows('orders', filter, 'created_at.desc', limit);
    },
    async updateOrder(id, patch) {
        const rows = await patchRowsGeneric('orders', { id: String(id) }, { ...patch, updated_at: new Date().toISOString() });
        return rows && rows[0];
    },

    /** PATCH order có điều kiện (vd payout_state/status cũ); null nếu request khác đã claim. */
    async patchOrderIf(id, expected = {}, patch = {}) {
        const rows = await patchRowsGeneric('orders', { id: String(id), ...expected }, {
            ...patch, updated_at: new Date().toISOString(),
        });
        return rows && rows[0] ? rows[0] : null;
    },

    async createReview(record) {
        const row = {
            id: record.id,
            shop_id: String(record.shop_id),
            product_id: String(record.product_id),
            order_id: String(record.order_id),
            buyer_id: String(record.buyer_id),
            stars: Number(record.stars) || 0,
            content: String(record.content || ''),
            status: record.status || 'visible',
            admin_reply: record.admin_reply || null,
            appealed: !!record.appealed,
            appeal_reason: record.appeal_reason || null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        return await insertRow('reviews', row);
    },
    async getReview(id) {
        return await getRow('reviews', { id: String(id) });
    },
    async listReviews(filter = {}) {
        return await listRows('reviews', filter, 'created_at.desc', 2000);
    },
    async updateReview(id, patch) {
        const rows = await patchRowsGeneric('reviews', { id: String(id) }, { ...patch, updated_at: new Date().toISOString() });
        return rows && rows[0];
    },

    async createComplaint(record) {
        const row = {
            id: record.id,
            order_id: String(record.order_id),
            shop_id: String(record.shop_id),
            seller_id: String(record.seller_id),
            buyer_id: String(record.buyer_id),
            reason: String(record.reason || ''),
            status: record.status || 'pending',
            note: record.note || null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        return await insertRow('complaints', row);
    },
    async getComplaint(id) {
        return await getRow('complaints', { id: String(id) });
    },
    async listComplaints(filter = {}) {
        return await listRows('complaints', filter, 'created_at.desc', 2000);
    },
    async updateComplaint(id, patch) {
        const rows = await patchRowsGeneric('complaints', { id: String(id) }, { ...patch, updated_at: new Date().toISOString() });
        return rows && rows[0];
    },

    // ==================== ACOIN ====================
    async getAcoin(userId) {
        if (USE_LOCAL) {
            const row = findOne('acoin_balances', { user_id: String(userId) });
            return row ? Number(row.balance) || 0 : 0;
        }
        const res = await supabaseFetch(`acoin_balances?select=balance&user_id=eq.${enc(userId)}`);
        return res.length ? Number(res[0].balance) || 0 : 0;
    },
    async updateAcoin(userId, amount) {
        const delta = Number(amount) || 0;
        if (USE_LOCAL) {
            let row = findOne('acoin_balances', { user_id: String(userId) });
            if (!row) {
                row = { user_id: String(userId), balance: 0, updated_at: new Date().toISOString() };
                table('acoin_balances').push(row);
            }
            row.balance = Math.max(0, (Number(row.balance) || 0) + delta);
            row.updated_at = new Date().toISOString();
            persist();
            return row.balance;
        }
        // Cùng cơ chế khoá theo key với coin (chỉ trong process).
        return await withBalanceLock(`acoin:${userId}`, async () => {
            const res = await supabaseFetch(`acoin_balances?select=balance&user_id=eq.${enc(userId)}`);
            const next = Math.max(0, (res.length ? Number(res[0].balance) || 0 : 0) + delta);
            if (!res.length) await supabaseFetch('acoin_balances', 'POST', { user_id: String(userId), balance: next });
            else await supabaseFetch(`acoin_balances?user_id=eq.${enc(userId)}`, 'PATCH', { balance: next });
            return next;
        });
    },

    /** Trừ ACOIN có điều kiện (đủ số dư mới trừ), cùng cơ chế khoá với coin. */
    async tryDebitAcoin(userId, amount) {
        const cost = Math.max(0, Math.floor(Number(amount) || 0));
        if (cost <= 0) return { ok: true, balance: await module.exports.getAcoin(userId) };
        return await withBalanceLock(`debit:acoin:${userId}`, async () => {
            const current = await module.exports.getAcoin(userId);
            if (current < cost) return { ok: false, balance: current };
            return { ok: true, balance: await module.exports.updateAcoin(userId, -cost) };
        });
    },

    /** BXH ACOIN: lấy từ acoin_balances, chỉ user có số dư > 0. */
    async getTopAcoin(limit = 10) {
        const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
        if (USE_LOCAL) {
            return findMany('acoin_balances')
                .filter(r => Number(r.balance) > 0)
                .sort((a, b) => Number(b.balance) - Number(a.balance))
                .slice(0, n)
                .map(r => ({ user_id: r.user_id, balance: Number(r.balance) }));
        }
        return await supabaseFetch(`acoin_balances?select=user_id,balance&balance=gt.0&order=balance.desc&limit=${n}`);
    },

    // ==================== GMAIL TASKS (duyệt thủ công) ====================
    async addGmailTask(task) {
        return await insertRow('gmail_tasks', task);
    },

    async getGmailTask(id) {
        return await getRow('gmail_tasks', { id: String(id) });
    },

    async updateGmailTask(id, patch) {
        const rows = await patchRowsGeneric('gmail_tasks', { id: String(id) }, patch);
        return (rows && rows[0]) || null;
    },

    async listGmailTasks(limit = 500) {
        return await listRows('gmail_tasks', {}, 'created_at.desc', limit);
    },

    // ==================== CARD2K (ĐỔI THẺ) ====================
    async createCardOrder(row) {
        return await insertRow('card2k_orders', row);
    },
    async getCardOrderByRequest(requestId) {
        return await getRow('card2k_orders', { request_id: String(requestId) });
    },
    async getCardOrderByCard(code, serial) {
        return await getRow('card2k_orders', { code: String(code), serial: String(serial) });
    },
    async listCardOrders(filter = {}, limit = 100) {
        return await listRows('card2k_orders', filter, 'created_at.desc', limit);
    },
    async updateCardOrder(id, patch) {
        const rows = await patchRowsGeneric('card2k_orders', { id: String(id) }, {
            ...patch, updated_at: new Date().toISOString(),
        });
        return rows && rows[0];
    },
    /**
     * Claim đơn thẻ có điều kiện pending -> processing (chống webhook trùng).
     * Trả row vừa claim, hoặc null nếu request khác đã claim trước.
     */
    async claimCardOrder(id, patch = {}) {
        const rows = await patchRowsGeneric('card2k_orders', { id: String(id), status: 'pending' }, {
            ...patch, status: 'processing', updated_at: new Date().toISOString(),
        });
        return rows && rows[0] ? rows[0] : null;
    },

    // ==================== CARD2K (NẠP NGÂN HÀNG) ====================
    async createCardDeposit(row) {
        return await insertRow('card2k_deposits', row);
    },
    async getCardDepositByCode(code) {
        return await getRow('card2k_deposits', { code: String(code) });
    },
    async listCardDeposits(filter = {}, limit = 100) {
        return await listRows('card2k_deposits', filter, 'created_at.desc', limit);
    },
    async updateCardDeposit(id, patch) {
        const rows = await patchRowsGeneric('card2k_deposits', { id: String(id) }, {
            ...patch, updated_at: new Date().toISOString(),
        });
        return rows && rows[0];
    },
    /** Claim deposit có điều kiện pending -> processing (chống callback trùng). */
    async claimCardDeposit(id, patch = {}) {
        const rows = await patchRowsGeneric('card2k_deposits', { id: String(id), status: 'pending' }, {
            ...patch, status: 'processing', updated_at: new Date().toISOString(),
        });
        return rows && rows[0] ? rows[0] : null;
    },

    // ==================== LỊCH SỬ LINK (tồn tại đến 00:00 giờ VN) ====================
    /** Ghi ngay khi bấm "Vượt link", kể cả khi chưa nhận xu. */
    async createLinkHistory(row) {
        return await insertRow('link_history', {
            status: 'pending',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...row,
        });
    },

    async listLinkHistory(filter = {}, limit = 200) {
        return await listRows('link_history', filter, 'created_at.desc', limit);
    },

    async getLinkHistoryBySid(sid) {
        return await getRow('link_history', { sid: String(sid) });
    },

    async updateLinkHistoryBySid(sid, patch) {
        if (!sid) return null;
        const rows = await patchRowsGeneric('link_history', { sid: String(sid) }, {
            ...patch, updated_at: new Date().toISOString(),
        });
        return rows && rows[0];
    },

    /** Dọn các link đã quá 00:00; chạy định kỳ và mỗi lần đọc lịch sử. */
    async deleteExpiredLinkHistory(nowMs = Date.now()) {
        const rows = await listRows('link_history', {}, null, 5000);
        const expired = rows.filter(row => !row.expires_at || Date.parse(row.expires_at) <= nowMs);
        for (const row of expired) {
            await removeRowsGeneric('link_history', { id: row.id });
        }
        return expired.length;
    },

    /** Tạo advertisers task (tạm thời, TTL 1-15 ngày). Chỉ ghi cột có trong bảng. */
    async createAdvertisersTask(row) {
        return await insertRow('advertisers_tasks', {
            created_at: new Date().toISOString(),
            completed: 0,
            total_traffic: 0,
            ...row,
        });
    },

    async listAdvertisersTasks(filter = {}, limit = 200) {
        return await listRows('advertisers_tasks', filter, 'created_at.desc', limit);
    },

    async getAdvertisersTask(id) {
        if (!id) return null;
        return await getRow('advertisers_tasks', { id: String(id) });
    },

    // ==================== PUBLISHER LINKS (link rút gọn) ====================
    /** Tạo link publisher: code rút gọn trỏ về link gốc của publisher. */
    async createPublisherLink(row) {
        return await insertRow('publisher_links', {
            created_at: new Date().toISOString(),
            clicks: 0,
            ...row,
        });
    },

    async listPublisherLinks(filter = {}, limit = 200) {
        return await listRows('publisher_links', filter, 'created_at.desc', limit);
    },

    async getPublisherLinkByCode(code) {
        const value = String(code || '').trim();
        if (!value) return null;
        return await getRow('publisher_links', { code: value });
    },

    async getPublisherLinkById(id) {
        if (!id) return null;
        return await getRow('publisher_links', { id: String(id) });
    },

    async deletePublisherLink(id) {
        if (!id) return false;
        await removeRowsGeneric('publisher_links', { id: String(id) });
        return true;
    },

    /** Cộng 1 lượt vượt link (khoá theo code để không mất lượt khi nhiều tab). */
    async incrementPublisherLinkClicks(code) {
        const value = String(code || '').trim();
        if (!value) return null;
        return await withBalanceLock(`publisher_link:${value}`, async () => {
            const row = await module.exports.getPublisherLinkByCode(value);
            if (!row) return null;
            const rows = await patchRowsGeneric('publisher_links', { code: value }, {
                clicks: Math.max(0, (Number(row.clicks) || 0) + 1),
                last_click_at: new Date().toISOString(),
            });
            return (rows && rows[0]) || null;
        });
    },

    /** Cập nhật advertisers task hoàn thành (cộng dồn completed + total_traffic). */
    async updateAdvertisersTaskCompletion(id, completedDelta = 1, trafficDelta = 1) {
        if (!id) return null;
        return await withBalanceLock(`advertisers:${id}`, async () => {
            const row = await module.exports.getAdvertisersTask(id);
            if (!row) return null;
            const rows = await patchRowsGeneric('advertisers_tasks', { id: String(id) }, {
                completed: Math.max(0, (Number(row.completed) || 0) + (Number(completedDelta) || 0)),
                total_traffic: Math.max(0, (Number(row.total_traffic) || 0) + (Number(trafficDelta) || 0)),
            });
            return (rows && rows[0]) || null;
        });
    },

    /** BXH nạp: cộng dồn các đơn thành công theo user, tách riêng bank và card. */
    async getTopTopups(method = 'card', limit = 10) {
        const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
        const isBank = String(method).toLowerCase() === 'bank';
        const table = isBank ? 'card2k_deposits' : 'card2k_orders';
        const valueOf = row => isBank
            ? Number(row.paid_amount) || 0
            : Number(row.declared_value) || Number(row.amount) || 0;

        let rows;
        if (USE_LOCAL) {
            rows = findMany(table).filter(r => String(r.status || '') === 'success');
        } else {
            const column = isBank ? 'paid_amount' : 'declared_value';
            // Chỉ card2k_orders có cột amount (fallback khi declared_value = 0).
            // card2k_deposits không có cột amount — select cột đó sẽ bị Supabase 42703.
            const select = isBank
                ? `user_id,user_key,${column}`
                : `user_id,user_key,${column},amount`;
            rows = await supabaseFetch(
                `${table}?select=${select}&status=eq.success&order=${column}.desc&limit=${Math.min(500, n * 20)}`);
        }
        const sums = new Map();
        for (const row of rows || []) {
            // user_key là balance key ổn định (web_<uuid> hoặc Discord ID), dùng để decorate tên.
            const userId = String(row.user_key || row.user_id || '');
            const value = valueOf(row);
            if (!userId || value <= 0) continue;
            sums.set(userId, (sums.get(userId) || 0) + value);
        }
        return [...sums.entries()]
            .map(([user_id, value]) => ({ user_id, value }))
            .sort((a, b) => b.value - a.value)
            .slice(0, n);
    },

    /**
     * Migration x10 coin — CHỈ chạy khi admin bấm nút trong Admin Hub → Kinh tế.
     * Không tự chạy lúc deploy. Flag được ghi trước khi xử lý để không bao giờ nhân lại lần 2.
     * Chỉ áp dụng tài khoản web có created_at trước thời điểm bấm nút.
     */
    async runLegacyCoinMigrationOnce() {
        const flagKey = 'legacy_coin_x10_migration';
        const existing = await module.exports.getKv(flagKey);
        if (existing) {
            try {
                const parsed = JSON.parse(existing);
                return { skipped: true, ...parsed };
            } catch (e) {
                return { skipped: true, raw: existing };
            }
        }
        const cutoff = new Date().toISOString();
        await module.exports.setKv(flagKey, JSON.stringify({ at: cutoff, users: 0, status: 'running' }));
        const users = await module.exports.listWebUsers(2000);
        let migrated = 0;
        for (const user of users) {
            if (!user.created_at || String(user.created_at) >= cutoff) continue;
            const keys = [`web_${user.id}`];
            if (user.discord_id) keys.unshift(String(user.discord_id));
            let touched = false;
            for (const key of keys) {
                const balance = await module.exports.getCoins(key);
                if (balance > 0) {
                    // balance + 9 * balance = x10 (updateCoins nhận delta).
                    await module.exports.updateCoins(key, balance * 9);
                    touched = true;
                }
            }
            if (touched) migrated += 1;
        }
        await module.exports.setKv(flagKey, JSON.stringify({ at: cutoff, users: migrated, status: 'done' }));
        return { ok: true, cutoff, users: migrated };
    },

    // ==================== DEVICE -> ACCOUNT ====================
    async getDeviceAccount(deviceId) {
        return await getRow('device_accounts', { device_id: String(deviceId) });
    },
    async bindDeviceAccount(deviceId, userId) {
        const row = { device_id: String(deviceId), user_id: String(userId), created_at: new Date().toISOString() };
        return await upsertRow('device_accounts', { device_id: row.device_id }, row);
    },
    async deleteDeviceAccountsForUser(userId) {
        return await removeRowsGeneric('device_accounts', { user_id: String(userId) });
    },

    /** Xoá tài khoản web inactive: local + Supabase đi chung 1 helper. */
    async deleteWebUserCascade(userId) {
        const id = String(userId);
        const keys = [`last_active:${id}`, `lang:${id}`];
        if (USE_LOCAL) {
            removeRows('web_sessions', { user_id: id });
            removeRows('user_coins', { user_id: id });
            removeRows('user_coins', { user_id: `web_${id}` });
            removeRows('acoin_balances', { user_id: id });
            removeRows('acoin_balances', { user_id: `web_${id}` });
            removeRows('vcoin_balances', { user_id: id });
            removeRows('vcoin_balances', { user_id: `web_${id}` });
            removeRows('device_accounts', { user_id: id });
            removeRows('sellers', { user_id: id });
            const shopIds = findMany('shops', { owner_id: id }).map(s => String(s.id));
            removeRows('shops', { owner_id: id });
            for (const sid of shopIds) removeRows('shop_items', { shop_id: sid });
            removeRows('shop_items', { created_by: id });
            for (const key of keys) removeRows('kv', { key });
            removeRows('web_users', { id });
            return;
        }
        const del = async (name, filter) => { try { await supabaseFetch(`${name}?${filter}`, 'DELETE'); } catch (e) { /* best effort */ } };
        await del('web_sessions', `user_id=eq.${enc(id)}`);
        await del('user_coins', `user_id=eq.${enc(id)}`);
        await del('user_coins', `user_id=eq.${enc(`web_${id}`)}`);
        await del('acoin_balances', `user_id=eq.${enc(id)}`);
        await del('acoin_balances', `user_id=eq.${enc(`web_${id}`)}`);
        await del('vcoin_balances', `user_id=eq.${enc(id)}`);
        await del('vcoin_balances', `user_id=eq.${enc(`web_${id}`)}`);
        await del('device_accounts', `user_id=eq.${enc(id)}`);
        await del('sellers', `user_id=eq.${enc(id)}`);
        const shops = await supabaseFetch(`shops?select=id&owner_id=eq.${enc(id)}`);
        for (const s of shops || []) await del('shop_items', `shop_id=eq.${enc(s.id)}`);
        await del('shops', `owner_id=eq.${enc(id)}`);
        await del('shop_items', `created_by=eq.${enc(id)}`);
        for (const key of keys) await del('kv', `key=eq.${enc(key)}`);
        await del('web_users', `id=eq.${enc(id)}`);
    },

    /** true khi đang dùng Supabase REST (không phải file JSON cục bộ). */
    isRemote() {
        return !USE_LOCAL;
    },

    // ==================== CHAT MESSAGES (Supabase fallback khi chưa có DATABASE_URL) ====================
    async addChatMessage(row) {
        const record = {
            id: String(row.id),
            from_id: String(row.from),
            to_id: String(row.to),
            content: String(row.content || ''),
            attachment: row.attachment || null,
            created_at: row.createdAt || new Date().toISOString(),
        };
        if (USE_LOCAL) return insert('chat_messages', record);
        const res = await supabaseFetch('chat_messages', 'POST', record);
        return res && res[0];
    },

    async listChatMessages(limit = 5000) {
        const max = Math.min(5000, Math.max(1, parseInt(limit, 10) || 5000));
        if (USE_LOCAL) {
            return [...table('chat_messages')]
                .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
                .slice(-max)
                .map(mapChatMessage);
        }
        const rows = await supabaseFetch(`chat_messages?select=*&order=created_at.asc&limit=${max}`);
        return (rows || []).map(mapChatMessage);
    },

    async deleteChatMessages(ids = []) {
        const list = [...new Set((ids || []).map(String).filter(Boolean))];
        if (!list.length) return 0;
        if (USE_LOCAL) {
            let removed = 0;
            for (const id of list) removed += removeRows('chat_messages', { id });
            return removed;
        }
        let removed = 0;
        for (const id of list) {
            try { await supabaseFetch(`chat_messages?id=eq.${enc(id)}`, 'DELETE'); removed += 1; } catch (e) { /* ignore */ }
        }
        return removed;
    },
};
