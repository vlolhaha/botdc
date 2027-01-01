/**
 * Marketplace user-shop, ACOIN, chat riêng, seller & quản trị đơn hàng.
 *
 * Module này chỉ phụ thuộc vào database/shop/sql-store/plugin-engine để tránh
 * vòng lặp require với web.js. web.js mount `router` vào router chính.
 */
const express = require('express');
const crypto = require('crypto');

const db = require('./database');
const shop = require('./shop');
const github = require('./github');
const storage = require('./sql-store');
const pluginEngine = require('./plugin-engine');
const adminRoles = require('./admin-roles');
const badges = require('./badges');
const push = require('./push');
const { randomId } = require('./utils');

const router = express.Router();

const DEFAULT_RATE = 1000;
const RATE_KV = 'exchange_coin_per_acoin';
const HOLD_MS = 3 * 24 * 60 * 60 * 1000;
const FEE_RATE = 0.1;
const REFUND_RATE = 0.9;
const SHOP_LIMIT = 3;
const PAGE_SIZE = 20;
const FILTERS = ['recommended', 'newest', 'oldest', 'cheapest', 'priciest', 'topRated', 'bestSelling'];
const SELLER_STATUSES = ['none', 'pending', 'active', 'suspended'];

// ==================== TIỆN ÍCH ====================
function ah(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function hook(event, payload = {}) {
    pluginEngine.emit(event, payload);
}

async function safe(fn, fallback) {
    try {
        const value = await fn();
        return value === undefined || value === null ? fallback : value;
    } catch (e) {
        return fallback;
    }
}

function toInt(value, fallback = 0) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
}

function validHttpUrl(value) {
    try {
        const u = new URL(String(value));
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch (e) {
        return false;
    }
}

/**
 * URL ảnh nền an toàn để nhúng vào CSS `url("...")`: chỉ http(s) và không
 * chứa ký tự phá cú pháp CSS/attribute (nháy, ngoặc, backslash, khoảng trắng).
 * Chặn cả dữ liệu cũ đã lưu trước khi siết validate.
 */
function safeBackgroundUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw || !validHttpUrl(raw)) return '';
    return /["'\\()<>\s]/.test(raw) ? '' : raw;
}

function balanceKey(user) {
    return user && user.discord_id ? String(user.discord_id) : `web_${user && user.id}`;
}

function time(value) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : 0;
}

function requireAuth(req, res, next) {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    next();
}

async function isAdmin(discordId) {
    if (!discordId) return false;
    const envIds = (process.env.ADMIN_DISCORD_ID || '').split(',').map(s => s.trim()).filter(Boolean);
    if (envIds.includes(String(discordId))) return true;
    return await safe(() => db.isAdmin(discordId), false);
}

/** key có thể là Discord ID hoặc `web_<id>` (dùng trong chat/đánh giá/BXH). */
async function isAdminUserKey(key) {
    if (!key) return false;
    const raw = String(key);
    const discordId = raw.startsWith('web_')
        ? ((await safe(() => db.getWebUserById(raw.slice(4)), null)) || {}).discord_id
        : raw;
    return isAdmin(discordId);
}

async function requireAdmin(req, res, next) {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    if (!(await isAdmin(req.webUser.discord_id))) {
        return res.status(403).json({ error: 'Chỉ admin mới truy cập được.' });
    }
    next();
}

/** Cho admin thật hoặc người được gán đúng role quản lý (vd seller_manager). */
function requireAdminOrRole(role) {
    return ah(async (req, res, next) => {
        if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
        if (await isAdmin(req.webUser.discord_id)) return next();
        if (await adminRoles.hasRole(req.webUser, role)) return next();
        return res.status(403).json({ error: 'Chỉ admin hoặc người có role quản lý mới truy cập được.' });
    });
}

async function requireSeller(req, res, next) {
    const seller = await safe(() => db.getSeller(req.webUser.id), null);
    if (!seller || seller.status !== 'active') {
        return res.status(403).json({ error: 'Bạn chưa phải seller được duyệt.' });
    }
    req.seller = seller;
    next();
}

async function getExchangeRate() {
    const stored = toInt(await safe(() => db.getKv(RATE_KV), ''), 0);
    if (stored >= 1) return stored;
    const env = toInt(process.env.EXCHANGE_COIN_PER_ACOIN, 0);
    return env >= 1 ? env : DEFAULT_RATE;
}

async function setExchangeRate(coinPerAcoin) {
    const rate = toInt(coinPerAcoin, 0);
    if (rate < 1) throw new Error('Tỷ giá tối thiểu là 1 coin/ACOIN.');
    await db.setKv(RATE_KV, rate);
    return rate;
}

/** Bot truyền Discord id; web truyền web user id. Trả về key dùng trong DB. */
async function resolveUserId(idOrDiscord) {
    const raw = String(idOrDiscord || '').trim();
    if (!raw) return raw;
    const byId = await safe(() => db.getWebUserById(raw), null);
    if (byId) return String(byId.id);
    const byDiscord = await safe(() => db.getWebUserByDiscordId(raw), null);
    if (byDiscord) return String(byDiscord.id);
    return raw;
}

/** Số ACOIN của 1 user (bot thường truyền Discord id). */
async function getAcoin(discordId) {
    return Number(await safe(() => db.getAcoin(String(discordId)), 0)) || 0;
}

/** Giới hạn số seller active; 0 = không giới hạn. Admin chỉnh trong Admin Hub. */
const SELLER_LIMIT_KV = 'seller_max_slots';
const SELLER_FULL_MESSAGE = 'Hiện đã hết slot làm seller, vui lòng thử lại vào tuần sau';

async function getSellerLimit() {
    const raw = await safe(() => db.getKv(SELLER_LIMIT_KV), '');
    const value = parseInt(raw, 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
}

async function setSellerLimit(value) {
    const n = Math.max(0, Math.min(100000, parseInt(value, 10) || 0));
    await db.setKv(SELLER_LIMIT_KV, String(n));
    return n;
}

async function requestSeller(discordId) {
    const userId = await resolveUserId(discordId);
    const current = await safe(() => db.getSeller(userId), null);
    if (current && current.status !== 'none') return { ok: true, status: current.status };
    // Đủ slot mới nhận đơn; active seller chiếm slot (pending chưa chiếm).
    const limit = await getSellerLimit();
    if (limit > 0) {
        const active = (await listSellers()).filter(s => String(s.status) === 'active').length;
        if (active >= limit) return { ok: false, status: 'full', error: SELLER_FULL_MESSAGE };
    }
    const seller = await db.upsertSeller({ user_id: userId, status: 'pending', note: '' });
    hook('web:seller:request', { id: userId });
    return { ok: true, status: 'pending', seller };
}

/** Từ chối đơn seller đang chờ: đưa về none + ghi lý do + báo user. */
async function rejectSeller(sellerIdOrDiscordId, adminId = null, reason = '') {
    const userId = await resolveUserId(sellerIdOrDiscordId);
    const seller = await db.getSeller(userId);
    if (!seller) throw new Error('Không tìm thấy yêu cầu seller.');
    const note = String(reason || '').trim().slice(0, 300);
    await db.updateSeller(userId, { status: 'none', note });
    hook('web:seller:rejected', { id: userId, by: adminId });
    try {
        const notifications = require('./notifications');
        await notifications.pushUserNotice(userId, `Yêu cầu làm seller bị từ chối${note ? `: ${note}` : '.'}`);
    } catch (e) {
        console.error('[seller] không lưu được thông báo từ chối:', e.message);
    }
    return { ok: true };
}

async function approveSeller(sellerIdOrDiscordId, adminId = null) {
    const userId = await resolveUserId(sellerIdOrDiscordId);
    let seller = await db.getSeller(userId);
    if (seller) seller = await db.updateSeller(userId, { status: 'active' }) || { ...seller, status: 'active' };
    else seller = await db.upsertSeller({ user_id: userId, status: 'active' });
    hook('web:seller:approved', { id: userId, by: adminId });
    // Thông báo bền 7 ngày (Gist) để user thấy lại sau khi toast biến mất.
    try {
        const notifications = require('./notifications');
        await notifications.pushUserNotice(userId, 'Bạn đã được duyệt làm seller. Vào Seller Dashboard để bắt đầu bán hàng.');
    } catch (e) {
        console.error('[seller] không lưu được thông báo duyệt:', e.message);
    }
    return { ok: true, seller: { ...seller, status: 'active' } };
}

/** Chỉnh ACOIN trực tiếp trên bảng acoin_balances (bot /exchange dùng). */
async function adjustAcoin(discordId, delta) {
    const amount = Math.floor(Number(delta) || 0);
    const balance = await db.updateAcoin(String(discordId), amount);
    return Number(balance) || 0;
}

async function getSeller(discordId) {
    const userId = await resolveUserId(discordId);
    return await safe(() => db.getSeller(userId), null);
}

async function listSellers() {
    return await safe(() => db.listSellers(), []);
}

/** Dùng chung cho route admin và bot /appeal. */
async function decideReview(reviewId, approve, note = '') {
    const review = await db.getReview(reviewId);
    if (!review) throw new Error('Không tìm thấy đánh giá.');
    const accepted = approve === true || String(approve) === 'true';
    const patch = { status: accepted ? 'visible' : 'hidden', appealed: accepted ? false : !!review.appealed };
    const text = String(note || '').trim();
    if (text) patch.admin_reply = text;
    await db.updateReview(review.id, patch);
    return { ok: true, review: { ...review, ...patch } };
}

// 1 khiếu nại chỉ được xử lý 1 lần trong process: tránh 2 admin bấm cùng lúc.
const complaintLocks = new Set();

async function decideComplaint(complaintId, approve, note = '') {
    const lockKey = String(complaintId);
    if (complaintLocks.has(lockKey)) throw new Error('Khiếu nại đang được xử lý, thử lại sau.');
    complaintLocks.add(lockKey);
    try {
        const complaint = await db.getComplaint(complaintId);
        if (!complaint) throw new Error('Không tìm thấy khiếu nại.');
        const accepted = approve === true || String(approve) === 'true';
        const text = String(note || '').trim();
        const status = accepted ? 'approved' : 'rejected';
        await db.updateComplaint(complaint.id, { status, note: text });
        const updatedComplaint = { ...complaint, status, note: text };
        if (accepted) {
            // Seller mất tiền: không giải ngân khoản đang giữ. 'released' là terminal - không ghi đè.
            const order = await db.getOrder(complaint.order_id);
            if (order && order.payout_state !== 'released') await updateOrderAndHistory(order, { payout_state: 'lost' });
        } else {
            // Bác bỏ: seller được nhận tiền (nếu chưa trả).
            const order = await db.getOrder(complaint.order_id);
            if (order) {
                let updated = await updateOrderAndHistory(order, { status: 'completed' });
                updated = await releasePayout(updated);
                // Đọc LẠI order thay vì dùng object cũ: lần xử lý khác có thể vừa trả tiền.
                const fresh = await db.getOrder(complaint.order_id);
                if (fresh && ['pending', 'complained'].includes(String(fresh.payout_state)) && Number(fresh.seller_amount) > 0) {
                    // Claim payout_state nguyên tử: chỉ 1 lần cộng tiền dù chạy nhiều process.
                    const claimed = await db.patchOrderIf(fresh.id, { payout_state: fresh.payout_state }, { payout_state: 'releasing' });
                    if (claimed) {
                        const user = await safe(() => db.getWebUserById(fresh.seller_id), null);
                        const key = user ? balanceKey(user) : `web_${fresh.seller_id}`;
                        try {
                            if (fresh.currency === 'acoin') await db.updateAcoin(key, Number(fresh.seller_amount));
                            else await db.updateCoins(key, Number(fresh.seller_amount));
                        } catch (e) {
                            // Cộng lỗi: trả trạng thái cũ để lần sau thử lại.
                            await db.updateOrder(fresh.id, { payout_state: fresh.payout_state }).catch(() => {});
                            throw e;
                        }
                        await updateOrderAndHistory({ ...fresh, payout_state: 'releasing' }, { payout_state: 'released' });
                    }
                }
            }
        }
        return { ok: true, complaint: updatedComplaint };
    } finally {
        complaintLocks.delete(lockKey);
    }
}

/** Thông tin bổ sung cho GET /api/me (publicUser cũng dùng hàm này). */
async function summaryForUser(user) {
    const fallback = { language: 'vi', acoin: 0, exchangeRate: DEFAULT_RATE, sellerStatus: 'none', isSeller: false, unreadMessages: 0 };
    if (!user) return fallback;
    const [languageRaw, acoin, exchangeRate, seller, unreadMessages] = await Promise.all([
        safe(() => db.getKv(`lang:${user.id}`), ''),
        safe(() => db.getAcoin(balanceKey(user)), 0),
        getExchangeRate(),
        safe(() => db.getSeller(user.id), null),
        safe(() => storage.getUnreadCount(user.id), 0),
    ]);
    const language = languageRaw === 'en' ? 'en' : 'vi';
    const sellerStatus = seller && SELLER_STATUSES.includes(seller.status) ? seller.status : 'none';
    return {
        language,
        acoin: Number(acoin) || 0,
        exchangeRate,
        sellerStatus,
        isSeller: sellerStatus === 'active',
        unreadMessages: Number(unreadMessages) || 0,
    };
}

async function getUnreadCount(userId, partnerId = null) {
    return await storage.getUnreadCount(userId, partnerId || null);
}

/** Tên hiển thị an toàn cho user (không trả dữ liệu nhạy cảm). */
async function displayName(userId) {
    if (!userId) return 'Người dùng';
    if (String(userId) === 'system') return 'Hệ thống';
    const user = await safe(() => db.getWebUserById(String(userId)), null);
    if (user && user.username) return user.username;
    const short = String(userId).slice(0, 8);
    return `Người dùng ${short}`;
}

async function persistOrder(order) {
    try { await storage.upsertOrder(order); }
    catch (e) { console.error('[order] không lưu được lịch sử đơn:', e.message); }
}

function publicHistoryOrder(order, viewerId = null) {
    const out = {
        id: order.id,
        shopId: order.shop_id || order.shopId || '',
        productId: order.product_id || order.productId || '',
        itemName: order.item_name || order.itemName || '',
        shopName: order.shop_name || order.shopName || '',
        buyerId: String(order.buyer_id || order.buyerId || ''),
        sellerId: String(order.seller_id || order.sellerId || ''),
        quantity: Number(order.quantity) || 0,
        total: Number(order.total) || 0,
        currency: order.currency === 'acoin' ? 'acoin' : 'coin',
        status: order.status || 'pending',
        viewed: !!order.viewed,
        createdAt: order.createdAt || order.created_at,
        source: order.source || 'marketplace',
    };
    if (viewerId && String(order.buyer_id) === String(viewerId)) {
        out.accounts = Array.isArray(order.accounts) ? order.accounts : String(order.accounts || '').split('\n').filter(Boolean);
    }
    return out;
}

function publicOrder(order, forBuyer = false) {
    const out = {
        id: order.id,
        shopId: order.shop_id,
        shopName: order.shop_name,
        sellerId: String(order.seller_id || ''),
        buyerId: String(order.buyer_id || ''),
        productId: order.product_id,
        itemName: order.item_name,
        quantity: Number(order.quantity) || 1,
        total: Number(order.total) || 0,
        currency: order.currency === 'acoin' ? 'acoin' : 'coin',
        status: order.status,
        viewed: !!order.viewed,
        createdAt: order.created_at || order.createdAt,
    };
    if (forBuyer) out.accounts = String(order.accounts || '').split('\n').filter(Boolean);
    return out;
}

/** Tồn thực tế: ưu tiên số nhỏ hơn giữa stock và line_count để sửa dữ liệu cũ bị lệch. */
function effectiveStock(item) {
    // Bỏ qua null/undefined/rỗng: Number(null) = 0 sẽ làm hàng còn tồn bị báo "còn 0".
    const toCount = value => {
        if (value === null || value === undefined || value === '') return null;
        const n = Number(value);
        return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
    };
    const values = [toCount(item && item.stock), toCount(item && item.line_count)].filter(v => v !== null);
    return values.length ? Math.min(...values) : 0;
}

function publicProduct(item) {
    return {
        id: item.id,
        name: item.name,
        description: item.description || '',
        price: Number(item.price_value === undefined ? item.price : item.price_value) || 0,
        currency: item.currency === 'acoin' ? 'acoin' : 'coin',
        priceText: item.currency === 'acoin' ? `$${Number(item.price_value === undefined ? item.price : item.price_value)}` : String(Number(item.price_value === undefined ? item.price : item.price_value)),
        stock: effectiveStock(item),
        active: item.active !== false,
        logoUrl: item.logo_url || '',
        maxLines: Math.min(2000, Math.max(1, parseInt(item.max_lines, 10) || 2000)),
        createdAt: item.created_at,
    };
}

function publicReview(review) {
    return {
        id: review.id,
        buyer: review.buyer_name || review.buyer_id,
        buyerIsAdmin: !!review.buyer_is_admin,
        buyerBadge: review.buyer_badge || null,
        stars: Number(review.stars) || 0,
        content: String(review.content || ''),
        status: review.status || 'visible',
        adminReply: review.admin_reply || null,
        appealed: !!review.appealed,
        createdAt: review.created_at,
    };
}

/**
 * Đọc giá seller nhập: MỘT định dạng duy nhất - số nguyên, có thể phân tách
 * hàng nghìn bằng "." hoặc "," đúng nhóm 3 chữ số ("10.000" = 10000).
 * "$" đầu chuỗi = ACOIN. Chuỗi mơ hồ/không hợp lệ ném lỗi 400 thay vì đoán sai giá.
 */
function parsePrice(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return { currency: 'coin', price: 0 };
    const currency = raw.startsWith('$') ? 'acoin' : 'coin';
    const body = raw.replace(/^\$/, '').replace(/[\s₫đ]/gi, '');
    const isInteger = /^\d+$/.test(body);
    const isGrouped = /^\d{1,3}([.,]\d{3})+$/.test(body);
    if (!isInteger && !isGrouped) {
        throw Object.assign(new Error('Giá không hợp lệ. Nhập số nguyên, ví dụ 10000 hoặc 10.000.'), { status: 400 });
    }
    const price = Number(body.replace(/[.,]/g, ''));
    if (!Number.isSafeInteger(price)) {
        throw Object.assign(new Error('Giá quá lớn.'), { status: 400 });
    }
    return { currency, price };
}

// ==================== HỒ SƠ / ACOIN ====================
router.post('/api/profile/language', requireAuth, ah(async (req, res) => {
    const language = String(req.body.language || '').toLowerCase();
    if (!['vi', 'en'].includes(language)) return res.status(400).json({ error: 'Ngôn ngữ không hợp lệ.' });
    await db.setKv(`lang:${req.webUser.id}`, language);
    res.json({ ok: true, language });
}));

router.post('/api/exchange', requireAuth, ah(async (req, res) => {
    const from = String(req.body.from || '');
    const amount = Number(req.body.amount);
    if (!['coin', 'acoin'].includes(from) || !Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Số lượng phải lớn hơn 0 và loại phải là coin hoặc acoin.' });
    }
    const rate = await getExchangeRate();
    const key = balanceKey(req.webUser);

    // Khoá theo user: check + trừ + cộng chạy tuần tự, không đổi 2 lần cùng lúc.
    return await db._withBalanceLock(`exchange:${key}`, async () => {
        if (from === 'coin') {
            const coin = Math.floor(amount);
            const acoin = Math.floor(coin / rate);
            if (coin < 1 || acoin < 1) return res.status(400).json({ error: `Cần ít nhất ${rate} coin để đổi 1 ACOIN.` });
            const debit = await db.tryDebitCoins(key, coin);
            if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ coin. Số dư: ${debit.balance}.` });
            let newAcoin;
            try {
                newAcoin = await db.updateAcoin(key, acoin);
            } catch (e) {
                // Rollback phía đã trừ nếu cộng ACOIN lỗi.
                await db.updateCoins(key, coin).catch(() => {});
                throw e;
            }
            hook('web:exchange', { id: req.webUser.id, from, coin, acoin, rate });
            return res.json({ ok: true, coin, acoin, newCoin: debit.balance, newAcoin });
        }

        const acoin = Math.floor(amount);
        const coin = acoin * rate;
        if (acoin < 1) return res.status(400).json({ error: 'Số ACOIN phải lớn hơn 0.' });
        const debit = await db.tryDebitAcoin(key, acoin);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ ACOIN. Số dư: ${debit.balance}.` });
        let newCoin;
        try {
            newCoin = await db.updateCoins(key, coin);
        } catch (e) {
            await db.updateAcoin(key, acoin).catch(() => {});
            throw e;
        }
        hook('web:exchange', { id: req.webUser.id, from, coin, acoin, rate });
        return res.json({ ok: true, coin, acoin, newCoin, newAcoin: debit.balance });
    });
}));

router.get('/api/admin/exchange-rate', requireAdmin, ah(async (req, res) => {
    res.json({ coinPerAcoin: await getExchangeRate() });
}));

router.post('/api/admin/exchange-rate', requireAdmin, ah(async (req, res) => {
    const coinPerAcoin = toInt(req.body.coinPerAcoin, 0);
    if (coinPerAcoin < 1) return res.status(400).json({ error: 'Tỷ giá tối thiểu là 1 coin/ACOIN.' });
    await setExchangeRate(coinPerAcoin);
    res.json({ ok: true, coinPerAcoin });
}));

// ==================== LỊCH SỬ ĐƠN ====================
router.get('/api/orders/history', requireAuth, ah(async (req, res) => {
    const me = String(req.webUser.id);
    // Bảng `orders` là nguồn lưu vĩnh viễn; store_entries.orders bị cắt 7 ngày và
    // có thể ghi lỗi best-effort, nên phải gộp cả 2 + đơn mua shop hệ thống để
    // lịch sử đơn không bị trống sau khi mua.
    const [buyerOrders, sellerOrders, legacyOrders, purchases] = await Promise.all([
        safe(() => db.listOrders({ buyer_id: me }, 200), []),
        safe(() => db.listOrders({ seller_id: me }, 200), []),
        safe(() => storage.listOrders(me), []),
        safe(() => db.getPurchasesByUser(me, 100), []),
    ]);
    const byId = new Map();
    for (const o of [...legacyOrders, ...buyerOrders, ...sellerOrders]) {
        if (o && o.id) byId.set(String(o.id), o);
    }
    for (const p of purchases) {
        const id = String(p.id);
        if (byId.has(id)) continue;
        byId.set(id, {
            id,
            buyer_id: me,
            item_name: p.item_name,
            quantity: Number(p.quantity) || 1,
            total: Number(p.total_price) || 0,
            currency: p.currency || 'coin',
            status: 'completed',
            accounts: String(p.accounts || ''),
            created_at: p.created_at,
            createdAt: p.created_at,
            source: 'shop',
        });
    }
    const orders = [...byId.values()].sort((a, b) =>
        String(b.createdAt || b.created_at || '').localeCompare(String(a.createdAt || a.created_at || '')));
    // Gom seller_id 1 lần -> tên + huy hiệu (không N+1 theo từng đơn).
    const sellerIds = [...new Set(orders.map(o => String(o.seller_id || o.sellerId || '')).filter(Boolean))];
    const sellerRows = sellerIds.length ? await db.getWebUsersByIds(sellerIds).catch(() => []) : [];
    const sellers = new Map((sellerRows || []).map(u => [String(u.id), u]));
    const badgeBySeller = new Map();
    await Promise.all([...sellers].map(async ([id, user]) => {
        badgeBySeller.set(id, await badges.badgeFor(user).catch(() => null));
    }));
    const decorated = orders.map(o => {
        const out = publicHistoryOrder(o, req.webUser.id);
        const seller = sellers.get(out.sellerId);
        out.sellerName = seller ? seller.username : (out.sellerId ? `Người dùng ${out.sellerId.slice(0, 8)}` : '');
        out.sellerBadge = badgeBySeller.get(out.sellerId) || null;
        return out;
    });
    res.json({ orders: decorated });
}));

// ==================== CHAT RIÊNG ====================
/** Admin env duy nhất từ ADMIN_DISCORD_ID (KHÔNG gồm admin cấp qua /op). */
function envAdminId() {
    return String(process.env.ADMIN_DISCORD_ID || '').split(',').map(s => s.trim()).filter(Boolean)[0] || '';
}

router.get('/api/messages/contacts', requireAuth, ah(async (req, res) => {
    const contacts = await storage.listContacts(req.webUser.id, displayName);
    const withCrown = await Promise.all(contacts.map(async c => {
        const owner = await safe(() => db.getWebUserById(String(c.userId)), null);
        return { ...c, isAdmin: await isAdminUserKey(c.userId), badge: owner ? await badges.badgeFor(owner) : null };
    }));
    // Luôn có admin env trong danh bạ để user chat ngay, kể cả acc cũ chưa từng nhắn.
    // Ưu tiên web user id đã liên kết Discord của admin (chat mới tới được hộp thư web),
    // chưa liên kết thì dùng chính Discord ID.
    const envAdmin = envAdminId();
    if (envAdmin && envAdmin !== String(req.webUser.id)) {
        const adminWeb = await safe(() => db.getWebUserByDiscordId(envAdmin), null);
        const adminChatId = adminWeb ? String(adminWeb.id) : envAdmin;
        if (adminChatId !== String(req.webUser.id) && !withCrown.some(c => String(c.userId) === adminChatId)) {
            withCrown.unshift({
                userId: adminChatId,
                display: await displayName(adminChatId),
                lastMessage: '',
                updatedAt: new Date().toISOString(),
                unread: 0,
                isAdmin: true,
                pinned: true,
                badge: await badges.badgeFor(adminWeb || { id: envAdmin, discord_id: envAdmin }),
            });
        }
    }
    res.json({ contacts: withCrown });
}));

/** Tìm user web để bắt đầu chat (mọi user, không riêng seller). */
router.get('/api/messages/search', requireAuth, ah(async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (q.length < 2) return res.json({ users: [] });
    const rows = await db.searchWebUsers(q, 10);
    const me = String(req.webUser.id);
    // Kèm badge (metadata) để mở chat từ tìm kiếm là có ngay nền huy hiệu.
    const users = await Promise.all((rows || []).filter(u => String(u.id) !== me).map(async u => ({
        userId: String(u.id),
        username: u.username,
        discordId: u.discord_id || null,
        badge: await badges.badgeFor(u).catch(() => null),
    })));
    res.json({ users });
}));

function attachmentPayload(att) {
    if (!att || typeof att !== 'object' || !att.data) return null;
    return {
        name: String(att.name || 'file').slice(0, 120),
        mime: String(att.mime || 'application/octet-stream').slice(0, 120),
        size: Number(att.size) || 0,
        data: String(att.data),
    };
}

router.get('/api/messages', requireAuth, ah(async (req, res) => {
    const partnerId = String(req.query.with || '');
    if (!partnerId) return res.json({ messages: [] });
    const messages = await storage.listConversation(req.webUser.id, partnerId);
    const names = new Map();
    const badgeBySender = new Map();
    for (const id of new Set(messages.map(m => String(m.from)))) {
        names.set(id, await displayName(id));
        // Badge của TỪNG người gửi để bubble nào cũng có nền/hiệu ứng riêng.
        const owner = await safe(() => db.getWebUserById(id), null);
        badgeBySender.set(id, owner ? await badges.badgeFor(owner).catch(() => null) : null);
    }
    // Mở hội thoại = đã đọc: đánh dấu tới tin mới nhất vừa hiển thị để unread giảm ngay,
    // không cần chờ user reply (tin mới hơn mốc này vẫn còn unread).
    const newest = messages.reduce((max, m) => Math.max(max, Date.parse(m.createdAt) || 0), 0);
    const readAt = await storage.markConversationRead(req.webUser.id, partnerId, newest || Date.now());
    res.json({
        readAt,
        messages: messages.map(m => ({
            id: m.id, from: String(m.from), to: String(m.to), content: m.content, createdAt: m.createdAt,
            fromName: names.get(String(m.from)) || '',
            fromBadge: badgeBySender.get(String(m.from)) || null,
            attachment: attachmentPayload(m.attachment),
        })),
    });
}));

router.post('/api/messages', requireAuth, ah(async (req, res) => {
    const to = String(req.body.to || '').trim();
    const content = String(req.body.content || '');
    const rawAtt = req.body && req.body.attachment;
    if (!to) return res.status(400).json({ error: 'Nhập người nhận.' });
    if (to === String(req.webUser.id)) return res.status(400).json({ error: 'Không thể tự nhắn cho chính mình.' });
    if (!content.trim() && !rawAtt) return res.status(400).json({ error: 'Nhập nội dung hoặc đính kèm file.' });
    if (content.length > 2000) return res.status(400).json({ error: 'Tin nhắn tối đa 2000 ký tự.' });

    let attachment = null;
    if (rawAtt) {
        const bytes = Buffer.byteLength(String(rawAtt.data || '').replace(/\s+/g, ''), 'base64');
        if (!Number.isFinite(bytes) || bytes <= 0) return res.status(400).json({ error: 'File đính kèm không hợp lệ.' });
        if (bytes > (storage.CHAT_ATTACHMENT_MAX_BYTES || 1024 * 1024)) {
            return res.status(400).json({ error: 'File tối đa 1MB.' });
        }
        attachment = storage.sanitizeAttachment(rawAtt);
        if (!attachment) return res.status(400).json({ error: 'File không hợp lệ (chỉ hỗ trợ ảnh/âm thanh/video/pdf/zip/txt, tối đa 1MB).' });
    }

    const message = await storage.addMessage({
        id: randomId(), from: req.webUser.id, to, content, attachment, createdAt: new Date().toISOString(),
    });
    hook('web:message:sent', { id: message.id, from: req.webUser.id, to, hasAttachment: !!attachment });
    // Push FCM fire-and-forget (không chặn response): thông báo cho người nhận.
    push.notifyChatMessage({
        toUserId: String(to),
        senderId: String(req.webUser.id),
        senderName: await displayName(req.webUser.id),
        content,
        hasAttachment: !!attachment,
        origin: `${req.protocol}://${req.get('host')}`,
    }).catch(e => console.error('[push] notify lỗi:', e.message));
    res.json({
        ok: true,
        message: {
            ...message,
            fromName: await displayName(req.webUser.id),
            fromBadge: await badges.badgeFor(req.webUser).catch(() => null),
            attachment: attachmentPayload(message.attachment),
        },
    });
}));

// ==================== SELLER ====================
router.post('/api/seller/request', requireAuth, ah(async (req, res) => {
    const result = await requestSeller(req.webUser.id);
    if (result && result.ok === false) return res.status(400).json({ error: result.error || result.message });
    res.json({ ok: true, status: result.status });
}));

function shopSummary(shopRow, products = []) {
    return {
        id: shopRow.id,
        name: shopRow.name,
        description: shopRow.description || '',
        logoUrl: shopRow.logo_url || '',
        backgroundUrl: safeBackgroundUrl(shopRow.background_url),
        productCount: products.length,
        createdAt: shopRow.created_at,
    };
}

function revenueSeries(orders, type) {
    const make = (label, filter) => {
        const rows = orders.filter(filter);
        return {
            label,
            value: rows.reduce((s, o) => s + (Number(o.total) || 0), 0),
            net: rows.reduce((s, o) => s + (Number(o.seller_amount) || 0), 0),
        };
    };
    if (type === 'week') {
        return Array.from({ length: 7 }, (_, i) => {
            const d = new Date(Date.now() - (6 - i) * 86400000);
            const label = d.toISOString().slice(5, 10);
            return make(label, o => String(o.createdAt || o.created_at || '').slice(0, 10) === label);
        });
    }
    if (type === 'month') {
        return Array.from({ length: 4 }, (_, i) => {
            const start = Date.now() - (3 - i) * 7 * 86400000;
            const label = `T${i + 1}`;
            return make(label, o => {
                const t = time(o.createdAt || o.created_at);
                return t > start - 7 * 86400000 && t <= start;
            });
        });
    }
    if (type === 'quarter') {
        return Array.from({ length: 13 }, (_, i) => {
            const start = Date.now() - (12 - i) * 7 * 86400000;
            const label = new Date(start - 3 * 86400000).toISOString().slice(5, 10);
            return make(label, o => {
                const t = time(o.createdAt || o.created_at);
                return t > start - 7 * 86400000 && t <= start;
            });
        });
    }
    return Array.from({ length: 12 }, (_, i) => {
        const d = new Date();
        d.setMonth(d.getMonth() - (11 - i));
        const label = `${String(d.getMonth() + 1).padStart(2, '0')}`;
        return make(label, o => String(o.createdAt || o.created_at || '').slice(5, 7) === label);
    });
}

router.get('/api/seller/dashboard', requireAuth, requireSeller, ah(async (req, res) => {
    const shops = await safe(() => db.getShopsByOwner(req.webUser.id), []);
    const productsByShop = await Promise.all(shops.map(s => safe(() => db.getShopItemsByShop(s.id, false), [])));
    const products = productsByShop.flat();
    const orders = await safe(() => db.listOrders({ seller_id: String(req.webUser.id) }), []);
    const reviews = await safe(() => db.listReviews(), []);
    const complaints = await safe(() => db.listComplaints({ seller_id: String(req.webUser.id) }), []);

    const completed = orders.filter(o => o.status === 'completed');
    const returned = orders.filter(o => o.status === 'returned');
    const pendingOrders = orders.filter(o => o.status === 'pending');
    const pct = (n) => Number(((n / Math.max(1, orders.length)) * 100).toFixed(1));
    const shopIds = new Set(shops.map(s => String(s.id)));
    const relevantReviews = reviews.filter(r => shopIds.has(String(r.shop_id)));

    const releasedOrders = orders.filter(o => o.payout_state === 'released');
    const heldOrders = orders.filter(o => o.payout_state === 'pending' && o.status !== 'returned');
    const gross = list => list.reduce((s, o) => s + (Number(o.total) || 0), 0);
    const net = list => list.reduce((s, o) => s + (Number(o.seller_amount) || 0), 0);
    const statusCounts = {
        pending: orders.filter(o => o.status === 'pending').length,
        completed: completed.length,
        complained: orders.filter(o => o.status === 'complained').length,
        returned: returned.length,
    };
    const activeProducts = products.filter(p => p.active !== false);

    const stats = {
        accountsImported: products.reduce((s, p) => s + effectiveStock(p), 0),
        shops: shops.length,
        activeShops: shops.length,
        pendingCoin: net(heldOrders),
        processedCoin: net(releasedOrders),
        grossReceived: gross(releasedOrders),
        grossPending: gross(heldOrders),
        totalOrders: orders.length,
        pendingOrders: pendingOrders.length,
        activeProducts: activeProducts.length,
        inactiveProducts: products.length - activeProducts.length,
        complainants: complaints.length,
        complaintPercent: pct(complaints.length),
        completedOrders: completed.length,
        completedPercent: pct(completed.length),
        returns: returned.length,
        returnPercent: pct(returned.length),
    };

    const soldByItem = {};
    orders.forEach(o => {
        const key = String(o.product_id || '');
        if (key) soldByItem[key] = (soldByItem[key] || 0) + (Number(o.quantity) || 1);
    });
    const buyerIds = [...new Set(orders.slice(0, 8).map(o => String(o.buyer_id || '')).filter(Boolean))];
    const buyers = await Promise.all(buyerIds.map(id => safe(() => db.getWebUserById(id), null)));
    const buyerNames = Object.fromEntries(buyerIds.map((id, i) => [id, (buyers[i] && (buyers[i].username || buyers[i].discord_id)) || id.slice(0, 8)]));
    const buyerBadges = Object.fromEntries(await Promise.all(buyerIds.map(async (id, i) => [
        id, buyers[i] ? await badges.badgeFor(buyers[i]).catch(() => null) : null,
    ])));
    const recentOrders = orders.slice(0, 8).map(o => ({
        id: o.id,
        itemName: o.item_name || '',
        buyerId: String(o.buyer_id || ''),
        buyer: buyerNames[String(o.buyer_id || '')] || String(o.buyer_id || '').slice(0, 8),
        buyerBadge: buyerBadges[String(o.buyer_id || '')] || null,
        total: Number(o.total) || 0,
        sellerAmount: Number(o.seller_amount) || 0,
        quantity: Number(o.quantity) || 1,
        currency: o.currency || 'coin',
        status: o.status,
        payoutState: o.payout_state || '',
        holdDays: o.hold_until ? Math.max(0, Math.ceil((new Date(o.hold_until).getTime() - Date.now()) / 86400000)) : 0,
        createdAt: o.createdAt || o.created_at,
    }));

    res.json({
        stats,
        revenue: {
            week: revenueSeries(orders, 'week'),
            month: revenueSeries(orders, 'month'),
            quarter: revenueSeries(orders, 'quarter'),
            year: revenueSeries(orders, 'year'),
        },
        orders: { total: orders.length, pending: pendingOrders.length, statusCounts, recent: recentOrders },
        soldByItem,
        shops: shops.map((s, i) => shopSummary(s, productsByShop[i])),
        reviews: relevantReviews.length,
    });
}));

function validateShopBody(body) {
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim();
    const logoUrl = String(body.logoUrl || '').trim();
    const backgroundUrl = safeBackgroundUrl(body.backgroundUrl);
    if (name.length < 2) return { error: 'Tên shop tối thiểu 2 ký tự.' };
    if (logoUrl && !validHttpUrl(logoUrl)) return { error: 'Logo phải là link http(s).' };
    if (String(body.backgroundUrl || '').trim() && !backgroundUrl) {
        return { error: 'Ảnh nền phải là link http(s) hợp lệ, không chứa dấu nháy/ngoặc/khoảng trắng.' };
    }
    return { name, description, logoUrl, backgroundUrl };
}

router.post('/api/seller/shop', requireAuth, requireSeller, ah(async (req, res) => {
    const data = validateShopBody(req.body);
    if (data.error) return res.status(400).json({ error: data.error });
    const existing = await safe(() => db.getShopsByOwner(req.webUser.id), []);
    if (existing.length >= SHOP_LIMIT) return res.status(400).json({ error: `Mỗi seller chỉ tạo tối đa ${SHOP_LIMIT} shop.` });
    const row = await db.createShop({
        id: randomId(), owner_id: req.webUser.id, name: data.name, description: data.description,
        logo_url: data.logoUrl, background_url: data.backgroundUrl,
    });
    res.json({ ok: true, shop: shopSummary(row, []) });
}));

router.post('/api/seller/shop/:id', requireAuth, requireSeller, ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    if (String(row.owner_id) !== String(req.webUser.id)) return res.status(403).json({ error: 'Bạn không phải chủ shop này.' });
    const data = validateShopBody(req.body);
    if (data.error) return res.status(400).json({ error: data.error });
    const updated = await db.updateShop(row.id, {
        name: data.name, description: data.description, logo_url: data.logoUrl, background_url: data.backgroundUrl,
    });
    res.json({ ok: true, shop: shopSummary({ ...row, ...(updated || {}) }) });
}));

router.post('/api/seller/shop/:id/product', requireAuth, requireSeller, ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    if (String(row.owner_id) !== String(req.webUser.id)) return res.status(403).json({ error: 'Bạn không phải chủ shop này.' });

    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const accountsText = String(req.body.accountsText || '');
    const maxLines = Math.min(2000, Math.max(1, toInt(req.body.maxLines, 2000)));
    const { currency, price } = parsePrice(req.body.priceText);
    if (name.length < 2) return res.status(400).json({ error: 'Tên sản phẩm tối thiểu 2 ký tự.' });
    if (price <= 0) return res.status(400).json({ error: 'Giá sản phẩm phải lớn hơn 0.' });
    const lines = github.parseLines(accountsText);
    if (!lines.length) return res.status(400).json({ error: 'Danh sách tài khoản trống.' });
    if (lines.length > maxLines) return res.status(400).json({ error: `Số tài khoản vượt quá ${maxLines} dòng.` });

    const itemId = randomId();
    const stockInfo = await shop.createStock(name, accountsText, itemId);
    const item = await db.createShopItem({
        id: itemId, name, description, price, price_value: price, currency,
        shop_id: row.id, max_lines: maxLines, line_count: stockInfo.stock,
        logo_url: String(req.body.logoUrl || '').trim() || row.logo_url || '',
        category: 'user-shop', created_by: req.webUser.id,
        ...stockInfo,
    });
    res.json({ ok: true, product: publicProduct(item) });
}));

/** Nạp thêm tài khoản vào kho của 1 sản phẩm (nút "Nhập tài khoản" trong temp). */
router.post('/api/seller/product/:id/accounts', requireAuth, requireSeller, ah(async (req, res) => {
    const item = await db.getShopItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
    const owner = await db.getShop(item.shop_id);
    if (!owner || String(owner.owner_id) !== String(req.webUser.id)) return res.status(403).json({ error: 'Bạn không phải chủ sản phẩm này.' });

    const accountsText = String(req.body.accountsText || '');
    const added = github.parseLines(accountsText);
    if (!added.length) return res.status(400).json({ error: 'Danh sách tài khoản trống.' });
    const maxLines = Math.min(2000, Math.max(1, parseInt(item.max_lines, 10) || 2000));
    const currentStock = effectiveStock(item);
    if (currentStock + added.length > maxLines) return res.status(400).json({ error: `Tối đa ${maxLines} tài khoản cho mỗi sản phẩm.` });

    const updatedStock = await shop.addStock(item, accountsText);
    const patch = { stock: updatedStock.stock, line_count: updatedStock.stock };
    if (updatedStock.stock_content !== undefined) patch.stock_content = updatedStock.stock_content;
    if (updatedStock.gist_id) { patch.gist_id = updatedStock.gist_id; patch.gist_filename = updatedStock.gist_filename; }
    const row = await db.updateShopItem(item.id, patch);
    res.json({ ok: true, added: added.length, product: publicProduct({ ...item, ...patch, ...(row || {}) }) });
}));

async function ownedSellerProduct(req) {
    const item = await db.getShopItem(req.params.id);
    if (!item) return { status: 404, error: 'Không tìm thấy sản phẩm.' };
    const owner = await db.getShop(item.shop_id);
    if (!owner || String(owner.owner_id) !== String(req.webUser.id)) return { status: 403, error: 'Bạn không phải chủ sản phẩm này.' };
    return { item };
}

/** Sửa thông tin sản phẩm: các nút edit/toggle trong bảng sản phẩm của temp. */
router.post('/api/seller/product/:id', requireAuth, requireSeller, ah(async (req, res) => {
    const owned = await ownedSellerProduct(req);
    if (!owned.item) return res.status(owned.status).json({ error: owned.error });
    const patch = {};
    if (req.body.name !== undefined) {
        const name = String(req.body.name).trim();
        if (name.length < 2) return res.status(400).json({ error: 'Tên sản phẩm tối thiểu 2 ký tự.' });
        patch.name = name;
    }
    if (req.body.description !== undefined) patch.description = String(req.body.description).trim();
    if (req.body.logoUrl !== undefined) patch.logo_url = String(req.body.logoUrl).trim();
    if (req.body.priceText !== undefined) {
        const { currency, price } = parsePrice(req.body.priceText);
        if (price <= 0) return res.status(400).json({ error: 'Giá sản phẩm phải lớn hơn 0.' });
        patch.price = price; patch.price_value = price; patch.currency = currency;
    }
    if (req.body.active !== undefined) patch.active = !!req.body.active;
    const row = await db.updateShopItem(req.params.id, patch);
    res.json({ ok: true, product: publicProduct({ ...owned.item, ...patch, ...(row || {}) }) });
}));

router.post('/api/seller/product/:id/toggle', requireAuth, requireSeller, ah(async (req, res) => {
    const owned = await ownedSellerProduct(req);
    if (!owned.item) return res.status(owned.status).json({ error: owned.error });
    const active = owned.item.active === false;
    const row = await db.updateShopItem(req.params.id, { active });
    res.json({ ok: true, product: publicProduct({ ...owned.item, active, ...(row || {}) }) });
}));

/** Ẩn sản phẩm thay vì xoá cứng để không mất lịch sử đơn hàng. */
router.post('/api/seller/product/:id/delete', requireAuth, requireSeller, ah(async (req, res) => {
    const owned = await ownedSellerProduct(req);
    if (!owned.item) return res.status(owned.status).json({ error: owned.error });
    await shop.deleteStock(owned.item.id);
    await db.deleteShopItem(owned.item.id);
    res.json({ ok: true });
}));

/** Xoá gian hàng (chỉ chủ shop). Lịch sử đơn hàng vẫn giữ shop_name/item_name. */
router.post('/api/seller/shop/:id/delete', requireAuth, requireSeller, ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    if (String(row.owner_id) !== String(req.webUser.id)) return res.status(403).json({ error: 'Bạn không phải chủ shop này.' });
    await db.deleteShop(row.id);
    res.json({ ok: true });
}));

router.get('/api/seller/shop/:id/products', requireAuth, requireSeller, ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    if (String(row.owner_id) !== String(req.webUser.id)) return res.status(403).json({ error: 'Bạn không phải chủ shop này.' });
    const products = await Promise.all((await safe(() => db.getShopItemsByShop(row.id, false), [])).map(i => shop.reconcileStock(i)));
    res.json({ products: products.map(publicProduct) });
}));

// ==================== MARKETPLACE ====================
async function loadMarketData() {
    const shops = await safe(() => db.listShops(), []);
    const byShop = await Promise.all(shops.map(async s =>
        Promise.all((await safe(() => db.getShopItemsByShop(s.id, true), [])).map(i => shop.reconcileStock(i)))));
    const [reviews, orders, complaints] = await Promise.all([
        safe(() => db.listReviews(), []),
        safe(() => db.listOrders(), []),
        safe(() => db.listComplaints(), []),
    ]);
    return { shops, byShop, reviews, orders, complaints };
}

/** Seller có tối đa 3 shop: cả 3 dùng chung điểm TB của seller. */
function sellerRatingInfo(ownerId, shops, reviews) {
    const shopIds = new Set(shops.filter(s => String(s.owner_id) === String(ownerId)).map(s => String(s.id)));
    const sellerReviews = reviews.filter(r => shopIds.has(String(r.shop_id)));
    const counted = sellerReviews.filter(r => r.status !== 'hidden' && !r.appealed);
    return {
        rating: counted.length
            ? Number((counted.reduce((s, r) => s + (Number(r.stars) || 0), 0) / counted.length).toFixed(2))
            : 0,
        reviewCount: sellerReviews.filter(r => r.status !== 'hidden').length,
    };
}

function shopMetrics(shopRow, products, reviews, orders, complaints, sellerInfo) {
    const shopId = String(shopRow.id);
    const shopReviews = reviews.filter(r => String(r.shop_id) === shopId);
    const counted = shopReviews.filter(r => r.status !== 'hidden' && !r.appealed);
    const shopOrders = orders.filter(o => String(o.shop_id) === shopId);
    const sales = shopOrders.filter(o => o.status === 'completed')
        .reduce((s, o) => s + (Number(o.quantity) || 0), 0);
    const complaintsCount = complaints.filter(c => String(c.shop_id) === shopId && c.status !== 'rejected').length;
    const cheapest = products.slice().sort((a, b) => (Number(a.price_value === undefined ? a.price : a.price_value)) - (Number(b.price_value === undefined ? b.price : b.price_value)))[0];
    const ageDays = Math.max(0, (Date.now() - time(shopRow.created_at)) / 86400000);
    const rating = sellerInfo ? sellerInfo.rating : (counted.length
        ? Number((counted.reduce((s, r) => s + (Number(r.stars) || 0), 0) / counted.length).toFixed(2))
        : 0);
    const score = rating * 20 + Math.log10(1 + sales) * 15 + Math.min(ageDays, 365) * 0.05 - complaintsCount * 5;
    return {
        id: shopRow.id,
        name: shopRow.name,
        description: shopRow.description || '',
        logoUrl: shopRow.logo_url || '',
        backgroundUrl: safeBackgroundUrl(shopRow.background_url),
        rating,
        reviewCount: sellerInfo ? sellerInfo.reviewCount : shopReviews.filter(r => r.status !== 'hidden').length,
        minPrice: cheapest ? Number(cheapest.price_value === undefined ? cheapest.price : cheapest.price_value) || 0 : 0,
        currency: cheapest && cheapest.currency === 'acoin' ? 'acoin' : 'coin',
        sales,
        createdAt: shopRow.created_at,
        _score: score,
    };
}

function sortShops(shops, filter) {
    const sorted = shops.slice();
    switch (filter) {
        case 'newest': return sorted.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        case 'oldest': return sorted.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
        case 'cheapest': return sorted.sort((a, b) => a.minPrice - b.minPrice);
        case 'priciest': return sorted.sort((a, b) => b.minPrice - a.minPrice);
        case 'topRated': return sorted.sort((a, b) => b.rating - a.rating || b.reviewCount - a.reviewCount);
        case 'bestSelling': return sorted.sort((a, b) => b.sales - a.sales);
        default: return sorted.sort((a, b) => b._score - a._score);
    }
}

async function searchShops({ q = '', filter = 'recommended', page = 1 } = {}) {
    const selected = FILTERS.includes(filter) ? filter : 'recommended';
    const currentPage = Math.max(1, toInt(page, 1));
    const tokens = String(q || '').toLowerCase().split(/\s+/).map(s => s.trim()).filter(Boolean);
    const { shops, byShop, reviews, orders, complaints } = await loadMarketData();

    let list = shops.map((s, i) => shopMetrics(
        s, byShop[i] || [], reviews, orders, complaints, sellerRatingInfo(s.owner_id, shops, reviews)));
    if (tokens.length) {
        list = list.filter((s, i) => {
            const haystack = [
                s.name, s.description,
                ...(byShop[i] || []).map(p => `${p.name || ''} ${p.description || ''}`),
            ].join(' ').toLowerCase();
            return tokens.some(t => haystack.includes(t));
        });
    }
    list = sortShops(list, selected);
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const pageShops = list.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map(s => {
        const { _score, ...rest } = s;
        return rest;
    });
    return { shops: pageShops, page: currentPage, totalPages, total };
}

router.get('/api/user-shop', ah(async (req, res) => {
    const result = await searchShops(req.query);
    res.json({ ...result, filter: FILTERS.includes(req.query.filter) ? req.query.filter : 'recommended' });
}));

router.get('/api/user-shop/:id', ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    const [rawProducts, reviews, sellerRow, allShops] = await Promise.all([
        safe(() => db.getShopItemsByShop(row.id, true), []),
        safe(() => db.listReviews({ shop_id: String(row.id) }), []),
        safe(() => db.getSeller(row.owner_id), null),
        safe(() => db.listShops(), []),
    ]);
    const products = await Promise.all(rawProducts.map(i => shop.reconcileStock(i)));
    const owner = await safe(() => db.getWebUserById(row.owner_id), null);
    const ratingInfo = sellerRatingInfo(row.owner_id, allShops, reviews);
    const seller = {
        id: row.owner_id,
        userId: row.owner_id,
        username: owner ? owner.username : await displayName(row.owner_id),
        // Huy hiệu seller để header shop hiện cạnh tên (metadata, không kèm số tiền).
        badge: owner ? await badges.badgeFor(owner).catch(() => null) : null,
        sellerStatus: sellerRow ? sellerRow.status : 'none',
        rating: ratingInfo.rating,
        reviewCount: ratingInfo.reviewCount,
    };
    // Huy hiệu người mua: gom id rồi tra 1 lần (không N+1), badge có cache 60s.
    const buyerIdList = [...new Set(reviews.map(r => String(r.buyer_id || '')).filter(Boolean))];
    const buyerRows = buyerIdList.length
        ? await db.getWebUsersByIds(buyerIdList).catch(() => [])
        : [];
    const buyerBadges = new Map();
    await Promise.all(buyerRows.map(async buyer => {
        buyerBadges.set(String(buyer.id), await badges.badgeFor(buyer).catch(() => null));
    }));
    const reviewsOut = await Promise.all(reviews.map(async review =>
        publicReview({
            ...review,
            buyer_name: await displayName(review.buyer_id),
            buyer_is_admin: await isAdminUserKey(review.buyer_id),
            buyer_badge: buyerBadges.get(String(review.buyer_id)) || null,
        })));
    res.json({
        shop: shopSummary(row, products),
        products: products.map(publicProduct),
        reviews: reviewsOut,
        seller,
    });
}));

async function loadBuyContext(req, res) {
    const shopRow = await db.getShop(req.params.id);
    if (!shopRow) { res.status(404).json({ error: 'Không tìm thấy shop.' }); return null; }
    const seller = await safe(() => db.getSeller(shopRow.owner_id), null);
    if (!seller || seller.status !== 'active') {
        res.status(403).json({ error: 'Shop này hiện không bán hàng.' });
        return null;
    }
    return shopRow;
}

router.post('/api/user-shop/:id/buy', requireAuth, ah(async (req, res) => {
    const shopRow = await loadBuyContext(req, res);
    if (!shopRow) return;
    let product = await db.getShopItem(req.body.productId);
    if (!product || String(product.shop_id) !== String(shopRow.id) || product.active === false) {
        return res.status(404).json({ error: 'Sản phẩm không tồn tại trong shop này.' });
    }
    product = await shop.reconcileStock(product);
    const quantity = toInt(req.body.quantity, 1);
    // Không giới hạn số lượng mua; tồn kho là giới hạn thực tế.
    if (!Number.isSafeInteger(quantity) || quantity < 1) return res.status(400).json({ error: 'Số lượng phải từ 1 trở lên.' });
    const stock = effectiveStock(product);
    if (stock < quantity) return res.status(400).json({ error: `Kho chỉ còn ${stock} sản phẩm.` });
    const total = (Number(product.price_value === undefined ? product.price : product.price_value) || 0) * quantity;
    if (total <= 0) return res.status(400).json({ error: 'Giá sản phẩm không hợp lệ.' });
    const currency = product.currency === 'acoin' ? 'acoin' : 'coin';
    const key = balanceKey(req.webUser);
    const current = currency === 'acoin'
        ? await db.getAcoin(key)
        : ((await db.getVcoin(key)) + (await db.getCoins(key)));
    if (current < total) {
        return res.status(400).json({ error: `Bạn không đủ ${currency === 'acoin' ? 'ACOIN' : 'coin'} (cần ${total}). Số dư: ${current}.` });
    }

    // Trừ có điều kiện: 2 request đồng thời không cùng qua bước kiểm tra số dư.
    const debit = currency === 'acoin' ? await db.tryDebitAcoin(key, total) : await db.tryDebitSpendable(key, total);
    if (!debit.ok) {
        return res.status(400).json({ error: `Bạn không đủ ${currency === 'acoin' ? 'ACOIN' : 'coin'} (cần ${total}). Số dư: ${currency === 'acoin' ? debit.balance : debit.spendable}.` });
    }

    const refund = async () => {
        if (currency === 'acoin') await db.updateAcoin(key, total).catch(() => {});
        else await db.creditSpent(key, debit).catch(() => {});
    };

    let taken;
    try {
        taken = await shop.takeStock(product, quantity);
    } catch (e) {
        await refund();
        return res.status(400).json({ error: e.message });
    }

    let order;
    try {
        await db.updateShopItem(product.id, taken.stockFields);
        order = await db.createOrder({
            id: randomId(),
            buyer_id: req.webUser.id,
            seller_id: shopRow.owner_id,
            shop_id: shopRow.id,
            shop_name: shopRow.name,
            product_id: product.id,
            item_name: product.name,
            quantity,
            total,
            currency,
            status: 'pending',
            viewed: false,
            payout_state: 'pending',
            seller_amount: Math.floor(total * (1 - FEE_RATE)),
            hold_until: new Date(Date.now() + HOLD_MS).toISOString(),
            accounts: taken.accounts.join('\n'),
        });
        await persistOrder({ ...order, accounts: taken.accounts, createdAt: order.created_at });
    } catch (e) {
        // Hoàn tiền + kho nếu lưu đơn thất bại giữa chừng.
        await refund();
        // restoreStock trả field tồn kho mới; phải ghi lại DB, nếu không kho vẫn giảm dù đã trả account.
        const restored = await shop.restoreStock(product, taken.accounts).catch(() => null);
        if (restored) await db.updateShopItem(product.id, restored).catch(() => {});
        return res.status(500).json({ error: `Mua hàng thất bại: ${e.message}` });
    }
    hook('web:order:purchase', { id: order.id, shopId: shopRow.id, sellerId: shopRow.owner_id, total, currency });
    res.json({ ok: true, order: publicOrder(order, true) });
}));

async function loadOwnOrder(req, res, { seller = false } = {}) {
    const order = await db.getOrder(req.params.id);
    if (!order) { res.status(404).json({ error: 'Không tìm thấy đơn hàng.' }); return null; }
    if (seller) {
        const shopRow = await db.getShop(order.shop_id);
        if (!shopRow || String(shopRow.owner_id) !== String(req.webUser.id)) {
            res.status(403).json({ error: 'Bạn không phải seller của đơn này.' });
            return null;
        }
    } else if (String(order.buyer_id) !== String(req.webUser.id)) {
        res.status(403).json({ error: 'Bạn không phải người mua của đơn này.' });
        return null;
    }
    return order;
}

async function updateOrderAndHistory(order, patch) {
    const updated = { ...order, ...patch };
    await db.updateOrder(order.id, patch);
    await persistOrder({ ...updated, createdAt: updated.created_at || updated.createdAt });
    return updated;
}

async function releasePayout(order) {
    if (!order || order.payout_state !== 'pending' || Number(order.seller_amount) <= 0) return order;
    // Claim có điều kiện trước khi cộng: 2 lần release đồng thời chỉ 1 lần thắng.
    const claimed = await db.patchOrderIf(order.id, { payout_state: 'pending' }, { payout_state: 'releasing' });
    if (!claimed) return order;
    const user = await safe(() => db.getWebUserById(order.seller_id), null);
    const key = user ? balanceKey(user) : `web_${order.seller_id}`;
    try {
        if (order.currency === 'acoin') await db.updateAcoin(key, Number(order.seller_amount));
        else await db.updateCoins(key, Number(order.seller_amount));
    } catch (e) {
        // Cộng lỗi: trả về pending để lần sau thử lại.
        await db.updateOrder(order.id, { payout_state: 'pending' }).catch(() => {});
        throw e;
    }
    return await updateOrderAndHistory({ ...order, payout_state: 'releasing' }, { payout_state: 'released' });
}

router.post('/api/orders/:id/complete', requireAuth, ah(async (req, res) => {
    const order = await loadOwnOrder(req, res);
    if (!order) return;
    if (order.status !== 'pending') return res.status(400).json({ error: 'Đơn này đã được xử lý.' });
    let updated = await updateOrderAndHistory(order, { status: 'completed' });
    if (updated.payout_state === 'pending' && time(updated.hold_until) <= Date.now()) {
        updated = await releasePayout(updated);
    }
    hook('web:order:complete', { id: order.id, sellerId: order.seller_id });
    res.json({ ok: true, order: publicOrder(updated, true) });
}));

router.post('/api/orders/:id/view', requireAuth, ah(async (req, res) => {
    const order = await loadOwnOrder(req, res);
    if (!order) return;
    await updateOrderAndHistory(order, { viewed: true });
    res.json({ ok: true });
}));

router.post('/api/orders/:id/complain', requireAuth, ah(async (req, res) => {
    const order = await loadOwnOrder(req, res);
    if (!order) return;
    if (!['pending', 'completed'].includes(order.status)) return res.status(400).json({ error: 'Đơn này không khiếu nại được.' });
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Nhập lý do khiếu nại.' });
    const complaint = await db.createComplaint({
        id: randomId(), order_id: order.id, shop_id: order.shop_id, seller_id: order.seller_id,
        buyer_id: order.buyer_id, reason, status: 'pending',
    });
    // Chỉ giữ payout khi còn pending; 'released'/'lost' là terminal, không đổi.
    await updateOrderAndHistory(order, {
        status: 'complained',
        ...(order.payout_state === 'pending' ? { payout_state: 'complained' } : {}),
    });
    hook('web:order:complain', { id: complaint.id, orderId: order.id });
    res.json({ ok: true, complaint });
}));

router.post('/api/orders/:id/return', requireAuth, ah(async (req, res) => {
    const order = await loadOwnOrder(req, res);
    if (!order) return;
    if (order.status !== 'pending' || order.viewed) {
        return res.status(400).json({ error: 'Chỉ hoàn đơn còn chờ và chưa xem.' });
    }
    // Mark có điều kiện TRƯỚC khi hoàn tiền: request thứ 2 không hoàn lần nữa.
    const claimed = await db.patchOrderIf(order.id, { status: 'pending' }, {
        status: 'returning', payout_state: 'returning', seller_amount: 0,
    });
    if (!claimed) return res.status(400).json({ error: 'Đơn này đã được xử lý.' });

    const refund = Math.floor(Number(order.total) * REFUND_RATE);
    const key = balanceKey(req.webUser);
    try {
        if (order.currency === 'acoin') await db.updateAcoin(key, refund);
        else await db.updateCoins(key, refund);
    } catch (e) {
        // Hoàn tiền lỗi: trả đơn về pending để thử lại (chưa cộng gì).
        await db.updateOrder(order.id, { status: 'pending', payout_state: order.payout_state, seller_amount: order.seller_amount }).catch(() => {});
        throw e;
    }

    const product = await safe(() => db.getShopItem(order.product_id), null);
    if (product) {
        const accounts = String(order.accounts || '').split('\n').filter(Boolean);
        try {
            const info = await shop.addStock(product, accounts.join('\n'));
            if (info) await db.updateShopItem(product.id, info);
        } catch (e) { /* hoàn kho best-effort */ }
    }
    await updateOrderAndHistory({ ...order, status: 'returning' }, { status: 'returned', payout_state: 'returned', seller_amount: 0 });
    hook('web:order:return', { id: order.id, refund });
    res.json({ ok: true, refund, refundRate: REFUND_RATE });
}));

router.post('/api/orders/:id/appeal', requireAuth, requireSeller, ah(async (req, res) => {
    const order = await loadOwnOrder(req, res, { seller: true });
    if (!order) return;
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Nhập lý do kháng nghị.' });
    const complaints = await safe(() => db.listComplaints({ order_id: String(order.id) }), []);
    const complaint = complaints.find(c => c.status === 'pending' || c.status === 'appealed');
    if (!complaint) return res.status(404).json({ error: 'Không tìm thấy khiếu nại để kháng nghị.' });
    await db.updateComplaint(complaint.id, { status: 'appealed', note: reason });
    res.json({ ok: true, complaint: { ...complaint, status: 'appealed' } });
}));

// ==================== ĐÁNH GIÁ ====================
router.post('/api/user-shop/:id/review', requireAuth, ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    if (String(row.owner_id) === String(req.webUser.id)) return res.status(400).json({ error: 'Không thể đánh giá shop của chính mình.' });
    const content = String(req.body.content || '').trim();
    const stars = toInt(req.body.stars, 0);
    if (!content) return res.status(400).json({ error: 'Nhập nội dung đánh giá.' });
    if (stars < 1 || stars > 5) return res.status(400).json({ error: 'Số sao từ 1-5.' });
    const productId = String(req.body.productId || '');
    const order = await db.getOrder(req.body.orderId);
    if (!order || String(order.buyer_id) !== String(req.webUser.id) || order.status !== 'completed'
        || String(order.shop_id) !== String(row.id) || String(order.product_id) !== productId) {
        return res.status(400).json({ error: 'Bạn cần một đơn đã hoàn thành của sản phẩm này.' });
    }
    const existing = await safe(() => db.listReviews({ buyer_id: String(req.webUser.id) }), []);
    if (existing.some(r => String(r.shop_id) === String(row.id) || String(r.product_id) === productId)) {
        return res.status(409).json({ error: 'Bạn đã đánh giá sản phẩm/shop này rồi.' });
    }
    const review = await db.createReview({
        id: randomId(), shop_id: row.id, product_id: productId, order_id: order.id,
        buyer_id: req.webUser.id, stars, content, status: 'visible',
    });
    hook('web:review:created', { id: review.id, shopId: row.id, stars });
    res.json({ ok: true, review: publicReview({ ...review, buyer_is_admin: await isAdminUserKey(req.webUser.id) }) });
}));

async function loadShopForOwner(req, res) {
    const row = await db.getShop(req.params.id);
    if (!row) { res.status(404).json({ error: 'Không tìm thấy shop.' }); return null; }
    if (String(row.owner_id) !== String(req.webUser.id) && !(await isAdmin(req.webUser.discord_id))) {
        res.status(403).json({ error: 'Bạn không phải chủ shop này.' });
        return null;
    }
    return row;
}

router.post('/api/user-shop/:id/review/:reviewId/reply', requireAuth, ah(async (req, res) => {
    if (!(await loadShopForOwner(req, res))) return;
    const review = await db.getReview(req.params.reviewId);
    if (!review || String(review.shop_id) !== String(req.params.id)) return res.status(404).json({ error: 'Không tìm thấy đánh giá.' });
    const content = String(req.body.content || '').trim();
    if (!content) return res.status(400).json({ error: 'Nhập nội dung phản hồi.' });
    const updated = await db.updateReview(review.id, { admin_reply: content });
    res.json({ ok: true, review: publicReview({ ...review, ...(updated || {}), buyer_is_admin: await isAdminUserKey(review.buyer_id) }) });
}));

router.post('/api/user-shop/:id/review/:reviewId/appeal', requireAuth, ah(async (req, res) => {
    const row = await db.getShop(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy shop.' });
    if (String(row.owner_id) !== String(req.webUser.id)) return res.status(403).json({ error: 'Bạn không phải chủ shop này.' });
    const review = await db.getReview(req.params.reviewId);
    if (!review || String(review.shop_id) !== String(row.id)) return res.status(404).json({ error: 'Không tìm thấy đánh giá.' });
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Nhập lý do kháng nghị.' });
    const updated = await db.updateReview(review.id, { status: 'appealed', appealed: true, appeal_reason: reason });
    hook('web:review:appealed', { id: review.id, shopId: row.id });
    res.json({ ok: true, review: publicReview({ ...review, ...(updated || {}), buyer_is_admin: await isAdminUserKey(review.buyer_id) }) });
}));

// ==================== ADMIN ====================
// Admin thật hoặc seller_manager được xem/duyệt seller.
const sellerAdmin = requireAdminOrRole('seller_manager');

router.get('/api/admin/sellers', sellerAdmin, ah(async (req, res) => {
    const sellers = await listSellers();
    const shops = await safe(() => db.listShops(), []);
    // Gom chủ shop 1 truy vấn thay vì getWebUserById từng seller (không N+1).
    const ownerRows = sellers.length
        ? await db.getWebUsersByIds(sellers.map(s => s.user_id)).catch(() => [])
        : [];
    const owners = new Map((ownerRows || []).map(u => [String(u.id), u]));
    const badgeByUser = new Map();
    await Promise.all([...owners].map(async ([id, user]) => {
        badgeByUser.set(id, await badges.badgeFor(user).catch(() => null));
    }));
    const shopCount = new Map();
    for (const shop of shops || []) {
        const key = String(shop.owner_id);
        shopCount.set(key, (shopCount.get(key) || 0) + 1);
    }
    const out = sellers.map(s => {
        const owner = owners.get(String(s.user_id)) || null;
        return {
            id: s.user_id, userId: s.user_id,
            username: owner ? owner.username : s.user_id,
            badge: owner ? badgeByUser.get(String(owner.id)) || null : null,
            status: s.status || 'pending',
            note: s.note || '',
            shops: shopCount.get(String(s.user_id)) || 0,
            createdAt: s.created_at,
        };
    });
    res.json({ sellers: out });
}));

router.post('/api/admin/sellers/:id/approve', sellerAdmin, ah(async (req, res) => {
    await approveSeller(req.params.id, req.webUser.id);
    hook('web:admin:seller:approved', { id: req.params.id, by: req.webUser.id });
    res.json({ ok: true });
}));

router.post('/api/admin/sellers/:id/reject', sellerAdmin, ah(async (req, res) => {
    try {
        await rejectSeller(req.params.id, req.webUser.id, req.body.reason);
    } catch (e) {
        return res.status(404).json({ error: e.message });
    }
    res.json({ ok: true });
}));

router.get('/api/admin/sellers/settings', sellerAdmin, ah(async (req, res) => {
    res.json({ maxSellers: await getSellerLimit() });
}));

router.post('/api/admin/sellers/settings', sellerAdmin, ah(async (req, res) => {
    const maxSellers = await setSellerLimit(req.body.maxSellers);
    hook('web:admin:seller:settings', { by: req.webUser.id, maxSellers });
    res.json({ ok: true, maxSellers });
}));

// Admin thật hoặc appeal_manager được duyệt/từ chối review & khiếu nại.
const appealAdmin = requireAdminOrRole('appeal_manager');

router.post('/api/admin/reviews/:id/decision', appealAdmin, ah(async (req, res) => {
    try {
        await decideReview(req.params.id, req.body.approve, req.body.note);
    } catch (e) {
        return res.status(404).json({ error: e.message });
    }
    res.json({ ok: true });
}));

/**
 * Danh sách khiếu nại đang mở (pending/appealed) cho admin/appeal manager.
 * Kèm huy hiệu người mua/người bán - chỉ metadata, không kèm số tiền.
 */
router.get('/api/admin/complaints', appealAdmin, ah(async (req, res) => {
    const [pending, appealed] = await Promise.all([
        safe(() => db.listComplaints({ status: 'pending' }), []),
        safe(() => db.listComplaints({ status: 'appealed' }), []),
    ]);
    const rows = [...pending, ...appealed]
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 100);
    // Gom user 1 lần; badge có cache 60s nên không N+1 theo từng khiếu nại.
    const ids = [...new Set(rows
        .flatMap(c => [String(c.buyer_id || ''), String(c.seller_id || '')])
        .filter(Boolean))];
    const users = ids.length ? await safe(() => db.getWebUsersByIds(ids), []) : [];
    const byId = new Map((users || []).map(u => [String(u.id), u]));
    const badgeMap = new Map();
    await Promise.all([...byId.values()].map(async u => {
        badgeMap.set(String(u.id), await badges.badgeFor(u).catch(() => null));
    }));
    const nameOf = id => {
        const u = byId.get(String(id));
        return (u && (u.username || u.discord_id)) || String(id || '').slice(0, 8);
    };
    res.json({
        complaints: rows.map(c => ({
            id: c.id,
            orderId: c.order_id,
            shopId: c.shop_id,
            buyerId: String(c.buyer_id || ''),
            buyerName: nameOf(c.buyer_id),
            buyerBadge: badgeMap.get(String(c.buyer_id)) || null,
            sellerId: String(c.seller_id || ''),
            sellerName: nameOf(c.seller_id),
            sellerBadge: badgeMap.get(String(c.seller_id)) || null,
            reason: c.reason || '',
            note: c.note || '',
            status: c.status || 'pending',
            createdAt: c.created_at || '',
        })),
    });
}));

router.post('/api/admin/complaints/:id/decision', appealAdmin, ah(async (req, res) => {
    try {
        await decideComplaint(req.params.id, req.body.approve, req.body.note);
    } catch (e) {
        return res.status(404).json({ error: e.message });
    }
    res.json({ ok: true });
}));

// ==================== BẢO TRÌ ====================
/**
 * - Seller inactive >30 ngày -> suspended.
 * - Web account inactive >180 ngày -> xoá an toàn (local + Supabase).
 * - Giải ngân đơn đã quá hạn giữ 3 ngày và không có khiếu nại.
 */
async function runMaintenance() {
    const now = Date.now();
    const result = { demoted: 0, deleted: 0 };

    const sellers = await safe(() => db.listSellers(), []);
    for (const seller of sellers) {
        if (seller.status !== 'active') continue;
        const lastRaw = await safe(() => db.getKv(`last_active:${seller.user_id}`), '');
        const user = await safe(() => db.getWebUserById(seller.user_id), null);
        const last = time(lastRaw) || time(seller.updated_at) || time(user && user.updated_at) || time(user && user.created_at);
        if (last && now - last > 30 * 86400000) {
            await db.updateSeller(seller.user_id, { status: 'suspended' });
            result.demoted++;
        }
    }

    const users = await safe(() => db.listWebUsers(2000), []);
    for (const user of users) {
        if (await isAdmin(user.discord_id)) continue;
        const lastRaw = await safe(() => db.getKv(`last_active:${user.id}`), '');
        const last = time(lastRaw) || time(user.updated_at) || time(user.created_at);
        if (last && now - last > 180 * 86400000) {
            await db.deleteWebUserCascade(user.id);
            result.deleted++;
        }
    }

    const pending = await safe(() => db.listOrders({ payout_state: 'pending' }), []);
    for (const order of pending) {
        if (order.status !== 'completed' || time(order.hold_until) > now) continue;
        await releasePayout(order);
    }
    return result;
}

module.exports = {
    // ==== Hợp đồng CONTRACT.md (bot/FE gọi trực tiếp) ====
    approveSeller,
    rejectSeller,
    requestSeller,
    getSellerLimit,
    setSellerLimit,
    SELLER_FULL_MESSAGE,
    searchShops,
    getAcoin,
    adjustAcoin,
    getExchangeRate,
    setExchangeRate,
    getSeller,
    listSellers,
    decideReview,
    decideComplaint,
    getUnreadCount,
    runMaintenance,
    // ==== Helper cho web.js / internal ====
    router,
    ah,
    balanceKey,
    summaryForUser,
    publicProduct,
    publicHistoryOrder,
    publicShop: shopSummary,
    publicOrder,
    parsePrice,
    requireSeller,
    safeBackgroundUrl,
    publicReview,
};
