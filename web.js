/**
 * Web dashboard: API + phục vụ giao diện tĩnh.
 *
 * Đăng ký / đăng nhập tài khoản web riêng, liên kết Discord bằng token 64 ký tự,
 * shop (kho lưu PostgreSQL khi có DATABASE_URL), mua device, nhiệm vụ vượt link, bảng xếp hạng,
 * chuyển coin, hồ sơ và trang admin.
 */
const express = require('express');
const path = require('path');
const crypto = require('crypto');

const db = require('./database');
const services = require('./services');
const ugProvider = require('./ug-provider');
const autoBuyHandler = require('./auto-buy-handler');
const shop = require('./shop');
const github = require('./github');
const weekly = require('./weekly');
const pluginEngine = require('./plugin-engine');
const linkProviders = require('./link-providers');
const economy = require('./economy');
const card2k = require('./card2k');
const marketplace = require('./marketplace');
const sqlStore = require('./sql-store');
const gmailTasks = require('./gmail-tasks');
const meowsShop = require('./meows-shop');
const giftcodes = require('./giftcodes');
const notifications = require('./notifications');
const logBuffer = require('./log-buffer');
const twofa = require('./twofa');
const pin2fa = require('./pin-2fa');
const invites = require('./invites');
const acapcha = require('./acapcha');
const adminRoles = require('./admin-roles');
const userSearch = require('./user-search');
const autobuy = require('./autobuy');
const badges = require('./badges');
const withdraw = require('./withdraw');
const donate = require('./donate');
const manager = require('./manager');
const tokenRedeem = require('./token-redeem');
const postimage = require('./postimage');
const bugReports = require('./bug-reports');
const notepad = require('./notepad');
const passwordReset = require('./password-reset');
const discordOAuth = require('./discord-oauth');
const googleOAuth = require('./google-oauth');
const giftcodeLimits = require('./giftcode-limits');
const accountBans = require('./account-bans');
const bypass = require('./bypass');
const tempmail = require('./tempmail');
const hostIp = require('./host-ip');
const cloudShare = require('./cloud-share');
const cloudStock = require('./public/cloud-stock');
const profileLimits = require('./profile-limits');
const publisher = require('./publisher');
const { createWindowLimiter } = require('./rate-window');
const { getTodayString, getWeekString, nextVnMidnightIso, generateUniqueLinkToken, sha256, randomId, hashPassword, verifyPassword } = require('./utils');

const router = express.Router();
const COOKIE_NAME = 'asynctas_session';
const SESSION_DAYS = 30;
const PAY_MIN = 10;
const PAY_FEE_RATE = 0.05;
const REG_COST = services.REG_COST;
const busyUsers = new Set();
const lastActiveWrites = new Map();
const MAP_CAP = 1000;
/** Giữ Map cache nhỏ: xoá entry cũ nhất khi vượt cap. */
function capMap(cache, cap = MAP_CAP) {
    while (cache.size > cap) cache.delete(cache.keys().next().value);
}
const LAST_ACTIVE_TTL_MS = 60 * 1000;

// server.js gắn điều khiển bot (status/restart) sau khi tạo Discord client.
let botControl = null;
function setBotControl(control) {
    botControl = control && typeof control === 'object' ? control : null;
}

// ==================== TIỆN ÍCH ====================
function ah(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** Fire-and-forget hook cho plugin. emit() tự catch lỗi, không làm chậm request. */
function hook(event, payload = {}) {
    pluginEngine.emit(event, payload);
}

/** Ghi lịch sử mua chung cho Buy Device; lỗi ghi không làm hỏng giao dịch. */
async function recordDevicePurchase(webUser, { itemId, itemName, price, accounts }) {
    try {
        return await db.createPurchase({
            id: randomId(),
            web_user_id: webUser.id,
            item_id: itemId,
            item_name: itemName,
            quantity: 1,
            unit_price: Number(price) || 0,
            total_price: Number(price) || 0,
            accounts: String(accounts || '').slice(0, 4000),
        });
    } catch (e) {
        console.error('[device] không lưu được lịch sử mua:', e.message);
        return null;
    }
}

/** Tổng link user đã vượt trong ngày (cộng mọi provider), dùng cho quà free. */
async function todayLinkCount(key, today) {
    const ids = Object.keys(linkProviders.PROVIDERS);
    const counts = await Promise.all(ids.map(id => db.checkDailyLimit(key, id, today)));
    return counts.reduce((sum, count) => sum + (Number(count) || 0), 0);
}

/**
 * Quà free hôm nay: VMOS thường. Mỗi ngày phải vượt lại ít nhất 1 link.
 * VSPhone thường/free đã bị loại bỏ; VSPhone chỉ còn bản VIP mua qua Meows.
 */
async function claimFreeDevice(key, today) {
    const [vmosClaimed, linkCount] = await Promise.all([
        db.checkDailyLimit(key, 'vmos_free', today),
        todayLinkCount(key, today),
    ]);
    if (vmosClaimed > 0) {
        throw new Error('Hôm nay bạn đã lấy quà free rồi. Quay lại sau 0h giờ VN nhé!');
    }
    if (linkCount < 1) {
        throw new Error('Bạn cần vượt ít nhất 1 link hôm nay để mở quà free.');
    }
    const result = await services.withStockMessage(() => services.regVmosAccount());
    await db.increaseDailyLimit(key, 'vmos_free', today);
    return { result, linkCount };
}

function parseCookies(header) {
    const out = {};
    if (!header) return out;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        // Cookie hỏng (%E0...) không được làm 500 mọi request: giữ nguyên raw.
        let decoded = val;
        try { decoded = decodeURIComponent(val); } catch (e) { decoded = val; }
        if (key) out[key] = decoded;
    }
    return out;
}

function envAdminIds() {
    return (process.env.ADMIN_DISCORD_ID || '').split(',').map(s => s.trim()).filter(Boolean);
}

/** IP admin (tuỳ chọn) hoàn toàn không bị rate limit: ADMIN_IP_WHITELIST=1.2.3.4,5.6.7.8 */
function isWhitelistedAdminIp(req) {
    const list = (process.env.ADMIN_IP_WHITELIST || '').split(',').map(s => s.trim()).filter(Boolean);
    // Chỉ dùng req.ip (Express đã tự lấy hop proxy đúng theo trust proxy).
    // KHÔNG đọc X-Forwarded-For trực tiếp: client gửi được giá trị giả.
    const ip = String(req.ip || '');
    return list.includes(ip);
}

async function isDiscordAdmin(discordId) {
    if (!discordId) return false;
    if (envAdminIds().includes(String(discordId))) return true;
    try { return await db.isAdmin(discordId); } catch (e) { return false; }
}

async function isAdminUser(user) {
    if (!user) return false;
    return isDiscordAdmin(user.discord_id);
}

/**
 * Admin thật luôn có mọi role; người được gán thì theo danh sách trong KV.
 * Role gắn với danh tính web user (Discord ID nếu có, fallback web user id).
 */
async function hasAdminRole(webUser, role) {
    if (!webUser) return false;
    if (await isDiscordAdmin(webUser.discord_id)) return true;
    return adminRoles.hasRole(webUser, role);
}

/** Admin thật hoặc người có ít nhất 1 role quản lý hợp lệ. */
async function hasAnyAdminRole(webUser) {
    if (!webUser) return false;
    if (await isDiscordAdmin(webUser.discord_id)) return true;
    const id = adminRoles.identityId(webUser);
    if (!id) return false;
    const entry = (await adminRoles.listRoles()).find(item => item.id === id);
    return !!(entry && entry.roles.length);
}

function balanceKey(user) {
    return user.discord_id ? String(user.discord_id) : `web_${user.id}`;
}

/**
 * Chặn mua khi Cloud Status mới nhất báo provider hết máy.
 * Trả thông điệp lỗi (đúng câu quy ước) hoặc '' khi được mua.
 * Chỉ đọc cache - không gọi provider/API mạng trong request mua.
 */
function cloudStockBlock(provider) {
    let status = null;
    try { status = services.peekCloudStatus(); } catch (e) { /* lỗi status không chặn mua */ }
    return cloudStock.isOutOfStock(status, provider) ? cloudStock.outOfStockMessage(provider) : '';
}

/**
 * Gom balance key (Discord ID hoặc web_<id>) -> web user, 1 truy vấn mỗi loại.
 * Dùng cho danh sách cần tên/huy hiệu để tránh N+1.
 */
async function webUsersForBalanceKeys(keys) {
    const list = [...new Set((keys || []).map(k => String(k || '')).filter(Boolean))];
    const map = new Map();
    if (!list.length) return map;
    const discordIds = list.filter(k => !k.startsWith('web_'));
    const webIds = list.filter(k => k.startsWith('web_')).map(k => k.slice(4));
    const [byDiscord, byId] = await Promise.all([
        discordIds.length ? db.getWebUsersByDiscordIds(discordIds).catch(() => []) : [],
        webIds.length ? db.getWebUsersByIds(webIds).catch(() => []) : [],
    ]);
    for (const u of byDiscord || []) map.set(String(u.discord_id), u);
    for (const u of byId || []) map.set(`web_${u.id}`, u);
    return map;
}

/**
 * Chuyển toàn bộ ví (coin + ACOIN) khi đổi key sở hữu, ví dụ hủy liên kết Discord.
 * Cộng vào key mới trước rồi mới trừ key cũ; nếu bước sau lỗi thì hoàn lại key mới.
 */
async function moveWallet(fromKey, toKey) {
    if (String(fromKey) === String(toKey)) return { coins: 0, acoin: 0 };
    // Khoá theo CẶP ví (thứ tự cố định) để 2 lần move đồng thời không cùng đọc
    // một số dư rồi cùng cộng/trừ (trước đây 100+100 thành 300).
    const lockKey = `wallet:${[String(fromKey), String(toKey)].sort().join('->')}`;
    return db._withBalanceLock(lockKey, async () => {
        const coins = await db.getCoins(fromKey);
        const acoin = await db.getAcoin(fromKey);
        if (!coins && !acoin) return { coins: 0, acoin: 0 };
        let addedCoins = 0;
        let addedAcoin = 0;
        let removedCoins = 0;
        let removedAcoin = 0;
        try {
            if (coins) { await db.updateCoins(toKey, coins); addedCoins = coins; }
            if (acoin) { await db.updateAcoin(toKey, acoin); addedAcoin = acoin; }
            if (coins) { await db.updateCoins(fromKey, -coins); removedCoins = coins; }
            if (acoin) { await db.updateAcoin(fromKey, -acoin); removedAcoin = acoin; }
        } catch (e) {
            // Hoàn tác từng bước đã chạy để không nhân đôi hoặc mất số dư.
            if (removedAcoin) await db.updateAcoin(fromKey, removedAcoin).catch(() => {});
            if (removedCoins) await db.updateCoins(fromKey, removedCoins).catch(() => {});
            if (addedAcoin) await db.updateAcoin(toKey, -addedAcoin).catch(() => {});
            if (addedCoins) await db.updateCoins(toKey, -addedCoins).catch(() => {});
            throw e;
        }
        return { coins, acoin };
    });
}

/** Browser fingerprint do client gửi lên; chỉ lưu hash phía invite module. */
function clientFingerprint(req) {
    return String(req.body && req.body.fingerprint || req.get('x-browser-fingerprint') || '').trim();
}

/** Acapcha: challenge dùng 1 lần, gắn IP + device + mục đích (register/login). */
async function enforceAcapcha(req, res, purpose) {
    if (acapchaBlocked(req, purpose)) {
        res.status(429).json({ error: 'Quá nhiều lần thử Acapcha, vui lòng đợi.', acapchaRequired: true });
        return false;
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await acapcha.verifyChallenge({
        token: body.captchaToken || '',
        purpose,
        ip: req.ip || 'unknown',
        deviceId: String(body.deviceId || req.get('x-device-id') || '').trim(),
        trace: body.captchaTrace || [],
        // Mode pick: danh sách index ô đã chọn (0-8).
        selection: body.captchaSelection,
        // Chữ ký thiết bị (chỉ bắt buộc khi thiết bị đã đăng ký khoá công khai).
        signature: body.captchaSignature || '',
        ts: body.captchaTs,
        fingerprint: body.captchaFingerprint,
    });
    if (result.ok) {
        // Proof HMAC ngắn hạn để client dùng cho các thao tác nhạy cảm tiếp theo.
        req.captchaProof = result.proof || '';
        acapchaClearFailures(req, purpose);
        return true;
    }
    acapchaRecordFailure(req, purpose);
    res.status(400).json({ error: `Acapcha: ${result.reason || 'không hợp lệ'}`, acapchaRequired: true });
    return false;
}

// Luật ref mới: hoa hồng chỉ còn từ link task (6%), không còn hoa hồng nạp tiền.
// Việc cộng hoa hồng link nằm ở POST /redeem/claim (server.js) sau khi người được
// mời nhận xu vượt link thành công — xem invites.creditLinkCommission.

/** 1 device/browser chỉ gắn với 1 tài khoản. Admin được phép chiếm lại device đang test. */
async function bindDevice(req, res, userId, allowRebind = false) {
    const deviceId = String(req.body.deviceId || req.get('x-device-id') || '').trim();
    if (!deviceId || typeof db.getDeviceAccount !== 'function') return true;
    const existing = await db.getDeviceAccount(deviceId);
    if (existing && String(existing.user_id) !== String(userId)) {
        if (!allowRebind) {
            res.status(409).json({ error: 'Thiết bị này đã gắn với tài khoản khác. Hãy dùng tài khoản đó hoặc thiết bị khác.' });
            return false;
        }
        // Admin đăng nhập từ device đang gắn tài khoản test -> chuyển quyền sở hữu device.
        await db.bindDeviceAccount(deviceId, userId);
        return true;
    }
    if (!existing && typeof db.bindDeviceAccount === 'function') {
        await db.bindDeviceAccount(deviceId, userId);
    }
    return true;
}

// Nền mặc định cho toàn dashboard (admin đổi trong Quản trị → Giao diện).
const DEFAULT_BACKGROUND_URL = 'https://a.storyblok.com/f/178900/1200x1697/7cea549b0c/sword-art-online-clear-visual.jpg/m/filters:quality(95)format(webp)';
const DEFAULT_YOUTUBE_URL = 'https://youtube.com';
const DEFAULT_DISCORD_URL = 'https://discord.com';
const avatarCache = new Map();
const AVATAR_KV_PREFIX = 'custom_avatar:';

/** avatar Discord: ưu tiên kv (lưu lúc /connect, /token), fallback gọi Discord API bằng bot token. */
async function discordAvatar(discordId) {
    if (!discordId) return null;
    try {
        const saved = await db.getKv(`discord_avatar:${discordId}`);
        if (saved) return saved;
    } catch (e) { /* bỏ qua */ }
    if (avatarCache.has(discordId)) return avatarCache.get(discordId);
    try {
        const res = await fetch(`https://discord.com/api/v10/users/${discordId}`, {
            headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN || ''}` },
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        const data = await res.json();
        let url;
        if (data.avatar) {
            const ext = String(data.avatar).startsWith('a_') ? 'gif' : 'png';
            url = `https://cdn.discordapp.com/avatars/${discordId}/${data.avatar}.${ext}?size=128`;
        } else {
            const index = Number((BigInt(discordId) >> 22n) % 6n);
            url = `https://cdn.discordapp.com/embed/avatars/${index}.png`;
        }
        avatarCache.set(discordId, url);
        capMap(avatarCache);
        try { await db.setKv(`discord_avatar:${discordId}`, url); } catch (e) { /* bỏ qua */ }
        return url;
    } catch (e) {
        return null;
    }
}

/**
 * Avatar hiệu lực của user: custom avatar > avatar Discord > null.
 * Null để client tự vẽ identicon; không trả link nội bộ nào khác.
 */
async function effectiveAvatar(user) {
    try {
        const custom = String((await db.getKv(`${AVATAR_KV_PREFIX}${user.id}`)) || '').trim();
        if (custom) return custom;
    } catch (e) { /* KV lỗi: dùng avatar Discord */ }
    return discordAvatar(user.discord_id);
}

/** Role quản lý đã gán cho user (admin thật không cần role vẫn có mọi quyền). */
async function rolesForUser(webUser) {
    try {
        const id = adminRoles.identityId(webUser);
        const entry = (await adminRoles.listRoles()).find(item => item.id === id);
        return entry ? entry.roles : [];
    } catch (e) {
        return [];
    }
}

/** publicUser + role/permission để client hiện menu "Quản lý" và lọc tab. */
async function userPayload(user) {
    const payload = await publicUser(user);
    const roles = await rolesForUser(user);
    payload.adminRoles = roles;
    payload.managerPermissions = adminRoles.permissionsFor(roles);
    return payload;
}

async function publicUser(user) {
    const [balance, vcoin] = await Promise.all([
        db.getCoins(balanceKey(user)),
        db.getVcoin(balanceKey(user)),
    ]);
    const admin = await isDiscordAdmin(user.discord_id);
    const extra = await marketplace.summaryForUser(user);
    let theme = 'bubble';
    let background = DEFAULT_BACKGROUND_URL;
    let youtubeUrl = DEFAULT_YOUTUBE_URL;
    let discordUrl = DEFAULT_DISCORD_URL;
    let displayName = user.username;
    let displayNameChanges = profileLimits.displayNameChangeState(0);
    try {
        theme = (await db.getKv(`theme:${user.id}`)) === 'classic' ? 'classic' : 'bubble';
        background = (await db.getKv('admin_background_url')) || DEFAULT_BACKGROUND_URL;
        youtubeUrl = (await db.getKv('youtube_url')) || DEFAULT_YOUTUBE_URL;
        discordUrl = (await db.getKv('discord_url')) || DEFAULT_DISCORD_URL;
        displayName = (await db.getKv(`display_name:${user.id}`)) || user.username;
        // Giới hạn theo tuần VN (thứ Hai đầu tuần), không phải theo ngày.
        const usedThisWeek = Number(await db.getKv(`display_name_changes:${getWeekString()}:${user.id}`)) || 0;
        displayNameChanges = profileLimits.displayNameChangeState(usedThisWeek);
    } catch (e) { /* bỏ qua */ }
    let inviteInfo = null;
    try { inviteInfo = await invites.infoFor(user); }
    catch (e) { console.error('[invite] infoFor thất bại:', e.message); }
    return {
        id: user.id,
        username: user.username,
        displayName,
        displayNameChanges,
        discordId: user.discord_id || null,
        linked: !!user.discord_id,
        isAdmin: admin,
        balance,
        vcoin,
        linkToken: user.link_token,
        // Token không còn hạn riêng: chỉ đổi khi reset/tạo mới.
        linkTokenExpiresAt: null,
        linkTokenExpired: false,
        twofaEnabled: !!user.twofa_enabled,
        twofaLockedUntil: (user.twofa_lock_until && Date.parse(user.twofa_lock_until) > Date.now()) ? user.twofa_lock_until : null,
        createdAt: user.created_at,
        theme,
        // Chỉ metadata huy hiệu (type/tier/color/label), không kèm số tiền.
        badge: await badges.badgeFor(user),
        avatar: await effectiveAvatar(user),
        background,
        youtubeUrl,
        discordUrl,
        invite: inviteInfo,
        ...extra,
    };
}

function setSessionCookie(req, res, rawToken) {
    const secure = process.env.COOKIE_SECURE === '1' || req.secure;
    const maxAge = SESSION_DAYS * 24 * 60 * 60;
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(rawToken)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
}

function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`);
}

async function createSession(req, res, userId) {
    const raw = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    await db.createWebSession(sha256(raw), userId, expiresAt);
    setSessionCookie(req, res, raw);
    return sha256(raw);
}

async function refreshSessionUser(req) {
    if (req.webUser) req.webUser = await db.getWebUserById(req.webUser.id);
}

// rate limit đơn giản trong bộ nhớ
const rateBuckets = new Map();
function rateLimit(key, max, windowMs, bypass = false) {
    // Admin không bị giới hạn bởi IP/device — kể cả khi đang test bằng tài khoản khác.
    if (bypass) return true;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.reset) {
        rateBuckets.set(key, { count: 1, reset: now + windowMs });
        return true;
    }
    if (bucket.count >= max) return false;
    bucket.count++;
    return true;
}

// Developer API: giới hạn theo GIÂY (ngoài 120 req/phút) để chống spawn request/DDoS.
// 10 req/giây/token và 30 req/giây/IP; polling web 5s/lần không bị ảnh hưởng.
const DEVAPI_TOKEN_PER_SECOND = 10;
const DEVAPI_IP_PER_SECOND = 30;
const devApiSecondLimiter = createWindowLimiter({ windowMs: 1000 });
let devApiThrottleLogAt = 0;

// Đếm riêng các lần Acapcha SAI theo IP + device + username, chỉ ghi khi xác minh thất bại.
const ACAPCHA_FAIL_MAX = 8;
const ACAPCHA_FAIL_WINDOW = 15 * 60 * 1000;
const acapchaFailBuckets = new Map();
function acapchaIdentityKeys(req, purpose) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const keys = [`acapcha-fail:${purpose}:ip:${req.ip || 'unknown'}`];
    const deviceId = String(body.deviceId || req.get('x-device-id') || '').trim();
    if (deviceId) keys.push(`acapcha-fail:${purpose}:dev:${sha256(deviceId)}`);
    const username = String(body.username || '').trim().toLowerCase();
    if (username) keys.push(`acapcha-fail:${purpose}:user:${username}`);
    return keys;
}
/**
 * Khoá dùng để CHẶN: chỉ thiết bị, hoặc username khi không có device id.
 * IP (NAT/4G dùng chung) và username của tài khoản không được khoá mọi người.
 */
function acapchaBlockKeys(req, purpose) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const deviceId = String(body.deviceId || req.get('x-device-id') || '').trim();
    if (deviceId) return [`acapcha-fail:${purpose}:dev:${sha256(deviceId)}`];
    const username = String(body.username || '').trim().toLowerCase();
    return username ? [`acapcha-fail:${purpose}:user:${username}`] : [];
}
function acapchaBlocked(req, purpose) {
    const now = Date.now();
    return acapchaBlockKeys(req, purpose).some(key => {
        const bucket = acapchaFailBuckets.get(key);
        return bucket && now < bucket.reset && bucket.count >= ACAPCHA_FAIL_MAX;
    });
}
function acapchaRecordFailure(req, purpose) {
    const now = Date.now();
    for (const key of acapchaIdentityKeys(req, purpose)) {
        let bucket = acapchaFailBuckets.get(key);
        if (!bucket || now >= bucket.reset) bucket = { count: 0, reset: now + ACAPCHA_FAIL_WINDOW };
        bucket.count++;
        acapchaFailBuckets.set(key, bucket);
    }
}
function acapchaClearFailures(req, purpose) {
    for (const key of acapchaIdentityKeys(req, purpose)) acapchaFailBuckets.delete(key);
}

/**
 * Trust cho rate limit, chỉ dùng dữ liệu đang có.
 * Giả định khi thiếu tín hiệu thì để trung tính (không cộng/không trừ):
 * - Tuổi tài khoản: 0 nếu chưa có user/created_at (khách, đăng ký mới).
 * - Discord: +5 khi đã liên kết, 0 khi chưa/không rõ.
 * - Captcha fail: lấy bucket lớn nhất trong 15 phút theo IP/device/username.
 * - Email/phone/passkey, loại IP, số tài khoản chung IP/khoá, fingerprint:
 *   luồng này chưa thu thập nên bỏ trống (trung tính).
 */
function requestTrust(req, user = null) {
    const account = user || req.webUser || null;
    const created = account && account.created_at ? Date.parse(account.created_at) : NaN;
    const accountAgeDays = Number.isFinite(created) ? Math.max(0, (Date.now() - created) / (24 * 60 * 60 * 1000)) : 0;
    let failures7d = 0;
    for (const purpose of ['login', 'register']) {
        for (const key of acapchaIdentityKeys(req, purpose)) {
            const bucket = acapchaFailBuckets.get(key);
            if (bucket) failures7d = Math.max(failures7d, bucket.count);
        }
    }
    return acapcha.computeTrust({
        accountAgeDays,
        discordLinked: !!(account && account.discord_id),
        failures7d,
    });
}

/** Mức strict giảm một nửa hạn mức; standard/light giữ nguyên (deny xử lý riêng trước đó). */
function trustRateLimit(max, level) {
    return level === 'strict' ? Math.max(1, Math.ceil(max / 2)) : max;
}

/** Dọn bucket rate limit / captcha fail đã hết hạn để Map không phình mãi. */
function pruneRateBuckets() {
    const now = Date.now();
    for (const [key, bucket] of rateBuckets) if (!bucket || now > bucket.reset) rateBuckets.delete(key);
    for (const [key, bucket] of acapchaFailBuckets) if (!bucket || now > bucket.reset) acapchaFailBuckets.delete(key);
}
setInterval(pruneRateBuckets, 5 * 60 * 1000).unref?.();

/**
 * Dọn KV hết hạn định kỳ (KV không có TTL): challenge acapcha, jti proof,
 * replay acapcha, giftcode_manager_used của ngày cũ, redeem_meta cũ.
 */
async function cleanupExpiredKv() {
    const now = Date.now();
    const today = getTodayString();
    // Xoá hẳn row thay vì ghi chuỗi rỗng: KV không phình thêm mỗi lần dọn.
    const clear = async key => { try { await db.deleteKv(key); } catch (e) { /* ignore */ } };
    const parse = value => { try { return JSON.parse(value); } catch (e) { return null; } };
    try {
        for (const row of await db.listKv('acapcha:')) {
            // Chỉ challenge (key acapcha:<64 hex>), bỏ key thiết bị/proof/replay.
            if (!/^acapcha:[0-9a-f]{64}$/.test(String(row.key))) continue;
            const rec = parse(row.value);
            if (rec && Number(rec.expiresAt) && Number(rec.expiresAt) < now - 60 * 60 * 1000) await clear(row.key);
        }
        for (const row of await db.listKv('acapcha:proof:jti:')) {
            const rec = parse(row.value);
            if (rec && Number(rec.exp) && Number(rec.exp) < now) await clear(row.key);
        }
        // Replay pick/trail quá TTL 24h không còn tác dụng, xoá hẳn.
        for (const row of await db.listKv(acapcha.REPLAY_PREFIX)) {
            const rec = parse(row.value);
            const at = Number(rec && rec.at);
            if (!at || at < now - acapcha.REPLAY_TTL_MS) await clear(row.key);
        }
        for (const row of await db.listKv('giftcode_manager_used:')) {
            const day = String(row.key).split(':').pop();
            if (day && day < today) await clear(row.key);
        }
        for (const row of await db.listKv('redeem_meta:')) {
            const rec = parse(row.value) || {};
            const at = Number(rec.at || rec.createdAt || 0);
            if (at && at < now - 7 * 24 * 60 * 60 * 1000) await clear(row.key);
        }
    } catch (e) {
        console.error('[cleanup-kv] lỗi:', e.message);
    }
}
setInterval(() => { cleanupExpiredKv().catch(() => {}); }, 30 * 60 * 1000).unref?.();

// Giữ raw body để verify chữ ký webhook nạp coin (HMAC trên chuỗi thô).
router.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); },
}));
router.use(express.urlencoded({ extended: true }));

// ==================== DEVELOPER API TOKEN ====================
// Token gọi API bằng danh tính của user. Chỉ lưu hash; IP trắng theo token,
// danh sách rỗng = cho phép tất cả (0.0.0.0/0). Không dùng để mua device/cloud.

async function readDevApiIps(userId) {
    try {
        const raw = await db.getKv(`dev_api_ips:${userId}`);
        const list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list.filter(Boolean) : [];
    } catch (e) { return []; }
}

function devApiTokenFrom(req) {
    const auth = String(req.get('authorization') || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    if (bearer) return bearer[1].trim();
    return String(req.get('x-api-key') || '').trim();
}

function normalizeIp(value) {
    let ip = String(value || '').trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    return ip;
}

function ipv4ToInt(ip) {
    const parts = String(ip || '').split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function ipMatches(clientIp, rule) {
    const ip = normalizeIp(clientIp);
    const target = String(rule || '').trim();
    if (!target) return false;
    if (target.includes('/')) {
        const [base, bitsRaw] = target.split('/');
        const bits = Number(bitsRaw);
        const a = ipv4ToInt(ip);
        const b = ipv4ToInt(normalizeIp(base));
        if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        return ((a & mask) >>> 0) === ((b & mask) >>> 0);
    }
    return normalizeIp(target) === ip;
}

/** Danh sách rỗng = toàn bộ IP (0.0.0.0/0). */
function ipAllowed(clientIp, list) {
    const rules = Array.isArray(list) ? list : [];
    if (!rules.length) return true;
    return rules.some(rule => ipMatches(clientIp, rule));
}

function normalizeIps(raw) {
    const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/);
    const out = [];
    for (const item of list) {
        const value = String(item || '').trim();
        if (!value) continue;
        if (!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(value)) throw new Error(`IP không hợp lệ: ${value}`);
        if (!out.includes(value)) out.push(value);
    }
    return out.slice(0, 50);
}

// nạp user từ cookie (hoặc Developer API token) cho mọi request
router.use(ah(async (req, res, next) => {
    req.webUser = null;
    req.sessionId = null;
    const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (raw) {
        const session = await db.getWebSession(sha256(raw));
        if (session) {
            const user = await db.getWebUserById(session.user_id);
            if (user) {
                req.webUser = user;
                req.sessionId = sha256(raw);
                // Chỉ lưu timestamp (không log request). Bỏ qua API auth & throttle 60s.
                const key = `last_active:${user.id}`;
                const now = Date.now();
                if (!/^\/api\/auth\//.test(req.path) && now - (lastActiveWrites.get(key) || 0) > LAST_ACTIVE_TTL_MS) {
                    // Dọn entry quá hạn trước khi thêm để Map không phình mãi.
                    if (lastActiveWrites.size >= MAP_CAP) {
                        const cutoff = now - LAST_ACTIVE_TTL_MS;
                        for (const [mapKey, at] of lastActiveWrites) if (at < cutoff) lastActiveWrites.delete(mapKey);
                        capMap(lastActiveWrites);
                    }
                    lastActiveWrites.set(key, now);
                    Promise.resolve(db.setKv(key, new Date(now).toISOString())).catch(() => {});
                }
            }
        }
    }

    if (!req.webUser) {
        const token = devApiTokenFrom(req);
        // AI API key (Bearer ask-...) không phải link token — /v1/* tự xác thực.
        if (token && /^ask-/i.test(token)) return next();
        if (token) {
            // Dùng chính token đăng nhập web (link_token); không có hạn riêng.
            const user = await db.getWebUserByLinkToken(token);
            if (!user) return res.status(401).json({ error: 'API token không hợp lệ hoặc đã bị reset.' });
            const ips = await readDevApiIps(user.id);
            if (!ipAllowed(req.ip, ips)) {
                return res.status(403).json({ error: `IP ${req.ip || '?'} không nằm trong danh sách trắng của token.` });
            }
            // Chặn burst theo giây trước (token + IP), rồi mới tới hạn mức 120/phút.
            const tokenAllowed = devApiSecondLimiter.hit(`devapi-token:${user.id}`, DEVAPI_TOKEN_PER_SECOND);
            const ipBurstAllowed = devApiSecondLimiter.hit(`devapi-ip:${req.ip || 'unknown'}`, DEVAPI_IP_PER_SECOND);
            if (!tokenAllowed || !ipBurstAllowed) {
                const waitMs = Math.max(
                    tokenAllowed ? 0 : devApiSecondLimiter.retryAfterMs(`devapi-token:${user.id}`),
                    ipBurstAllowed ? 0 : devApiSecondLimiter.retryAfterMs(`devapi-ip:${req.ip || 'unknown'}`),
                );
                const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
                res.set('Retry-After', String(retryAfter));
                // Log ngắn, tối đa 1 lần/10s để không spam khi bị flood.
                if (Date.now() - devApiThrottleLogAt > 10 * 1000) {
                    devApiThrottleLogAt = Date.now();
                    console.warn(`[devapi] chặn burst: user ${user.id} ip ${req.ip || '?'} (${retryAfter}s)`);
                }
                return res.status(429).json({
                    error: 'Quá nhiều request mỗi giây, chậm lại một chút.',
                    retryAfter,
                });
            }
            if (!rateLimit(`devapi:${user.id}`, 120, 60 * 1000)) {
                return res.status(429).json({ error: 'Quá nhiều request, chậm lại một chút.' });
            }
            req.webUser = user;
            req.devApiToken = { id: user.id, name: 'login-token' };
            if (/^\/api\/device\/buycloud/.test(req.path)) {
                return res.status(403).json({ error: 'Developer API không được dùng để mua device/cloud. Mua account vẫn được.' });
            }
        }
    }
    next();
}));

// ==================== KHOÁ TÀI KHOẢN (ban/tempban) ====================
// Chặn mọi API khi tài khoản bị khoá, trừ đúng route xem thông báo khoá.
// Static assets không đi qua router API nên vẫn tải được để hiện popup.
const ACCOUNT_LOCK_EXEMPT = [/^\/api\/account\/lock$/];
router.use(ah(async (req, res, next) => {
    if (!req.webUser) return next();
    const routePath = String(req.path || '');
    if (ACCOUNT_LOCK_EXEMPT.some(re => re.test(routePath))) return next();
    const info = await accountBans.findLock([req.webUser.id, req.webUser.discord_id]);
    if (!info) return next();
    return res.status(403).json({
        error: 'Tài khoản đã bị khoá.',
        accountLocked: true,
        until: info.until,
        reason: info.reason,
        remainingMs: info.remainingMs,
    });
}));

/** Thông tin khoá để popup hiển thị đếm ngược và kiểm tra lại. */
router.get('/api/account/lock', ah(async (req, res) => {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    const info = await accountBans.findLock([req.webUser.id, req.webUser.discord_id]);
    res.json({
        locked: !!info,
        until: info ? info.until : null,
        reason: info ? info.reason : '',
        remainingMs: info ? info.remainingMs : 0,
    });
}));

// ==================== CAPTCHA PROOF (DPoP-like) ====================
const CAPTCHA_PROOF_HEADER = 'x-captcha-proof';
// Log lỗi proof tối đa 1 lần/phút/IP (proof hết hạn sau 120s nên trước đây spam mỗi request).
const captchaProofLogAt = new Map();
/** Nhóm route nhạy cảm: đổi mật khẩu, reset token, chuyển xu, nạp coin, mua hàng/device. */
const CAPTCHA_PROOF_PATHS = [
    /^\/api\/profile\/password$/,
    /^\/api\/profile\/token$/,
    /^\/api\/transfers$/,
    /^\/api\/topup\/(cards|bank\/request)$/,
    /^\/api\/shop\/buy$/,
    /^\/api\/device\/(buycloud|reg|meows|vmos-free|vsphone\/(getss|account))$/,
];

function captchaProofEnforced() {
    return String(process.env.CAPTCHA_PROOF_ENFORCE || '') === '1';
}

function captchaProofSensitive(req) {
    if (String(req.method || '').toUpperCase() !== 'POST') return false;
    return CAPTCHA_PROOF_PATHS.some(re => re.test(String(req.path || '')));
}

/**
 * Proof HMAC sau captcha: chỉ kiểm khi client gửi header X-Captcha-Proof.
 * - Luôn verify + log kết quả khi có header.
 * - Chỉ chặn khi CAPTCHA_PROOF_ENFORCE=1 và route nhạy cảm.
 * - Không áp dụng cho Developer API token (x-api-key/Bearer link_token) hay invokeApi nội bộ
 *   của bot (invokeApi gọi thẳng handler, không qua middleware này).
 * - Proof dùng 1 lần: chỉ tiêu thụ jti khi thật sự enforce, để proof còn dùng được cho
 *   thao tác nhạy cảm sau các request thường.
 */
router.use(ah(async (req, res, next) => {
    const proof = String(req.get(CAPTCHA_PROOF_HEADER) || '').trim();
    // Chỉ enforce khi request đã có danh tính web: request chưa đăng nhập để requireAuth trả 401 như cũ.
    const enforced = captchaProofSensitive(req) && captchaProofEnforced() && !req.devApiToken && !!req.webUser;
    if (!proof) {
        if (enforced) {
            return res.status(403).json({ error: 'Thiếu xác minh captcha cho thao tác này.', captchaProofRequired: true });
        }
        return next();
    }
    const payload = await acapcha.verifyToken(proof);
    if (!payload) {
        // Báo client xoá proof cũ khỏi bộ nhớ (hết hạn/sai) để không gửi lại mãi.
        res.set('X-Captcha-Proof-Invalid', '1');
        const logKey = String(req.ip || '?');
        if (Date.now() - (captchaProofLogAt.get(logKey) || 0) > 60 * 1000) {
            // Map chỉ để throttle log: dọn entry cũ khi phình.
            if (captchaProofLogAt.size > 500) {
                const cutoff = Date.now() - 60 * 1000;
                for (const [key, at] of captchaProofLogAt) if (at < cutoff) captchaProofLogAt.delete(key);
            }
            captchaProofLogAt.set(logKey, Date.now());
            console.warn(`[captcha-proof] không hợp lệ path=${req.path} ip=${logKey}`);
        }
        if (enforced) {
            return res.status(403).json({ error: 'Captcha proof không hợp lệ hoặc đã hết hạn.', captchaProofRequired: true });
        }
        return next();
    }
    if (!enforced) {
        console.log(`[captcha-proof] hợp lệ (log-only) path=${req.path} act=${payload.act || ''}`);
        return next();
    }
    const consumed = await acapcha.consumeToken(proof);
    if (!consumed) {
        console.warn(`[captcha-proof] đã dùng path=${req.path} jti=${payload.jti || ''}`);
        return res.status(403).json({ error: 'Captcha proof đã được dùng.', captchaProofRequired: true });
    }
    req.captchaProofPayload = consumed;
    // Client biết proof đã bị tiêu thụ để xoá khỏi bộ nhớ.
    res.set('X-Captcha-Proof-Consumed', '1');
    console.log(`[captcha-proof] đã dùng path=${req.path} act=${consumed.act || ''}`);
    next();
}));

// Cấu hình Developer API: dùng chính token đăng nhập web + IP whitelist theo user.
router.get('/api/devapi/config', requireAuth, ah(async (req, res) => {
    res.json({
        token: req.webUser.link_token || '',
        ips: await readDevApiIps(req.webUser.id),
        rateLimitPerMinute: 120,
        rateLimitPerSecond: DEVAPI_TOKEN_PER_SECOND,
        ipRateLimitPerSecond: DEVAPI_IP_PER_SECOND,
        blocked: ['/api/device/buycloud'],
    });
}));

router.post('/api/devapi/ips', requireAuth, ah(async (req, res) => {
    let ips;
    try { ips = normalizeIps(req.body.ips); } catch (e) { return res.status(400).json({ error: e.message }); }
    await db.setKv(`dev_api_ips:${req.webUser.id}`, JSON.stringify(ips));
    hook('web:devapi:ips', { by: req.webUser.id, count: ips.length });
    res.json({ ok: true, ips });
}));

function requireAuth(req, res, next) {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    next();
}

async function requireAdmin(req, res, next) {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    if (!(await isDiscordAdmin(req.webUser.discord_id))) {
        return res.status(403).json({ error: 'Chỉ admin (đã liên kết Discord) mới truy cập được.' });
    }
    next();
}

/** Cho admin thật hoặc người được gán đúng role quản lý (vd seller_manager). */
function requireAdminOrRole(role) {
    return ah(async (req, res, next) => {
        if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
        if (await hasAdminRole(req.webUser, role)) return next();
        return res.status(403).json({ error: `Bạn không có quyền ${role}.` });
    });
}

/** Trạng thái 2FA an toàn để trả về cho chính user đó (không kèm secret). */
function twofaStatusPayload(user) {
    const lockUntil = user && user.twofa_lock_until && Date.parse(user.twofa_lock_until) > Date.now()
        ? user.twofa_lock_until : null;
    // Khoá đã hết hạn thì trả lại đủ 3 lượt thử ngay cả khi DB chưa kịp dọn counter.
    const failed = (user && user.twofa_lock_until && !lockUntil)
        ? 0 : (Number(user && user.twofa_failed_attempts) || 0);
    return {
        enabled: !!(user && user.twofa_enabled),
        lockedUntil: lockUntil,
        attemptsLeft: Math.max(0, twofa.MAX_ATTEMPTS - failed),
        secretConfigured: !!(user && user.twofa_secret),
    };
}

/**
 * Kiểm tra mã TOTP sau khi đã xác thực đúng mật khẩu/token.
 * Trả false và tự gửi response nếu từ chối; trả true nếu được tiếp tục.
 */
async function enforceTotp(res, user, rawCode) {
    if (!twofaStatusPayload(user).enabled) return true;
    const status = twofaStatusPayload(user);
    if (status.lockedUntil) {
        res.status(403).json({
            error: 'Tài khoản bị khoá 15 phút do sai mã 2FA quá 3 lần.',
            lockedUntil: status.lockedUntil,
        });
        return false;
    }
    let failed = Number(user.twofa_failed_attempts) || 0;
    if (user.twofa_lock_until) {
        // Khoá cũ đã hết hạn: xoá counter để user có lại 3 lượt, không bị khoá ngay ở lượt sai tiếp theo.
        failed = 0;
        await db.updateWebUser(user.id, { twofa_failed_attempts: 0, twofa_lock_until: null });
        user.twofa_failed_attempts = 0;
        user.twofa_lock_until = null;
    }
    const code = String(rawCode == null ? '' : rawCode).trim();
    if (!twofa.CODE_RE.test(code)) {
        res.status(403).json({ error: 'Nhập mã 2FA 6 chữ số.', requiresTwoFactor: true });
        return false;
    }
    if (!twofa.verifyCode(user.twofa_secret, code)) {
        failed += 1;
        if (failed >= twofa.MAX_ATTEMPTS) {
            const lockedUntil = new Date(Date.now() + twofa.LOCK_MS).toISOString();
            await db.updateWebUser(user.id, { twofa_failed_attempts: failed, twofa_lock_until: lockedUntil });
            res.status(403).json({
                error: 'Sai mã 2FA quá 3 lần. Tài khoản bị khoá 15 phút.',
                lockedUntil,
                requiresTwoFactor: true,
            });
        } else {
            await db.updateWebUser(user.id, { twofa_failed_attempts: failed });
            res.status(403).json({
                error: `Sai mã 2FA. Còn ${twofa.MAX_ATTEMPTS - failed} lần thử.`,
                requiresTwoFactor: true,
                attemptsLeft: twofa.MAX_ATTEMPTS - failed,
            });
        }
        return false;
    }
    if (Number(user.twofa_failed_attempts) || user.twofa_lock_until) {
        await db.updateWebUser(user.id, { twofa_failed_attempts: 0, twofa_lock_until: null });
    }
    return true;
}

/**
 * Kiểm tra MỌI lớp 2FA đang bật: TOTP trước (giữ nguyên hành vi cũ), rồi PIN.
 * Trả false và tự gửi response nếu từ chối; true nếu được tiếp tục.
 */
async function enforceTwoFactor(res, user, rawCode, rawPin) {
    if (!rateLimit(`2fa:${user.id}`, 10, 5 * 60 * 1000)) {
        res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi ít phút.' });
        return false;
    }
    if (!(await enforceTotp(res, user, rawCode))) return false;
    if (!(await pin2fa.hasPin(user.id))) return true;
    const pin = String(rawPin == null ? '' : rawPin);
    if (!pin) {
        res.status(403).json({ error: 'Nhập PIN 2FA.', requiresTwoFactor: true, requiresPin: true });
        return false;
    }
    if (!(await pin2fa.verifyPin(user.id, pin))) {
        res.status(403).json({ error: 'PIN 2FA không đúng.', requiresTwoFactor: true, requiresPin: true });
        return false;
    }
    return true;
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

// Tên đăng nhập phải có ít nhất 1 chữ cái
function usernameHasLetter(value) {
    return /[A-Za-z]/.test(String(value || ''));
}

// Lấy tên Discord thật để hiển thị BXH (cache trong RAM)
// Bot đã lưu tên vào KV discord_name:<id> — ưu tiên KV, kể cả tên toàn ký tự đặc biệt.
async function discordNameFromKv(id) {
    try {
        const saved = await db.getKv(`discord_name:${id}`);
        return saved && String(saved).trim() ? String(saved) : null;
    } catch (e) {
        return null;
    }
}

const discordNameCache = new Map();
async function discordUsername(id) {
    const key = String(id || '');
    if (!/^\d{15,25}$/.test(key)) return null;
    if (discordNameCache.has(key)) return discordNameCache.get(key);
    const token = process.env.DISCORD_TOKEN;
    if (!token) return null;
    try {
        const res = await fetch(`https://discord.com/api/v10/users/${key}`, {
            headers: { Authorization: `Bot ${token}` },
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) { discordNameCache.set(key, null); capMap(discordNameCache); return null; }
        const data = await res.json();
        const name = data.global_name || data.username || null;
        discordNameCache.set(key, name);
        capMap(discordNameCache);
        return name;
    } catch (e) {
        return null;
    }
}

// ==================== AUTH ====================
router.post('/api/auth/register', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const bypass = isWhitelistedAdminIp(req);
    const trustLevel = bypass ? 'light' : acapcha.challengeLevel(requestTrust(req));
    if (!bypass && trustLevel === 'deny') {
        return res.status(429).json({ error: 'Độ tin cậy của phiên quá thấp, vui lòng thử lại sau.', challengeLevel: trustLevel });
    }
    if (!rateLimit(`reg:${ip}`, trustRateLimit(10, trustLevel), 60 * 60 * 1000, bypass)) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    if (!(await enforceAcapcha(req, res, 'register'))) return;

    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
        return res.status(400).json({ error: 'Tên đăng nhập 3-24 ký tự, chỉ gồm chữ, số và dấu gạch dưới.' });
    }
    if (!usernameHasLetter(username)) {
        return res.status(400).json({ error: 'Tên đăng nhập phải có ít nhất 1 chữ cái.' });
    }
    if (password.length < 6) return res.status(400).json({ error: 'Mật khẩu tối thiểu 6 ký tự.' });

    const existing = await db.getWebUserByUsername(username);
    if (existing) return res.status(409).json({ error: 'Tên đăng nhập đã tồn tại.' });

    const inviteCode = String(req.body.inviteCode || req.query.invite || '').trim();
    let inviteRow = null;
    if (inviteCode) {
        inviteRow = await invites.resolveCode(inviteCode);
        if (!inviteRow) return res.status(400).json({ error: 'Mã invite không tồn tại.' });
    }

    const deviceId = String(req.body.deviceId || req.get('x-device-id') || '').trim();
    if (deviceId && typeof db.getDeviceAccount === 'function') {
        const bound = await db.getDeviceAccount(deviceId);
        if (bound) return res.status(409).json({ error: 'Thiết bị này đã gắn với tài khoản khác. Hãy đăng nhập tài khoản đó hoặc dùng thiết bị khác.' });
    }

    const linkToken = await generateUniqueLinkToken(db);
    const user = await db.createWebUser({
        id: randomId(),
        username,
        password_hash: hashPassword(password),
        link_token: linkToken,
    });
    if (inviteRow) {
        try {
            await invites.bindInvite({ invitee: user, code: inviteRow.code, ip, fingerprint: clientFingerprint(req), deviceId });
        } catch (e) { console.error('[invite] bind lúc đăng ký thất bại:', e.message); }
    }
    if (!(await bindDevice(req, res, user.id))) return;
    await createSession(req, res, user.id);
    hook('web:user:registered', { id: user.id, username: user.username, ip: req.ip, inviteCode: inviteRow ? inviteRow.code : '' });
    res.json({ user: await userPayload(user), captchaProof: req.captchaProof || null });
}));

router.post('/api/auth/login', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const user = await db.getWebUserByUsername(username);
    // Admin không bị chặn bởi số lần thử theo IP hay theo device đã gắn tài khoản test.
    const adminBypass = (await isAdminUser(user)) || isWhitelistedAdminIp(req);
    const trustLevel = adminBypass ? 'light' : acapcha.challengeLevel(requestTrust(req, user));
    if (!adminBypass && trustLevel === 'deny') {
        return res.status(429).json({ error: 'Độ tin cậy của phiên quá thấp, vui lòng thử lại sau.', challengeLevel: trustLevel });
    }
    if (!rateLimit(`login:${ip}`, trustRateLimit(20, trustLevel), 15 * 60 * 1000, adminBypass)) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    if (!(await enforceAcapcha(req, res, 'login'))) return;
    if (!user || !verifyPassword(password, user.password_hash)) {
        return res.status(401).json({ error: 'Sai tên đăng nhập hoặc mật khẩu.' });
    }
    if (!(await enforceTwoFactor(res, user, req.body.code, req.body.pin))) return;
    if (!usernameHasLetter(user.username)) {
        return res.status(403).json({
            error: 'Tên đăng nhập của bạn chỉ có số. Hãy đổi tên trước khi tiếp tục.',
            requiresUsernameChange: true,
            currentUsername: user.username,
            twofaEnabled: !!user.twofa_enabled,
            pinEnabled: await pin2fa.hasPin(user.id),
        });
    }
    if (!(await bindDevice(req, res, user.id, adminBypass))) return;
    await createSession(req, res, user.id);
    hook('web:user:login', { id: user.id, username: user.username, method: 'password', ip: req.ip });
    res.json({ user: await userPayload(user), captchaProof: req.captchaProof || null });
}));

// Đổi tên cho tài khoản cũ chỉ toàn số (chưa cần session, dùng mật khẩu để xác thực)
router.post('/api/auth/claim-username', ah(async (req, res) => {
    // Cùng rate limit chống brute-force mật khẩu như đăng nhập.
    // (Chưa gắn Acapcha: modal đổi tên không có widget captcha riêng và challenge
    // của lần đăng nhập trước đã bị tiêu thụ.)
    const ip = req.ip || 'unknown';
    if (!rateLimit(`claim:${ip}`, 10, 15 * 60 * 1000, isWhitelistedAdminIp(req))) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    const currentUsername = String(req.body.currentUsername || '').trim();
    const newUsername = String(req.body.newUsername || '').trim();
    const password = String(req.body.password || '');
    const token = String(req.body.token || '').trim();

    const user = await db.getWebUserByUsername(currentUsername);
    if (!user) return res.status(401).json({ error: 'Thông tin xác thực không đúng.' });
    const tokenUser = token ? await db.getWebUserByLinkToken(token) : null;
    if (!verifyPassword(password, user.password_hash) && !(tokenUser && tokenUser.id === user.id)) {
        return res.status(401).json({ error: 'Thông tin xác thực không đúng.' });
    }
    if (!(await enforceTwoFactor(res, user, req.body.code, req.body.pin))) return;
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(newUsername) || !usernameHasLetter(newUsername)) {
        return res.status(400).json({ error: 'Tên mới 3-24 ký tự, có ít nhất 1 chữ cái.' });
    }
    const exists = await db.getWebUserByUsername(newUsername);
    if (exists && exists.id !== user.id) return res.status(409).json({ error: 'Tên này đã được dùng.' });

    await db.updateWebUser(user.id, { username: newUsername, username_lower: newUsername.toLowerCase() });
    user.username = newUsername;
    user.username_lower = newUsername.toLowerCase();
    await createSession(req, res, user.id);
    hook('web:user:renamed', { id: user.id, from: currentUsername, to: newUsername });
    res.json({ user: await userPayload(user) });
}));

// Đăng nhập bằng token Discord (token có hạn = link_token trên web)
router.post('/api/auth/discord-token', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const adminBypass = isWhitelistedAdminIp(req);
    const trustLevel = adminBypass ? 'light' : acapcha.challengeLevel(requestTrust(req));
    if (!adminBypass && trustLevel === 'deny') {
        return res.status(429).json({ error: 'Độ tin cậy của phiên quá thấp, vui lòng thử lại sau.', challengeLevel: trustLevel });
    }
    if (!rateLimit(`tok:${ip}`, trustRateLimit(20, trustLevel), 15 * 60 * 1000, adminBypass)) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    if (!(await enforceAcapcha(req, res, 'login'))) return;

    const token = String(req.body.token || '').trim();
    if (!/^[A-Za-z0-9]{64}$/.test(token)) {
        return res.status(400).json({ error: 'Token phải đúng 64 ký tự chữ và số.' });
    }
    const user = await db.getWebUserByLinkToken(token);
    if (!user) return res.status(401).json({ error: 'Token không hợp lệ hoặc đã hết hạn.' });
    if (!(await enforceTwoFactor(res, user, req.body.code, req.body.pin))) return;
    if (!usernameHasLetter(user.username)) {
        return res.status(403).json({
            error: 'Tên đăng nhập của bạn chỉ có số. Hãy đổi tên trước khi tiếp tục.',
            requiresUsernameChange: true,
            currentUsername: user.username,
            twofaEnabled: !!user.twofa_enabled,
            pinEnabled: await pin2fa.hasPin(user.id),
            token,
        });
    }
    const tokenAdmin = (await isAdminUser(user)) || adminBypass;
    if (!(await bindDevice(req, res, user.id, tokenAdmin))) return;
    await createSession(req, res, user.id);
    hook('web:user:login', { id: user.id, username: user.username, method: 'discord-token', discordId: user.discord_id || null });
    res.json({ user: await userPayload(user), captchaProof: req.captchaProof || null });
}));

// ==================== QUÊN MẬT KHẨU / OAUTH DISCORD ====================
const PASSWORD_RESET_TTL_LABEL = '15 phút';

/** Gửi tin nhắn Discord qua botControl (server.js cung cấp sendDm). */
async function sendDiscordDm(discordId, content) {
    if (!botControl || typeof botControl.sendDm !== 'function') {
        throw new Error('Bot Discord chưa sẵn sàng để gửi tin nhắn.');
    }
    await botControl.sendDm(String(discordId), String(content));
}

function passwordResetMessage(code) {
    return `🔐 ASYNCTAS - mã đặt lại mật khẩu: **${code}** (hết hạn sau ${PASSWORD_RESET_TTL_LABEL}). Không chia sẻ mã này.`;
}

/** Tên user web duy nhất cho OAuth (thêm hậu tố nếu đã tồn tại). */
async function uniqueWebUsername(base) {
    let name = String(base || '').slice(0, 24);
    for (let i = 2; i <= 100; i++) {
        if (!(await db.getWebUserByUsername(name))) return name;
        name = `${String(base).slice(0, 19)}_${i}`.slice(0, 24);
    }
    return `${String(base).slice(0, 14)}_${Date.now().toString(36)}`.slice(0, 24);
}

/** Có đủ env OAuth không - client dùng để ẩn/hiện nút. */
router.get('/api/auth/options', ah(async (req, res) => {
    res.json({ discord: discordOAuth.config(req).enabled, google: googleOAuth.config(req).enabled });
}));

/**
 * State OAuth phải gắn với đúng trình duyệt bắt đầu luồng đăng nhập, không chỉ
 * nằm trong KV (kẻ tấn công có state hợp lệ của mình vẫn ép được nạn nhân).
 * Cookie HttpOnly + SameSite=Lax: Discord redirect bằng GET nên vẫn gửi lại,
 * JS trên trang không đọc được. Path hẹp đúng route OAuth.
 */
const OAUTH_STATE_COOKIE = 'oauth_state';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function oauthStateCookieOptions(req) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        path: '/api/auth/discord',
        maxAge: OAUTH_STATE_TTL_MS,
        secure: process.env.COOKIE_SECURE === '1' || !!(req && req.secure),
    };
}

router.get('/api/auth/discord', ah(async (req, res) => {
    // Luôn truyền req: redirect_uri lúc authorize phải trùng lúc đổi token.
    const config = discordOAuth.config(req);
    if (!config.enabled) return res.status(503).json({ error: 'Chưa cấu hình đăng nhập Discord.' });
    const state = await discordOAuth.createState();
    res.cookie(OAUTH_STATE_COOKIE, state, oauthStateCookieOptions(req));
    res.redirect(discordOAuth.authorizeUrl(state, req));
}));

router.get('/api/auth/discord/callback', ah(async (req, res) => {
    const config = discordOAuth.config(req);
    if (!config.enabled) return res.status(503).json({ error: 'Chưa cấu hình đăng nhập Discord.' });
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const cookieState = String(parseCookies(req.headers.cookie)[OAUTH_STATE_COOKIE] || '');
    // State dùng 1 lần: xoá cookie ngay, kể cả khi lệch.
    res.clearCookie(OAUTH_STATE_COOKIE, { path: '/api/auth/discord' });
    // Query state phải trùng cookie của chính trình duyệt này -> chặn login CSRF.
    if (!code || !state || !cookieState || state !== cookieState || !(await discordOAuth.consumeState(state))) {
        return res.redirect('/?discord=error');
    }
    try {
        const accessToken = await discordOAuth.exchangeCode(code, req);
        const profile = await discordOAuth.fetchUser(accessToken);
        let user = await db.getWebUserByDiscordId(profile.id);
        if (!user) {
            // Tạo web user mới từ Discord; mật khẩu ngẫu nhiên (đăng nhập bằng OAuth / token).
            const username = await uniqueWebUsername(discordOAuth.sanitizeUsername(profile.globalName || profile.username, profile.id));
            user = await db.createWebUser({
                id: randomId(),
                username,
                password_hash: hashPassword(crypto.randomBytes(32).toString('hex')),
                link_token: await generateUniqueLinkToken(db),
                discord_id: String(profile.id),
            });
        }
        // Tài khoản bật 2FA/PIN: KHÔNG tạo session ngay. Phát ticket ngắn hạn để
        // client nhập mã; chỉ tạo session sau khi enforceTwoFactor thành công.
        if (user.twofa_enabled || await pin2fa.hasPin(user.id)) {
            const ticket = crypto.randomBytes(32).toString('hex');
            await db.setKv(`oauth_pending:${sha256(ticket)}`, JSON.stringify({
                userId: user.id,
                expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            }));
            hook('web:user:oauth-twofa', { id: user.id });
            return res.redirect(`/?discord=2fa&ticket=${encodeURIComponent(ticket)}`);
        }
        await createSession(req, res, user.id);
        hook('web:user:login', { id: user.id, username: user.username, method: 'discord-oauth', discordId: profile.id });
        return res.redirect('/#dashboard');
    } catch (e) {
        // Không log code/token/secret.
        console.error('[oauth] Discord login lỗi:', e.message);
        return res.redirect('/?discord=error');
    }
}));

/** Bước 2 của OAuth Discord khi tài khoản bật 2FA/PIN: xác thực mã rồi mới tạo session. */
router.post('/api/auth/discord/2fa', ah(async (req, res) => {
    const ticket = String(req.body.ticket || '');
    if (!ticket) return res.status(400).json({ error: 'Thiếu mã phiên đăng nhập.' });
    const kvKey = `oauth_pending:${sha256(ticket)}`;
    const raw = await db.getKv(kvKey);
    if (!raw) return res.status(401).json({ error: 'Phiên đăng nhập Discord đã hết hạn, hãy thử lại.' });
    let pending = null;
    try { pending = JSON.parse(raw); } catch (e) { pending = null; }
    if (!pending || !pending.userId || Date.parse(pending.expiresAt) <= Date.now()) {
        await db.deleteKv(kvKey);
        return res.status(401).json({ error: 'Phiên đăng nhập Discord đã hết hạn, hãy thử lại.' });
    }
    const user = await db.getWebUserById(pending.userId);
    if (!user) {
        await db.deleteKv(kvKey);
        return res.status(401).json({ error: 'Tài khoản không tồn tại.' });
    }
    if (!(await enforceTwoFactor(res, user, req.body.code, req.body.pin))) return;
    await db.deleteKv(kvKey);
    await createSession(req, res, user.id);
    hook('web:user:login', { id: user.id, username: user.username, method: 'discord-oauth-2fa' });
    res.json({ user: await userPayload(user) });
}));

// Cookie state OAuth Google (HttpOnly, SameSite=Lax, path hẹp đúng route Google)
const OAUTH_STATE_GOOGLE_COOKIE = 'oauth_state_google';
const OAUTH_STATE_GOOGLE_TTL_MS = 10 * 60 * 1000;

function googleStateCookieOptions(req) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        path: '/api/auth/google',
        maxAge: OAUTH_STATE_GOOGLE_TTL_MS,
        secure: process.env.COOKIE_SECURE === '1' || !!(req && req.secure),
    };
}

/** Cookie state path hẹp; state dùng 1 lần (KV). Cookie path khác Discord. */
router.get('/api/auth/google', ah(async (req, res) => {
    const config = googleOAuth.config(req);
    if (!config.enabled) return res.status(503).json({ error: 'Chưa cấu hình đăng nhập Google.' });
    const state = await googleOAuth.createState();
    res.cookie(OAUTH_STATE_GOOGLE_COOKIE, state, googleStateCookieOptions(req));
    res.redirect(googleOAuth.authorizeUrl(state, req));
}));

router.get('/api/auth/google/callback', ah(async (req, res) => {
    const config = googleOAuth.config(req);
    if (!config.enabled) return res.status(503).json({ error: 'Chưa cấu hình đăng nhập Google.' });
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const cookieState = String(parseCookies(req.headers.cookie)[OAUTH_STATE_GOOGLE_COOKIE] || '');
    res.clearCookie(OAUTH_STATE_GOOGLE_COOKIE, { path: '/api/auth/google' });
    if (!code || !state || !cookieState || state !== cookieState || !(await googleOAuth.consumeState(state))) {
        return res.redirect('/?google=error');
    }
    try {
        const { accessToken } = await googleOAuth.exchangeCode(code, req);
        const profile = await googleOAuth.fetchUser(accessToken);
        // Tra cứu web user theo danh tính Google (KV); không có cột google_id.
        const mapRaw = await db.getKv(`google:user:${profile.id}`);
        let user = null;
        if (mapRaw) {
            try {
                const map = JSON.parse(mapRaw);
                if (map && map.userId) user = await db.getWebUserById(map.userId);
            } catch (e) { user = null; }
        }
        if (!user) {
            const username = await uniqueWebUsername(googleOAuth.sanitizeUsername(
                profile.name || (profile.email && profile.email.split('@')[0]) || `google_${profile.id.slice(-6)}`,
                profile.id,
            ));
            user = await db.createWebUser({
                id: randomId(),
                username,
                password_hash: hashPassword(crypto.randomBytes(32).toString('hex')),
                link_token: await generateUniqueLinkToken(db),
            });
            await db.setKv(`google:user:${profile.id}`, JSON.stringify({ userId: user.id, email: profile.email, name: profile.name, picture: profile.picture }));
        }
        if (user.twofa_enabled || await pin2fa.hasPin(user.id)) {
            const ticket = crypto.randomBytes(32).toString('hex');
            await db.setKv(`oauth_pending:${sha256(ticket)}`, JSON.stringify({
                userId: user.id,
                expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            }));
            hook('web:user:google-oauth-twofa', { id: user.id });
            return res.redirect(`/?google=2fa&ticket=${encodeURIComponent(ticket)}`);
        }
        await createSession(req, res, user.id);
        hook('web:user:login', { id: user.id, username: user.username, method: 'google-oauth', googleId: profile.id });
        return res.redirect('/#dashboard');
    } catch (e) {
        // Không log code/token/secret.
        console.error('[oauth] Google login lỗi:', e.message);
        return res.redirect('/?google=error');
    }
}));

/** Bước 2 của OAuth Google khi tài khoản bật 2FA/PIN: xác thực mã rồi mới tạo session. */
router.post('/api/auth/google/2fa', ah(async (req, res) => {
    const ticket = String(req.body.ticket || '');
    if (!ticket) return res.status(400).json({ error: 'Thiếu mã phiên đăng nhập.' });
    const kvKey = `oauth_pending:${sha256(ticket)}`;
    const raw = await db.getKv(kvKey);
    if (!raw) return res.status(401).json({ error: 'Phiên đăng nhập Google đã hết hạn, hãy thử lại.' });
    let pending = null;
    try { pending = JSON.parse(raw); } catch (e) { pending = null; }
    if (!pending || !pending.userId || Date.parse(pending.expiresAt) <= Date.now()) {
        await db.deleteKv(kvKey);
        return res.status(401).json({ error: 'Phiên đăng nhập Google đã hết hạn, hãy thử lại.' });
    }
    const user = await db.getWebUserById(pending.userId);
    if (!user) {
        await db.deleteKv(kvKey);
        return res.status(401).json({ error: 'Tài khoản không tồn tại.' });
    }
    if (!(await enforceTwoFactor(res, user, req.body.code, req.body.pin))) return;
    await db.deleteKv(kvKey);
    await createSession(req, res, user.id);
    hook('web:user:login', { id: user.id, username: user.username, method: 'google-oauth-2fa' });
    res.json({ user: await userPayload(user) });
}));

router.post('/api/auth/forgot', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const username = String(req.body.username || '').trim();
    if (!username) return res.status(400).json({ error: 'Nhập tên tài khoản web.' });
    if (!rateLimit(`forgot:ip:${ip}`, 10, 15 * 60 * 1000)
        || !rateLimit(`forgot:user:${username.toLowerCase()}`, 5, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    const user = await db.getWebUserByUsername(username);
    if (!user) return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    if (!user.discord_id) return res.status(400).json({ error: 'Tài khoản chưa liên kết Discord nên không thể nhận mã.' });
    try {
        await passwordReset.issueCode(user.id, code => sendDiscordDm(user.discord_id, passwordResetMessage(code)));
    } catch (e) {
        return res.status(502).json({ error: `Không gửi được mã qua Discord: ${e.message}` });
    }
    hook('web:auth:forgot', { userId: user.id });
    res.json({ ok: true, message: 'Đã gửi mã qua tin nhắn Discord.', pinRequired: await pin2fa.hasPin(user.id) });
}));

router.post('/api/auth/forgot/resend', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const username = String(req.body.username || '').trim();
    if (!username) return res.status(400).json({ error: 'Nhập tên tài khoản web.' });
    if (!rateLimit(`forgot:ip:${ip}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    const user = await db.getWebUserByUsername(username);
    if (!user) return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    if (!user.discord_id) return res.status(400).json({ error: 'Tài khoản chưa liên kết Discord.' });
    const gate = await passwordReset.canResend(user.id);
    if (!gate.ok) return res.status(429).json({ error: `Vui lòng đợi ${Math.ceil(gate.waitMs / 1000)} giây rồi gửi lại.` });
    try {
        await passwordReset.issueCode(user.id, code => sendDiscordDm(user.discord_id, passwordResetMessage(code)));
    } catch (e) {
        return res.status(502).json({ error: `Không gửi được mã qua Discord: ${e.message}` });
    }
    res.json({ ok: true, message: 'Đã gửi lại mã.' });
}));

router.post('/api/auth/forgot/verify', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const username = String(req.body.username || '').trim();
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (!rateLimit(`forgot:verify:${ip}`, 30, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });
    }
    if (!username || !code) return res.status(400).json({ error: 'Nhập tài khoản và mã.' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'Mật khẩu mới tối thiểu 6 ký tự.' });
    const user = await db.getWebUserByUsername(username);
    if (!user) return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });

    // PIN 2FA (nếu bật) phải khớp trước khi cho đặt lại mật khẩu.
    if (await pin2fa.hasPin(user.id)) {
        const pin = String(req.body.pin || '');
        if (!pin) return res.status(400).json({ error: 'Tài khoản có PIN 2FA, hãy nhập PIN.', requiresPin: true });
        if (!(await pin2fa.verifyPin(user.id, pin))) {
            return res.status(400).json({ error: 'PIN 2FA không đúng.', requiresPin: true });
        }
    }

    let result;
    try {
        result = await passwordReset.verifyCode(user.id, code, async newCode => {
            await sendDiscordDm(user.discord_id, passwordResetMessage(newCode));
        });
    } catch (e) {
        return res.status(502).json({ error: `Không gửi lại được mã qua Discord: ${e.message}` });
    }
    if (!result.ok) {
        if (result.reason === 'too_many') return res.status(400).json({ error: 'Sai mã 3 lần, đã gửi mã mới qua Discord.', regenerated: true });
        if (result.reason === 'expired') return res.status(400).json({ error: 'Mã đã hết hạn, hãy yêu cầu mã mới.' });
        if (result.reason === 'missing') return res.status(400).json({ error: 'Chưa có mã hiệu lực, hãy yêu cầu mã mới.' });
        return res.status(400).json({ error: `Mã không đúng. Còn ${result.attemptsLeft} lần thử.` });
    }
    await db.updateWebUser(user.id, { password_hash: hashPassword(newPassword) });
    // Đăng xuất mọi phiên web cũ sau khi đổi mật khẩu.
    await db.deleteWebSessionsForUser(user.id).catch(() => {});
    hook('web:auth:password-reset', { userId: user.id });
    res.json({ ok: true });
}));

router.post('/api/auth/logout', ah(async (req, res) => {
    const userId = req.webUser && req.webUser.id;
    if (req.sessionId) await db.deleteWebSession(req.sessionId);
    clearSessionCookie(res);
    hook('web:user:logout', { id: userId });
    if (userId) push.unregisterUserTokens(userId).catch(e => console.error('[push] unregister lúc logout lỗi:', e.message));
    res.json({ ok: true });
}));

/** Nhãn bản cập nhật của riêng user: FE gọi âm thầm, khác nhãn thì reload để lấy số dư mới. */
router.get('/api/version', ah(async (req, res) => {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    res.set('Cache-Control', 'no-store');
    res.json({ version: await db.getCoinVersion(balanceKey(req.webUser)) });
}));

router.get('/api/background', ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ url: (await db.getKv('admin_background_url')) || DEFAULT_BACKGROUND_URL });
}));

/** Acapcha: đăng ký khoá công khai ECDSA của thiết bị (1 lần / thiết bị, không cần session). */
router.post('/api/acapcha/register', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const deviceId = String(body.deviceId || req.get('x-device-id') || '').trim();
    const bypass = isWhitelistedAdminIp(req);
    const allowed =
        rateLimit(`acapcha:register:ip:${ip}`, 20, 5 * 60 * 1000, bypass) &&
        (!deviceId || rateLimit(`acapcha:register:dev:${sha256(deviceId)}`, 10, 5 * 60 * 1000, bypass));
    if (!allowed) {
        return res.status(429).json({ error: 'Quá nhiều lần đăng ký Acapcha, vui lòng đợi.' });
    }
    const result = await acapcha.registerDeviceKey({
        deviceId,
        publicJwk: body.publicKey || body.publicJwk,
        fingerprint: body.fingerprint,
        // Client mất private key (xoá IndexedDB/profile) thì phải thay khoá,
        // nếu không sẽ kẹt mãi ở lỗi "chữ ký không hợp lệ".
        rotate: body.rotate === true || body.rotate === '1',
    });
    if (!result.ok) return res.status(400).json({ error: `Acapcha: ${result.reason || 'không hợp lệ'}` });
    res.json({ ok: true, kid: result.kid });
}));

/** Acapcha: tạo challenge cho form đăng nhập/đăng ký (không cần session). */
router.post('/api/acapcha/challenge', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const deviceId = String(body.deviceId || req.get('x-device-id') || '').trim();
    const username = String(body.username || '').trim().toLowerCase();
    const bypass = isWhitelistedAdminIp(req);
    const trustLevel = bypass ? 'light' : acapcha.challengeLevel(requestTrust(req));
    if (!bypass && trustLevel === 'deny') {
        return res.status(429).json({ error: 'Độ tin cậy của phiên quá thấp, vui lòng thử lại sau.', challengeLevel: trustLevel });
    }
    const allowed =
        rateLimit(`acapcha:ip:${ip}`, trustRateLimit(24, trustLevel), 5 * 60 * 1000, bypass) &&
        (!deviceId || rateLimit(`acapcha:dev:${sha256(deviceId)}`, trustRateLimit(12, trustLevel), 5 * 60 * 1000, bypass)) &&
        (!username || rateLimit(`acapcha:user:${username}`, trustRateLimit(15, trustLevel), 5 * 60 * 1000, bypass));
    if (!allowed) {
        return res.status(429).json({ error: 'Quá nhiều lần tạo Acapcha, vui lòng đợi.', challengeLevel: trustLevel });
    }
    const purpose = String(body.purpose || 'login') === 'register' ? 'register' : 'login';
    const challenge = await acapcha.createChallenge({ purpose, ip, deviceId, mode: req.body && req.body.mode });
    res.json({ ok: true, ...challenge, challengeLevel: trustLevel, board: { width: challenge.width, height: challenge.height } });
}));

/**
 * Acapcha: kiểm chữ ký thiết bị ngay khi người dùng bấm xác nhận, KHÔNG tiêu token.
 * Nhờ vậy lỗi "chữ ký không hợp lệ" hiện ra tại chỗ thay vì chỉ lộ lúc submit form.
 * Token vẫn còn nguyên cho lần submit thật (enforceAcapcha tiêu thụ 1 lần).
 */
router.post('/api/acapcha/precheck', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const deviceId = String(body.deviceId || req.get('x-device-id') || '').trim();
    const bypass = isWhitelistedAdminIp(req);
    if (!rateLimit(`acapcha:pre:${ip}`, 40, 5 * 60 * 1000, bypass)) {
        return res.status(429).json({ error: 'Quá nhiều lần kiểm Acapcha, vui lòng đợi.' });
    }
    const purpose = String(body.purpose || 'login') === 'register' ? 'register' : 'login';
    const result = await acapcha.verifyChallenge({
        token: body.captchaToken || '',
        purpose,
        ip,
        deviceId,
        trace: body.captchaTrace || [],
        selection: body.captchaSelection,
        signature: body.captchaSignature || '',
        ts: body.captchaTs,
        fingerprint: body.captchaFingerprint,
        precheck: true,
    });
    if (!result.ok) {
        return res.status(400).json({ ok: false, error: `Acapcha: ${result.reason || 'không hợp lệ'}`, acapchaRequired: true });
    }
    res.json({ ok: true, precheck: true });
}));

router.get('/api/me', ah(async (req, res) => {
    if (!req.webUser) return res.json({ user: null });
    const user = await userPayload(req.webUser);
    const extra = await marketplace.summaryForUser(req.webUser);
    const { language, acoin, exchangeRate, sellerStatus, isSeller, unreadMessages } = extra;
    // FE đọc cả 2 dạng: me.user.acoin và me.acoin.
    // contacts.unread (số tin chưa reply) được tính trong GET /api/messages/contacts.
    // deviceCosts / googleReward giúp FE hiển thị đúng giá & thưởng sau khi admin đổi trong Kinh tế.
    res.json({
        user, language, acoin, exchangeRate, sellerStatus, isSeller, unreadMessages,
        deviceCosts: economy.snapshot().deviceCosts,
        googleReward: economy.snapshot().googleReward,
    });
}));

// ==================== INVITE / REFERRAL ====================
router.get('/api/invite/me', requireAuth, ah(async (req, res) => {
    res.json(await invites.infoFor(req.webUser));
}));

router.post('/api/invite/redeem', requireAuth, ah(async (req, res) => {
    try {
        const binding = await invites.bindInvite({
            invitee: req.webUser,
            code: String(req.body.inviteCode || '').trim(),
            ip: req.ip || 'unknown',
            fingerprint: clientFingerprint(req),
            deviceId: String(req.body.deviceId || req.get('x-device-id') || '').trim(),
        });
        hook('web:invite:bound', { userId: req.webUser.id, code: binding.code, inviterId: binding.inviterId, counted: binding.counted });
        res.json({ ok: true, binding });
    } catch (e) {
        res.status(Number(e.status) || 400).json({ error: e.message });
    }
}));

router.get('/api/leaderboard/invite', requireAuth, ah(async (req, res) => {
    const top = await invites.leaderboard(10);
    res.json({ leaderboard: await decorate(top, 'value') });
}));

// ==================== HỒ SƠ ====================
router.post('/api/profile/password', requireAuth, ah(async (req, res) => {
    const current = String(req.body.currentPassword || '');
    const next = String(req.body.newPassword || '');
    if (!verifyPassword(current, req.webUser.password_hash)) return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng.' });
    if (next.length < 6) return res.status(400).json({ error: 'Mật khẩu mới tối thiểu 6 ký tự.' });
    await db.updateWebUser(req.webUser.id, { password_hash: hashPassword(next) });
    await db.deleteWebSessionsForUser(req.webUser.id, req.sessionId);
    hook('web:profile:password', { id: req.webUser.id });
    res.json({ ok: true });
}));

router.post('/api/profile/token', requireAuth, ah(async (req, res) => {
    if (!rateLimit(`token:${req.webUser.id}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Đổi token quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    // Cho phép reset cả tài khoản đã liên kết: token luôn hiển thị và có hạn.
    const { token, expiresAt } = await db.rotateLinkToken(req.webUser.id);
    hook('web:profile:token', { id: req.webUser.id });
    res.json({ linkToken: token, expiresAt });
}));

/**
 * Hủy liên kết Discord để có thể /connect sang tài khoản Discord khác.
 * Bắt buộc nhập mật khẩu web. Coin + ACOIN được giữ lại trong ví web_<id>
 * để lần /connect tiếp theo chuyển sang Discord mới, không bị mất số dư.
 */
router.post('/api/profile/unlink-discord', requireAuth, ah(async (req, res) => {
    const user = req.webUser;
    if (!user.discord_id) return res.status(400).json({ error: 'Tài khoản chưa liên kết Discord.' });
    if (!rateLimit(`unlink:${user.id}`, 5, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Hủy liên kết quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    // Gọi từ bot qua invokeApi (req.internal) thì không cần mật khẩu web;
    // request HTTP thật từ trình duyệt vẫn bắt buộc mật khẩu.
    if (req.internal !== true) {
        const password = String(req.body.password || '');
        if (!password) return res.status(400).json({ error: 'Nhập mật khẩu hiện tại để hủy liên kết.' });
        if (!verifyPassword(password, user.password_hash)) {
            return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng.' });
        }
    }

    const oldKey = String(user.discord_id);
    const webKey = `web_${user.id}`;
    // Nơi giữ/gộp coin + ACOIN sau khi huỷ: 'discord' (mặc định) hoặc 'web'.
    const target = String(req.body.target || 'discord').toLowerCase() === 'web' ? 'web' : 'discord';
    const keepKey = target === 'web' ? webKey : oldKey;
    const otherKey = target === 'web' ? oldKey : webKey;
    const moved = await moveWallet(otherKey, keepKey);
    try {
        await db.updateWebUser(user.id, { discord_id: null });
    } catch (e) {
        // Không đổi được liên kết thì trả ví về chỗ cũ để tránh mất số dư.
        await moveWallet(keepKey, otherKey).catch(err =>
            console.error('[unlink] hoàn ví thất bại:', err.message));
        throw e;
    }
    user.discord_id = null;

    // Giữ số link tuần hiện tại; lần /connect sau sẽ gộp tiếp vào Discord mới.
    try {
        const period = await weekly.getLinkPeriod();
        await db.mergeLinkStats(oldKey, webKey, period);
    } catch (e) {
        console.error('[unlink] không gộp được BXH vượt link:', e.message);
    }

    hook('web:profile:unlink-discord', {
        id: user.id, discordId: oldKey, target, movedCoins: moved.coins, movedAcoin: moved.acoin,
    });
    res.json({ ok: true, target, moved, user: await userPayload(user) });
}));

// ==================== 2FA ====================
router.get('/api/2fa/status', requireAuth, ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ...twofaStatusPayload(req.webUser), pinEnabled: await pin2fa.hasPin(req.webUser.id) });
}));

/** Tạo secret nhưng chưa bật; user phải nhập 1 mã đúng để xác nhận. */
router.post('/api/2fa/setup', requireAuth, ah(async (req, res) => {
    if (req.webUser.twofa_enabled) return res.status(400).json({ error: '2FA đang bật. Hãy tắt trước khi tạo secret mới.' });
    if (!rateLimit(`2fa-setup:${req.webUser.id}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Tạo secret quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    const secret = twofa.generateSecret();
    await db.updateWebUser(req.webUser.id, {
        twofa_secret: secret,
        twofa_failed_attempts: 0,
        twofa_lock_until: null,
    });
    hook('web:2fa:setup', { id: req.webUser.id });
    res.json({
        secret,
        otpauthUrl: twofa.buildOtpauthUri({ secret, account: req.webUser.username }),
        ...twofaStatusPayload({ ...req.webUser, twofa_secret: secret }),
    });
}));

/** Chỉ trả secret cho chính user đã đăng nhập (dùng để hiện trong mục 2FA trên web). */
router.get('/api/2fa/secret', requireAuth, ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = req.webUser.twofa_secret || null;
    res.json({
        secret,
        // Chỉ của chính user đang đăng nhập; client vẽ QR local từ URI này.
        otpauthUrl: secret ? twofa.buildOtpauthUri({ secret, account: req.webUser.username }) : null,
        enabled: !!req.webUser.twofa_enabled,
        stepSeconds: twofa.STEP_SECONDS,
    });
}));

/** Mã 6 chữ số đang dùng, để web tự làm mới mỗi 15s mà không phải gửi lại secret. */
router.get('/api/2fa/code', requireAuth, ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = req.webUser.twofa_enabled ? req.webUser.twofa_secret : null;
    const stepMs = twofa.STEP_SECONDS * 1000;
    const now = Date.now();
    res.json({
        code: secret ? twofa.currentCode(secret) : null,
        enabled: !!secret,
        stepSeconds: twofa.STEP_SECONDS,
        expiresAt: new Date(Math.floor(now / stepMs) * stepMs + stepMs).toISOString(),
    });
}));

router.post('/api/2fa/enable', requireAuth, ah(async (req, res) => {
    const secret = req.webUser.twofa_secret;
    if (!secret) return res.status(400).json({ error: 'Chưa tạo secret 2FA. Hãy bấm Bật 2FA trước.' });
    if (req.webUser.twofa_enabled) return res.json({ ok: true, ...twofaStatusPayload(req.webUser) });
    const code = String(req.body && req.body.code || '').trim();
    if (!twofa.verifyCode(secret, code)) return res.status(400).json({ error: 'Mã 2FA không đúng.' });
    await db.updateWebUser(req.webUser.id, {
        twofa_enabled: true,
        twofa_failed_attempts: 0,
        twofa_lock_until: null,
    });
    hook('web:2fa:enabled', { id: req.webUser.id });
    res.json({ ok: true, ...twofaStatusPayload({ ...req.webUser, twofa_enabled: true, twofa_failed_attempts: 0, twofa_lock_until: null }) });
}));

router.post('/api/2fa/disable', requireAuth, ah(async (req, res) => {
    if (!req.webUser.twofa_enabled) return res.json({ ok: true, ...twofaStatusPayload(req.webUser) });
    if (!(await enforceTotp(res, req.webUser, req.body && req.body.code))) return;
    await db.updateWebUser(req.webUser.id, {
        twofa_enabled: false,
        twofa_secret: null,
        twofa_failed_attempts: 0,
        twofa_lock_until: null,
    });
    hook('web:2fa:disabled', { id: req.webUser.id });
    res.json({ ok: true, ...twofaStatusPayload({ ...req.webUser, twofa_enabled: false, twofa_secret: null }) });
}));

// ==================== PIN 2FA (lớp phụ, độc lập với TOTP) ====================
router.get('/api/2fa/pin/status', requireAuth, ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ enabled: await pin2fa.hasPin(req.webUser.id), minLength: pin2fa.PIN_MIN, maxLength: pin2fa.PIN_MAX });
}));

/** Đặt/bật PIN: cần mật khẩu web hiện tại; lưu hash trong KV, không lưu PIN thô. */
router.post('/api/2fa/pin', requireAuth, ah(async (req, res) => {
    if (!rateLimit(`2fa-pin:${req.webUser.id}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Thao tác PIN quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    if (!verifyPassword(String(req.body.password || ''), req.webUser.password_hash)) {
        return res.status(400).json({ error: 'Mật khẩu không đúng.' });
    }
    let pin;
    try { pin = pin2fa.validatePin(req.body.pin); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    await pin2fa.setPin(req.webUser.id, pin);
    hook('web:2fa:pin-enabled', { id: req.webUser.id });
    res.json({ ok: true, enabled: true });
}));

/** Tắt PIN: cần mật khẩu web (và mã TOTP nếu TOTP đang bật). */
router.delete('/api/2fa/pin', requireAuth, ah(async (req, res) => {
    if (!rateLimit(`2fa-pin:${req.webUser.id}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Thao tác PIN quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    if (!verifyPassword(String(req.body.password || ''), req.webUser.password_hash)) {
        return res.status(400).json({ error: 'Mật khẩu không đúng.' });
    }
    if (!(await enforceTotp(res, req.webUser, req.body.code))) return;
    await pin2fa.disablePin(req.webUser.id);
    hook('web:2fa:pin-disabled', { id: req.webUser.id });
    res.json({ ok: true, enabled: false });
}));

router.post('/api/profile/username', requireAuth, ah(async (req, res) => {
    const newUsername = String(req.body.username || '').trim();
    // Bot gọi nội bộ qua invokeApi (đã xác thực Discord); HTTP thật vẫn cần mật khẩu.
    if (req.internal !== true) {
        const password = String(req.body.password || '');
        if (!verifyPassword(password, req.webUser.password_hash)) return res.status(400).json({ error: 'Mật khẩu không đúng.' });
    }
    // Validate y như đăng ký.
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(newUsername)) {
        return res.status(400).json({ error: 'Tên đăng nhập 3-24 ký tự, chỉ gồm chữ, số và dấu gạch dưới.' });
    }
    if (!usernameHasLetter(newUsername)) return res.status(400).json({ error: 'Tên đăng nhập phải có ít nhất 1 chữ cái.' });
    if (newUsername.toLowerCase() === String(req.webUser.username || '').toLowerCase()) {
        return res.status(400).json({ error: 'Tên mới trùng tên đăng nhập hiện tại.' });
    }
    const exists = await db.getWebUserByUsername(newUsername);
    if (exists && exists.id !== req.webUser.id) return res.status(409).json({ error: 'Tên này đã được dùng.' });

    // Đổi tên đăng nhập tốn 10.000 coin: trừ có điều kiện trước, hoàn nếu update lỗi.
    const key = balanceKey(req.webUser);
    const cost = profileLimits.USERNAME_CHANGE_COST;
    const debit = await db.tryDebitSpendable(key, cost);
    if (!debit.ok) {
        return res.status(400).json({ error: `Không đủ coin để đổi tên đăng nhập (cần ${cost}). Số dư: ${debit.spendable}.` });
    }
    try {
        await db.updateWebUser(req.webUser.id, { username: newUsername, username_lower: newUsername.toLowerCase() });
    } catch (e) {
        await db.creditSpent(key, debit).catch(() => {});
        throw e;
    }
    req.webUser.username = newUsername;
    req.webUser.username_lower = newUsername.toLowerCase();
    await refreshSessionUser(req);
    hook('web:profile:username', { id: req.webUser.id, username: newUsername, cost, newBalance: debit.balance });
    res.json({ ok: true, username: newUsername, cost, newBalance: debit.balance });
}));

// Đổi tên hiển thị: miễn phí nhưng tối đa 2 lần/tuần (đếm theo tuần VN trong KV).
router.post('/api/profile/display-name', requireAuth, ah(async (req, res) => {
    const userId = req.webUser.id;
    let displayName;
    try { displayName = profileLimits.validateDisplayName(req.body.displayName); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }

    // Khoá theo user để read-check-write không chen nhau trong cùng process.
    return db._withBalanceLock(`display-name:${userId}`, async () => {
        const current = (await db.getKv(`display_name:${userId}`)) || req.webUser.username;
        if (displayName === current) return res.status(400).json({ error: 'Tên hiển thị mới trùng tên hiện tại.' });

        const counterKey = `display_name_changes:${getWeekString()}:${userId}`;
        const used = Number(await db.getKv(counterKey)) || 0;
        const limit = profileLimits.displayNameChangeState(used);
        if (!limit.allowed) {
            return res.status(429).json({
                error: `Bạn đã đổi tên hiển thị ${limit.limit} lần tuần này, hãy quay lại vào tuần sau.`,
                ...limit,
            });
        }
        // Giữ quota TRƯỚC khi ghi tên; ghi tên lỗi thì trả quota lại.
        await db.setKv(counterKey, String(limit.used + 1));
        try {
            await db.setKv(`display_name:${userId}`, displayName);
        } catch (e) {
            await db.setKv(counterKey, String(limit.used)).catch(() => {});
            throw e;
        }
        const next = profileLimits.displayNameChangeState(limit.used + 1);
        hook('web:profile:display-name', { id: userId, displayName, used: next.used });
        return res.json({ ok: true, displayName, ...next });
    });
}));

router.post('/api/profile/theme', requireAuth, ah(async (req, res) => {
    const theme = String(req.body.theme || '').toLowerCase();
    if (!['bubble', 'classic'].includes(theme)) return res.status(400).json({ error: 'Theme không hợp lệ.' });
    await db.setKv(`theme:${req.webUser.id}`, theme);
    hook('web:profile:theme', { id: req.webUser.id, theme });
    res.json({ ok: true, theme });
}));

// ==================== AVATAR TỰ CHỌN ====================
const avatarLocks = new Set();

router.get('/api/profile/avatar', requireAuth, ah(async (req, res) => {
    const custom = String((await db.getKv(`${AVATAR_KV_PREFIX}${req.webUser.id}`)) || '').trim();
    res.json({ avatar: await effectiveAvatar(req.webUser), custom: custom || null });
}));

router.post('/api/profile/avatar', requireAuth, ah(async (req, res) => {
    const userId = req.webUser.id;
    if (!rateLimit(`avatar:${userId}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Đổi avatar quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    if (avatarLocks.has(userId)) return res.status(409).json({ error: 'Đang xử lý, thử lại sau.' });
    avatarLocks.add(userId);
    try {
        let url;
        try { url = profileLimits.validateAvatarUrl(req.body.url); }
        catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
        await db.setKv(`${AVATAR_KV_PREFIX}${userId}`, url);
        hook('web:profile:avatar', { id: userId, action: 'set' });
        return res.json({ ok: true, avatar: url });
    } finally {
        avatarLocks.delete(userId);
    }
}));

router.delete('/api/profile/avatar', requireAuth, ah(async (req, res) => {
    const userId = req.webUser.id;
    if (!rateLimit(`avatar:${userId}`, 10, 15 * 60 * 1000)) {
        return res.status(429).json({ error: 'Đổi avatar quá nhiều lần, vui lòng đợi 15 phút.' });
    }
    await db.deleteKv(`${AVATAR_KV_PREFIX}${userId}`);
    hook('web:profile:avatar', { id: userId, action: 'clear' });
    res.json({ ok: true, avatar: await discordAvatar(req.webUser.discord_id) });
}));

// ==================== CHUYỂN COIN ====================
async function resolveTarget(to, selfUser) {
    let raw = String(to || '').trim().replace(/^@/, '').trim();
    if (!raw) throw new Error('Nhập người nhận.');

    // 1) ID Discord (có thể là key số dư trực tiếp)
    if (/^\d{15,25}$/.test(raw)) {
        if (selfUser.discord_id && selfUser.discord_id === raw) throw new Error('Không thể tự chuyển cho chính mình.');
        return { key: raw, label: `Discord ${raw}` };
    }

    // 2) Username web
    const target = await db.getWebUserByUsername(raw);
    if (target) {
        if (target.id === selfUser.id) throw new Error('Không thể tự chuyển cho chính mình.');
        return { key: balanceKey(target), label: target.username };
    }

    // 3) Tên Discord đã lưu từ bot (global name / username). Không lọc ký tự đặc biệt:
    //    tên toàn ký tự lạ vẫn phải nhận diện được, so sánh không phân biệt hoa thường.
    const candidates = [...new Set([raw, raw.split('#')[0]].filter(Boolean))]
        .map(s => s.toLowerCase());
    const matches = new Map(); // discordId -> tên hiển thị
    try {
        const kvs = (await db.listKv('discord_name:')).concat(await db.listKv('discord_username:'));
        for (const kv of kvs) {
            const id = String(kv.key || '').split(':').pop();
            if (!/^\d{15,25}$/.test(id)) continue;
            if (selfUser.discord_id && id === String(selfUser.discord_id)) continue;
            const value = String(kv.value || '').trim();
            if (!value) continue;
            const valueLower = value.toLowerCase();
            if (candidates.includes(valueLower) || candidates.includes(valueLower.split('#')[0])) {
                if (!matches.has(id)) matches.set(id, value);
            }
        }
    } catch (e) { /* KV chưa sẵn sàng thì báo không tìm thấy ở dưới */ }

    if (matches.size === 1) {
        const [id, label] = [...matches.entries()][0];
        return { key: id, label };
    }
    if (matches.size > 1) {
        throw new Error('Có nhiều người Discord trùng tên. Hãy nhập ID Discord (15-25 chữ số) để chuyển chính xác.');
    }
    throw new Error('Không tìm thấy người nhận. Nhập username web, tên Discord đã dùng bot, hoặc ID Discord.');
}

router.post('/api/transfers', requireAuth, ah(async (req, res) => {
    const amount = toInt(req.body.amount, 0);
    if (amount < PAY_MIN) return res.status(400).json({ error: `Số coin tối thiểu mỗi lần chuyển là ${PAY_MIN}.` });

    let target;
    try { target = await resolveTarget(req.body.to, req.webUser); }
    catch (e) { return res.status(400).json({ error: e.message }); }

    const fromKey = balanceKey(req.webUser);
    const fee = Math.ceil(amount * PAY_FEE_RATE);
    const received = amount - fee;

    // Trừ có điều kiện: 2 lần chuyển đồng thời không cùng qua bước kiểm tra số dư.
    const debit = await db.tryDebitCoins(fromKey, amount);
    if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ coin (cần ${amount}). Số dư: ${debit.balance}.` });
    const newBalance = debit.balance;
    try {
        await db.updateCoins(target.key, received);
    } catch (e) {
        await db.updateCoins(fromKey, amount).catch(() => {});
        throw e;
    }
    const transfer = await db.createTransfer({
        id: randomId(),
        from_user_id: req.webUser.id,
        from_label: req.webUser.username,
        to_label: target.label,
        to_balance_key: target.key,
        amount,
        fee,
    });
    hook('web:transfer', { id: transfer.id, from: req.webUser.id, to: target.key, amount, fee });
    res.json({ ok: true, newBalance, fee, received, to: target.label });
}));

router.get('/api/transfers', requireAuth, ah(async (req, res) => {
    const list = await db.getTransfersByUser(req.webUser.id, 50);
    // Gắn huy hiệu người nhận cho CẢ web_<id> lẫn Discord ID: gom key rồi tra
    // 1 lần mỗi loại (không N+1); badge có cache 60s theo danh tính.
    const recipients = await webUsersForBalanceKeys(list.map(t => t.to_balance_key));
    const badgeByKey = new Map();
    await Promise.all([...recipients].map(async ([key, user]) => {
        badgeByKey.set(key, await badges.badgeFor(user).catch(() => null));
    }));
    const transfers = list.map(t => ({
        ...t,
        to_badge: badgeByKey.get(String(t.to_balance_key || '')) || null,
    }));
    res.json({ transfers });
}));

// ==================== TÌM USER CHO PICKER (USER THƯỜNG) ====================
/**
 * Gợi ý người nhận cho mục Chuyển coin. Khác /api/admin/user-search:
 *  - chỉ requireAuth (user thường dùng được), không lộ dữ liệu admin,
 *  - chỉ trả { id, username, label } với id = username (đúng giá trị
 *    POST /api/transfers nhận), KHÔNG trả Discord ID / email / số dư.
 */
const USER_SEARCH_MIN_CHARS = 2;
const USER_SEARCH_LIMIT = 10;
router.get('/api/users/search', requireAuth, ah(async (req, res) => {
    const raw = String(req.query.q || '').slice(0, 60).trim().replace(/^@+/, '');
    // Chống enumerate: mỗi user 30 truy vấn/phút là đủ cho picker.
    if (!rateLimit(`user-search:${req.webUser.id}`, 30, 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần tìm user, vui lòng đợi.' });
    }
    if (raw.length < USER_SEARCH_MIN_CHARS) return res.json({ results: [], q: raw });

    const needle = userSearch.normalizeText(raw);
    if (!needle) return res.json({ results: [], q: raw });

    let rows = [];
    try {
        rows = await db.searchWebUsers(raw, 30);
    } catch (e) {
        console.error('[users-search] DB lỗi:', e.message);
        return res.json({ results: [], q: raw });
    }

    const results = [];
    const seen = new Set();
    for (const user of rows || []) {
        const username = String(user.username || '').trim();
        if (!username) continue;
        // Khớp mờ trên username (bỏ dấu, lowercase); query chỉ trúng id/Discord ID
        // thì không gợi ý để tránh dò danh tính.
        if (!userSearch.normalizeText(username).includes(needle)) continue;
        // Không gợi ý chính mình (transfer sẽ từ chối).
        if (String(user.id) === String(req.webUser.id)) continue;
        const dedupe = username.toLowerCase();
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        results.push({ id: username, username, label: `@${username}` });
        if (results.length >= USER_SEARCH_LIMIT) break;
    }
    res.json({ results, q: raw });
}));

// ==================== TEMPMAIL ====================
const TEMPMAIL_KV_PREFIX = 'tempmail:';

/** Giá 1 lần tạo địa chỉ: Cloudflare theo deviceCosts.TEMPMAIL_CF (mặc định 10), inboxkitten free. */
function tempmailCost(provider) {
    const entry = tempmail.PROVIDERS[provider];
    if (!entry || entry.free) return 0;
    return Number(economy.snapshot().deviceCosts[entry.costKey]) || 10;
}

async function readTempmail(userId) {
    try {
        const raw = await db.getKv(TEMPMAIL_KV_PREFIX + String(userId));
        return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
}

router.get('/api/tempmail/providers', requireAuth, ah(async (req, res) => {
    res.json({
        providers: tempmail.PROVIDER_IDS.map(id => ({
            id, label: tempmail.PROVIDERS[id].label, domain: tempmail.PROVIDERS[id].domain, cost: tempmailCost(id),
        })),
    });
}));

/** Tạo địa chỉ mới; Cloudflare trừ xu (hoàn nếu lưu lỗi). */
router.post('/api/tempmail/create', requireAuth, ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    if (!rateLimit(`tempmail:ip:${ip}`, 20, 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần tạo tempmail, vui lòng đợi.' });
    }
    const provider = tempmail.parseProvider(req.body.provider) || 'inboxkitten';
    const address = tempmail.randomAddress(tempmail.PROVIDERS[provider].domain);
    const cost = tempmailCost(provider);
    const key = balanceKey(req.webUser);
    let newBalance = await db.getCoins(key);
    let debit = null;
    if (cost > 0) {
        debit = await db.tryDebitSpendable(key, cost);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ xu (cần ${cost}). Số dư: ${debit.spendable}.` });
        newBalance = debit.spendable;
    }
    try {
        await db.setKv(TEMPMAIL_KV_PREFIX + req.webUser.id, JSON.stringify({ provider, address, createdAt: new Date().toISOString() }));
    } catch (e) {
        // Tạo thất bại: hoàn đúng ví đã trừ.
        if (cost > 0) await db.creditSpent(key, debit).catch(() => {});
        throw e;
    }
    hook('web:tempmail:create', { userId: req.webUser.id, provider, cost });
    res.json({ ok: true, provider, address, cost, newBalance });
}));

router.get('/api/tempmail/messages', requireAuth, ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    if (!rateLimit(`tempmail:read:${ip}`, 120, 60 * 1000)) return res.status(429).json({ error: 'Quá nhiều lần đọc tempmail.' });
    const saved = await readTempmail(req.webUser.id);
    if (!saved) return res.status(400).json({ error: 'Chưa tạo địa chỉ tempmail.' });
    try {
        const mails = saved.provider === 'cloudflare'
            ? tempmail.listCloudflare(saved.address)
            : await tempmail.listInboxKitten(saved.address);
        res.json({
            provider: saved.provider,
            address: saved.address,
            mails: mails.map(m => ({ id: m.id, subject: m.subject, from: m.from, receivedAt: m.receivedAt })),
        });
    } catch (e) {
        // Dịch vụ ngoài lỗi: báo rõ, không vỡ app.
        res.status(502).json({ error: `Không đọc được tempmail: ${e.message}` });
    }
}));

router.get('/api/tempmail/message/:id', requireAuth, ah(async (req, res) => {
    const saved = await readTempmail(req.webUser.id);
    if (!saved) return res.status(400).json({ error: 'Chưa tạo địa chỉ tempmail.' });
    try {
        const id = String(req.params.id || '');
        // Chỉ đọc mail thuộc đúng địa chỉ đã lưu của user (không đọc hộ mail người khác).
        const inbox = saved.provider === 'cloudflare'
            ? tempmail.listCloudflare(saved.address)
            : await tempmail.listInboxKitten(saved.address);
        if (!inbox.some(m => String(m.id) === id)) {
            return res.status(404).json({ error: 'Mail không thuộc địa chỉ của bạn.' });
        }
        const mail = saved.provider === 'cloudflare'
            ? tempmail.readCloudflare(id)
            : await tempmail.readInboxKitten(id);
        // Chỉ trả text đã bỏ HTML - client tự escape.
        res.json({ ok: true, ...mail });
    } catch (e) {
        res.status(502).json({ error: `Không đọc được mail: ${e.message}` });
    }
}));

// ==================== BYPASS LINK ====================
router.get('/api/bypass/config', requireAuth, ah(async (req, res) => {
    res.json({
        providers: bypass.PROVIDERS.map(p => ({ id: p.id, label: p.label, needsUrl: p.needsUrl })),
        cost: economy.snapshot().deviceCosts.BYPASS || 10,
        balance: await db.getCoins(balanceKey(req.webUser)),
    });
}));

/** Liệt kê provider cho Developer API (token cũng gọi được). */
router.get('/api/bypass/providers', requireAuth, ah(async (req, res) => {
    res.json({
        providers: bypass.PROVIDERS.map(p => ({ id: p.id, label: p.label, needsUrl: p.needsUrl })),
        cost: economy.snapshot().deviceCosts.BYPASS || 10,
    });
}));

router.post('/api/bypass', requireAuth, ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    // Rate limit nhẹ theo IP + user.
    if (!rateLimit(`bypass:ip:${ip}`, 20, 60 * 1000) || !rateLimit(`bypass:user:${req.webUser.id}`, 10, 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần bypass, vui lòng đợi.' });
    }
    const provider = String(req.body.provider || '').trim().toLowerCase();
    const targetUrl = String(req.body.url || '').trim();
    const entry = bypass.findProvider(provider);
    if (!entry) return res.status(400).json({ error: 'Provider bypass không hợp lệ.' });

    const cost = economy.snapshot().deviceCosts.BYPASS || 10;
    // Busy lock per user: 2 request đồng thời không cùng tiêu 1 lượt bypass.
    const busyKey = `bypass:${req.webUser.id}`;
    if (busyUsers.has(busyKey)) return res.status(429).json({ error: 'Bạn đang có thao tác bypass khác, thử lại sau.' });
    busyUsers.add(busyKey);
    let result;
    try {
        result = await bypass.bypassAndCharge({
            provider, url: targetUrl, userKey: balanceKey(req.webUser), cost,
        });
    } finally {
        busyUsers.delete(busyKey);
    }
    if (!result.ok) return res.status(400).json({ error: result.error || 'Bypass thất bại.', balance: result.balance });

    // Lưu lịch sử mua (lỗi lịch sử không làm hỏng kết quả đã trả).
    try {
        await recordDevicePurchase(req.webUser, {
            itemId: `bypass-${entry.id}`,
            itemName: `Bypass ${entry.label}`,
            price: result.cost,
            accounts: result.text || result.url || '',
        });
    } catch (e) { console.error('[bypass] không ghi được lịch sử:', e.message); }
    hook('web:bypass', { userId: req.webUser.id, provider: entry.id, cost: result.cost });
    // Chỉ trả text/link an toàn, không trả raw (có thể chứa HTML).
    res.json({
        ok: true, provider: entry.id, text: result.text,
        url: result.url || null, cost: result.cost, newBalance: result.newBalance,
    });
}));

// ==================== DONATE (trong mục Chuyển tiền) ====================
router.get('/api/donate', requireAuth, ah(async (req, res) => {
    const list = await donate.listRequests();
    // Gắn huy hiệu chủ yêu cầu: gom id tra 1 lần (không N+1), badge cache 60s.
    const ids = [...new Set(list.map(row => String(row.userId || '')).filter(Boolean))];
    const users = ids.length ? await db.getWebUsersByIds(ids).catch(() => []) : [];
    const badgeMap = new Map();
    await Promise.all(users.map(async user => {
        badgeMap.set(String(user.id), await badges.badgeFor(user).catch(() => null));
    }));
    const withBadge = (row) => ({ ...donate.publicRequest(row), badge: badgeMap.get(String(row.userId)) || null });
    res.json({
        requests: list.filter(row => row.status === 'open').map(withBadge),
        mine: list.filter(row => String(row.userId) === String(req.webUser.id)).map(withBadge),
        maxOpen: donate.MAX_OPEN,
        feePercent: Math.round(donate.FEE_RATE * 100),
        balance: await db.getCoins(balanceKey(req.webUser)),
    });
}));

router.post('/api/donate', requireAuth, ah(async (req, res) => {
    try {
        const row = await donate.createRequest({
            webUser: req.webUser,
            userKey: balanceKey(req.webUser),
            amount: req.body.amount,
            message: req.body.message,
        });
        hook('web:donate:create', { id: row.id, userId: req.webUser.id, amount: row.amount });
        res.json({ ok: true, request: row });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

router.post('/api/donate/:id/cancel', requireAuth, ah(async (req, res) => {
    try {
        const row = await donate.cancelRequest(req.params.id, req.webUser.id);
        hook('web:donate:cancel', { id: row.id, userId: req.webUser.id });
        res.json({ ok: true, request: row });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

router.post('/api/donate/:id/pay', requireAuth, ah(async (req, res) => {
    try {
        const result = await donate.donate(req.params.id, {
            donorUser: req.webUser,
            donorKey: balanceKey(req.webUser),
            amount: req.body.amount,
        });
        hook('web:donate:pay', {
            id: result.request.id, donorId: req.webUser.id, amount: result.total - result.fee, fee: result.fee,
        });
        res.json({ ok: true, ...result });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

// ==================== RÚT TIỀN ====================
// Coin bị giữ ngay khi tạo yêu cầu; admin từ chối thì hoàn, xác nhận đã trả thì chốt paid.
router.get('/api/withdraw/config', requireAuth, ah(async (req, res) => {
    const config = economy.snapshot();
    const pending = withdraw.pendingUsers(await withdraw.listRequests());
    res.json({
        minVnd: withdraw.MIN_VND,
        denominations: await withdraw.getDenominations(),
        maxSlots: await withdraw.getMaxSlots(),
        pendingSlots: pending.size,
        rate: config.withdrawRate,
        feePercent: config.withdrawFee,
        isManager: await hasAnyAdminRole(req.webUser),
        managerFeeMin: 20,
        managerFeeMax: 30,
        balance: await db.getCoins(balanceKey(req.webUser)),
    });
}));

router.post('/api/withdraw/request', requireAuth, ah(async (req, res) => {
    try {
        const result = await withdraw.createRequest({
            webUser: req.webUser,
            userKey: balanceKey(req.webUser),
            amountVnd: req.body.amountVnd,
            email: req.body.email,
            // Chặn cả admin env lẫn admin cấp qua /op.
            isAdmin: await isDiscordAdmin(req.webUser.discord_id),
            // Quản lý chưa vượt link tuần này bị phí rút 20-30%.
            isManager: await hasAnyAdminRole(req.webUser),
        });
        hook('web:withdraw:request', {
            id: result.request.id, userId: req.webUser.id,
            coins: result.request.coins, amountVnd: result.request.amountVnd,
        });
        res.json({ ok: true, ...result });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

router.get('/api/withdraw/history', requireAuth, ah(async (req, res) => {
    const requests = (await withdraw.listRequests())
        .filter(row => String(row.userId) === String(req.webUser.id));
    res.json({ requests });
}));

// ==================== LƯƠNG QUẢN LÝ ====================
/** Trạng thái điểm danh hôm nay (chỉ người có role quản lý). */
router.get('/api/manager/checkin', requireAuth, ah(async (req, res) => {
    if (!(await hasAnyAdminRole(req.webUser))) return res.status(403).json({ error: 'Chỉ quản lý mới được điểm danh.' });
    const today = getTodayString();
    const lastDate = await manager.getCheckin(req.webUser.id);
    res.json({
        amount: await manager.getSalary(),
        today,
        lastDate,
        checkedInToday: lastDate === today,
        balance: await db.getCoins(balanceKey(req.webUser)),
    });
}));

router.post('/api/manager/checkin', requireAuth, ah(async (req, res) => {
    if (!(await hasAnyAdminRole(req.webUser))) return res.status(403).json({ error: 'Chỉ quản lý mới được điểm danh.' });
    try {
        const result = await manager.checkin(req.webUser.id, balanceKey(req.webUser), getTodayString());
        if (!result.ok) return res.status(400).json({ error: 'Hôm nay bạn đã điểm danh rồi.', ...result });
        hook('web:manager:checkin', { userId: req.webUser.id, amount: result.amount });
        res.json({ ok: true, ...result });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

router.get('/api/admin/manager-salary', requireAdmin, ah(async (req, res) => {
    res.json({ amount: await manager.getSalary(), defaultAmount: manager.DEFAULT_SALARY });
}));

router.post('/api/admin/manager-salary', requireAdmin, ah(async (req, res) => {
    const amount = await manager.setSalary(req.body.amount);
    hook('web:admin:manager-salary', { by: req.webUser.id, amount });
    res.json({ ok: true, amount });
}));

// ==================== ADMIN: RÚT TIỀN ====================
router.get('/api/admin/withdraw', requireAdmin, ah(async (req, res) => {
    const config = economy.snapshot();
    const requests = await withdraw.listRequests();
    // Huy hiệu chủ yêu cầu: gom id tra 1 lần (không N+1), badge cache 60s.
    const ids = [...new Set(requests.map(r => String(r.userId || '')).filter(Boolean))];
    const users = ids.length ? await db.getWebUsersByIds(ids).catch(() => []) : [];
    const badgeMap = new Map();
    await Promise.all(users.map(async user => {
        badgeMap.set(String(user.id), await badges.badgeFor(user).catch(() => null));
    }));
    res.json({
        requests: requests.map(r => ({ ...r, badge: badgeMap.get(String(r.userId)) || null })),
        maxSlots: await withdraw.getMaxSlots(),
        denominations: await withdraw.getDenominations(),
        minVnd: withdraw.MIN_VND,
        rate: config.withdrawRate,
        feePercent: config.withdrawFee,
    });
}));

router.post('/api/admin/withdraw/settings', requireAdmin, ah(async (req, res) => {
    let maxSlots = await withdraw.getMaxSlots();
    let denominations = await withdraw.getDenominations();
    if (req.body.maxSlots !== undefined) maxSlots = await withdraw.setMaxSlots(req.body.maxSlots);
    if (req.body.denominations !== undefined) {
        try { denominations = await withdraw.setDenominations(req.body.denominations); }
        catch (e) { return res.status(400).json({ error: e.message }); }
    }
    hook('web:admin:withdraw:settings', { by: req.webUser.id, maxSlots, denominations });
    res.json({ ok: true, maxSlots, denominations });
}));

router.post('/api/admin/withdraw/:id/paid', requireAdmin, ah(async (req, res) => {
    try {
        const row = await withdraw.markPaid(req.params.id, req.webUser.id);
        hook('web:admin:withdraw:paid', { id: row.id, userId: row.userId, coins: row.coins, by: req.webUser.id });
        res.json({ ok: true, request: row });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

router.post('/api/admin/withdraw/:id/reject', requireAdmin, ah(async (req, res) => {
    try {
        const result = await withdraw.rejectRequest(req.params.id, req.webUser.id, req.body.note);
        hook('web:admin:withdraw:rejected', { id: result.request.id, userId: result.request.userId, coins: result.request.coins, by: req.webUser.id });
        res.json({ ok: true, ...result });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

// ==================== GIFT CODE ====================
// User tự tạo giftcode trích từ ví mình: mã USER-XXXXX, phí 3%, người nhận dùng 1 lần.
router.post('/api/giftcode/create', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const amount = Math.floor(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount < 10) return res.status(400).json({ error: 'Số xu tối thiểu 10.' });
    if (amount > 1000000) return res.status(400).json({ error: 'Tối đa 1.000.000 xu mỗi mã.' });

    const fee = Math.ceil(amount * 0.03);
    const total = amount + fee;
    // Trừ có điều kiện trước khi tạo mã (tránh check-then-act).
    const debit = await db.tryDebitCoins(key, total);
    if (!debit.ok) return res.status(400).json({ error: `Không đủ xu (cần ${total}: ${amount} + phí ${fee}). Số dư: ${debit.balance}.` });

    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const code = 'USER-' + Array.from(crypto.randomBytes(5), b => chars[b % chars.length]).join('');

    const newBalance = debit.balance;
    try {
        await db.createGiftCode(code, amount);
    } catch (e) {
        await db.updateCoins(key, total).catch(() => {});
        throw e;
    }
    hook('web:giftcode:create', { userKey: key, code, amount, fee });
    res.json({ ok: true, code, amount, fee, total, newBalance });
}));

router.post('/api/giftcode', requireAuth, ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    if (!rateLimit(`gift:${ip}`, 30, 15 * 60 * 1000)) return res.status(429).json({ error: 'Quá nhiều lần thử, vui lòng đợi.' });

    const code = String(req.body.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Nhập mã gift code.' });

    const key = balanceKey(req.webUser);
    let redeemed;
    try {
        redeemed = await giftcodes.redeem(key, code);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    if (!redeemed) return res.status(400).json({ error: 'Gift code không hợp lệ hoặc đã được dùng.' });

    const amount = redeemed.amount;
    let newBalance;
    try {
        newBalance = await db.updateCoins(key, amount);
    } catch (e) {
        // Cộng xu lỗi: trả code lại để user thử lại, không mất mã.
        await giftcodes.restore(redeemed).catch(() => {});
        throw e;
    }
    hook('web:giftcode', { code: redeemed.code, amount, userKey: key, kind: redeemed.kind });
    res.json({ ok: true, amount, newBalance, kind: redeemed.kind });
}));

// ==================== SHOP ====================
function publicItem(item) {
    return {
        id: item.id,
        name: item.name,
        description: item.description || '',
        price: Number(item.price) || 0,
        currency: item.currency === 'acoin' ? 'acoin' : 'coin',
        logoUrl: item.logo_url || '',
        category: item.category || 'shop',
        stock: Number(item.stock) || 0,
        active: item.active !== false,
        api: meowsShop.isApiItem(item),
        subTypes: Array.isArray(item.subTypes)
            ? item.subTypes.map(s => ({ serviceName: s.serviceName, price: s.price, stock: s.stock, note: s.note || '' }))
            : undefined,
        defaultSubType: item.defaultSubType || '',
    };
}

// ==================== TOKEN SHOP (VMOS / VSPhone / UGPhone) ====================
const TOKEN_LOGOS = {
    vm: 'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcSnEz_zC4ZHJBI8GYKBKoLB4OArt8V9lVet6fX5Ndv83w&s=10',
    vs: 'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcT_g3u538-aiEWP_68-48toiD36I5eBqhVWVI6V0U0uww&s=10',
    ug: 'https://img.utdstc.com/icon/48f/fcd/48ffcdcfb167f38e517727e184da795d34418c94094af934298aacc64fceddb6:600',
};

const TOKEN_SHOP_CATALOG = [
    {
        id: 'vmos_account', provider: 'vm', name: 'VMOS Account', price: 60,
        logo: TOKEN_LOGOS.vm,
        description: 'Tài khoản VMOS mua trong Shop. Khi thanh toán bạn nhận một token dùng 1 lần (vm-...), không hạn chế ngày; vào Mua thiết bị → Redeem token để nhận tài khoản.',
    },
    {
        id: 'vsphone_account', provider: 'vs', name: 'VSPhone Account', price: 100,
        logo: TOKEN_LOGOS.vs,
        description: 'Tài khoản VSPhone mua trong Shop. Khi thanh toán bạn nhận một token dùng 1 lần (vs-...), không hạn chế ngày; vào Mua thiết bị → Redeem token để nhận tài khoản.',
    },
    {
        id: 'ugphone_account', provider: 'ug', name: 'UGPhone Account', price: 490,
        logo: TOKEN_LOGOS.ug,
        description: 'Tài khoản UGPhone mua trong Shop. Khi thanh toán bạn nhận một token dùng 1 lần (ug-...), không hạn chế ngày; vào Mua thiết bị → Redeem token để nhận tài khoản.',
    },
];

let tokenShopEnsure = { at: 0, items: [] };

/** Provider từ tên sản phẩm; null nếu không phải hàng token (kể cả UGPhone 2 300xu đã bỏ). */
function tokenProviderForItem(item) {
    if (!item || item.shop_id || meowsShop.isApiItem(item)) return null;
    const name = String(item.name || '').toLowerCase();
    if (/ugphone\s*2/.test(name)) return null;
    if (/vmos/.test(name)) return 'vm';
    if (/vsphone/.test(name)) return 'vs';
    if (/ugphone/.test(name)) return 'ug';
    return null;
}

/** Tạo/bổ sung 3 sản phẩm token trong Shop với logo và giá cũ (60/100/490). */
async function ensureTokenShopItems(force = false) {
    const now = Date.now();
    if (!force && tokenShopEnsure.at && now - tokenShopEnsure.at < 60000) return tokenShopEnsure.items;
    try {
        const existing = await db.getShopItems(false);
        const matches = new Map();
        for (const item of existing) {
            if (item.shop_id || meowsShop.isApiItem(item)) continue;
            const provider = tokenProviderForItem(item);
            if (provider && !matches.has(provider)) matches.set(provider, item);
        }
        // Bỏ UGPhone 2 (300xu) khỏi Shop: không còn bán bằng luồng token.
        for (const item of existing) {
            if (item.shop_id || item.active === false) continue;
            if (/ugphone\s*2/i.test(String(item.name || ''))) {
                await db.updateShopItem(item.id, { active: false }).catch(() => {});
            }
        }
        const items = [];
        for (const cfg of TOKEN_SHOP_CATALOG) {
            let item = matches.get(cfg.provider);
            if (!item) {
                item = await db.createShopItem({
                    id: cfg.id,
                    name: cfg.name,
                    description: cfg.description,
                    price: cfg.price,
                    currency: 'coin',
                    price_value: cfg.price,
                    logo_url: cfg.logo,
                    category: 'device',
                    // Sản phẩm token không cần tồn kho acc sẵn khi mua: acc được gán vào
                    // token lúc redeem (check Cloud Status rồi mới giao tài khoản).
                    stock: 999999,
                    line_count: 999999,
                    active: true,
                    created_by: 'system',
                }).catch(() => null);
            } else {
                const patch = {};
                // Logo mới cho VMOS/VSPhone/UGPhone trong shop.
                if (item.logo_url !== cfg.logo) patch.logo_url = cfg.logo;
                if (Number(item.price) !== cfg.price) patch.price = cfg.price;
                if (item.category !== 'device') patch.category = 'device';
                // Token sản phẩm là không giới hạn kho (auto tạo khi mua): đảm bảo stock luôn lớn.
                if (Number(item.stock) < 1000) { patch.stock = 999999; patch.line_count = 999999; }
                if (Object.keys(patch).length) item = (await db.updateShopItem(item.id, patch).catch(() => null)) || item;
            }
            if (item) items.push(item);
        }
        tokenShopEnsure = { at: now, items };
        return items;
    } catch (e) {
        console.error('[shop] đảm nhận sản phẩm token thất bại:', e.message);
        tokenShopEnsure = { at: 0, items: [] };
        return [];
    }
}

router.get('/api/shop', requireAuth, ah(async (req, res) => {
    // Tab Shop chính (#shop-grid) là hàng hệ thống/admin.
    // Hàng seller có shop_id chỉ được phục vụ qua /api/user-shop/:id.
    await ensureTokenShopItems();
    let allItems = await db.getShopItems(true);
    if (!allItems.some(meowsShop.isApiItem)) {
        const created = await meowsShop.ensureItem().catch(() => null);
        if (created && created.active !== false) allItems = [created, ...allItems];
    }
    const systemItems = await shop.reconcileStocks(allItems.filter(i => !i.shop_id));
    const items = await Promise.all(systemItems.map(i => meowsShop.withLiveStock(i)));
    res.json({ items: items.map(publicItem), gistEnabled: shop.useGist() });
}));

router.post('/api/shop/buy', requireAuth, ah(async (req, res) => {
    const itemId = String(req.body.itemId || '');
    const quantity = toInt(req.body.quantity, 1);
    // Không giới hạn số lượng mua; tồn kho là giới hạn thực tế.
    if (!Number.isSafeInteger(quantity) || quantity < 1) return res.status(400).json({ error: 'Số lượng phải từ 1 trở lên.' });

    let item = await db.getShopItem(itemId);
    if (!item || item.active === false) return res.status(404).json({ error: 'Sản phẩm không tồn tại.' });
    // Không cho mua hàng user-shop qua luồng Shop hệ thống.
    if (item.shop_id) return res.status(400).json({ error: 'Sản phẩm/user-shop chỉ mua tại User Shop.' });
    item = await shop.reconcileStock(item);

    // ===== Hàng API Meows: tồn kho đọc trực tiếp, mua xong chờ history trả tài khoản =====
    if (meowsShop.isApiItem(item)) {
        let info;
        try {
            info = await meowsShop.getProductInfo(true);
        } catch (e) {
            return res.status(503).json({ error: `Không đọc được tồn kho sản phẩm: ${e.message}` });
        }
        // Chọn subType trước khi trừ coin: lỗi cấu hình/loại hết hàng không cần hoàn coin.
        let choice;
        try {
            choice = meowsShop.resolveSubType(info, req.body.subType, { itemName: item.name });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
        if (choice.stock < quantity) {
            return res.status(400).json({ error: `Loại "${choice.serviceName}" chỉ còn ${choice.stock} sản phẩm.` });
        }

        const total = Number(item.price) * quantity;
        const key = balanceKey(req.webUser);
        const useAcoin = item.currency === 'acoin';
        const refund = useAcoin ? (() => db.updateAcoin(key, total)) : (() => db.creditSpent(key, debit));
        const unit = useAcoin ? 'ACOIN' : 'coin';
        // Trừ có điều kiện thay cho check-then-act.
        const debit = useAcoin ? await db.tryDebitAcoin(key, total) : await db.tryDebitSpendable(key, total);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ ${unit} (cần ${total}). Số dư: ${useAcoin ? debit.balance : debit.spendable}.` });

        const newBalance = useAcoin ? debit.balance : debit.spendable;
        try {
            // Chỉ chờ ngắn; nếu API chưa trả thì client poll /api/shop/order/:orderId.
            const result = await meowsShop.startPurchase({
                item, quantity, user: req.webUser, total,
                unitPrice: Number(item.price), serviceName: choice.serviceName,
                subTypes: info.subTypes, itemName: item.name,
                timeoutMs: 4000, intervalMs: 1200,
            });
            hook('web:shop:purchase', {
                purchaseId: result.record && result.record.purchaseId,
                userId: req.webUser.id, itemId: item.id,
                itemName: item.name, quantity, total, pending: !!result.pending,
            });
            // Tồn kho giảm ngay trên API, đồng bộ nền để lần load sau hiển thị đúng.
            meowsShop.getStock(true).catch(() => null);
            return res.json({
                ok: true,
                pending: !!result.pending,
                orderId: result.orderId,
                purchaseId: result.record && result.record.purchaseId,
                accounts: result.accounts || [],
                remaining: Math.max(0, info.stock - quantity),
                total,
                newBalance,
                quantity,
                itemName: item.name,
                subType: choice.serviceName,
            });
        } catch (e) {
            // Chưa đặt được đơn (không có orderId) mới hoàn coin.
            await refund().catch(() => {});
            return res.status(502).json({ error: `Mua hàng thất bại: ${e.message}` });
        }
    }

    const tokenProvider = tokenProviderForItem(item);
    const total = Number(item.price) * quantity;
    const key = balanceKey(req.webUser);
    const useAcoin = item.currency === 'acoin';
    const refund = useAcoin ? (() => db.updateAcoin(key, total)) : (() => db.creditSpent(key, debit));
    const unit = useAcoin ? 'ACOIN' : 'coin';
    // Trừ có điều kiện thay cho check-then-act.
    const debit = useAcoin ? await db.tryDebitAcoin(key, total) : await db.tryDebitSpendable(key, total);
    if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ ${unit} (cần ${total}). Số dư: ${useAcoin ? debit.balance : debit.spendable}.` });

    const newBalance = useAcoin ? debit.balance : debit.spendable;
    let taken;
    let tokenRecords = [];
    let purchase;
    const tokenPurchaseId = tokenProvider ? randomId() : null;

    if (tokenProvider) {
        // Sản phẩm token: không lấy acc từ kho lúc mua (không cần tồn kho sẵn).
        // Token được tạo ngay, gán với purchase; acc được gán vào token lúc redeem.
        try {
            purchase = await db.createPurchase({
                id: tokenPurchaseId,
                web_user_id: req.webUser.id,
                item_id: item.id,
                item_name: item.name,
                quantity,
                unit_price: Number(item.price),
                total_price: total,
                accounts: '', // chưa có token; tạo token bên dưới rồi cập nhật lại đơn
            });
        } catch (e) {
            await refund().catch(() => {});
            return res.status(500).json({ error: `Mua hàng thất bại: ${e.message}` });
        }
        try {
            // Tạo số lượng token = quantity; mỗi token dùng 1 lần, không hạn ngày.
            tokenRecords = await Promise.all(Array.from({ length: quantity }).map(() =>
                tokenRedeem.createTokenRecord({
                    provider: tokenProvider, account: '', purchaseId: tokenPurchaseId, userId: req.webUser.id,
                })
            ));
            const accounts = tokenRecords.map(r => r.token).join('\n');
            await db.updatePurchase(tokenPurchaseId, { accounts });
        } catch (e) {
            if (tokenRecords.length) await tokenRedeem.deleteTokenRecords(tokenRecords.map(r => r.token)).catch(() => {});
            await refund().catch(() => {});
            return res.status(500).json({ error: `Mua hàng thất bại: ${e.message}` });
        }
        hook('web:shop:purchase', {
            purchaseId: purchase.id, userId: req.webUser.id, itemId: item.id,
            itemName: item.name, quantity, total, remaining: 999999, tokenProvider: true,
        });
        const delivered = tokenRecords.map(r => r.token);
        res.json({
            ok: true,
            purchaseId: purchase.id,
            accounts: delivered,
            tokens: delivered,
            token: delivered[0] || null,
            tokenProvider,
            remaining: 999999,
            total,
            newBalance,
        });
        return;
    }

    // Sản phẩm thường (không phải token): lấy acc từ kho như cũ.
    if (Number(item.stock) < quantity) {
        await refund().catch(() => {});
        return res.status(400).json({ error: `Kho chỉ còn ${item.stock} sản phẩm.` });
    }
    try {
        taken = await shop.takeStock(item, quantity);
    } catch (e) {
        await refund().catch(() => {});
        return res.status(400).json({ error: e.message });
    }
    try {
        await shop.persistStock(item, taken.stockFields);
        purchase = await db.createPurchase({
            id: randomId(),
            web_user_id: req.webUser.id,
            item_id: item.id,
            item_name: item.name,
            quantity,
            unit_price: Number(item.price),
            total_price: total,
            accounts: taken.accounts.join('\n'),
        });
    } catch (e) {
        // Hoàn xu + kho nếu lưu đơn thất bại (giống luồng mua bằng Discord).
        await refund().catch(() => {});
        const restored = await shop.restoreStock(item, taken.accounts);
        if (restored) await shop.persistStock(item, restored).catch(() => {});
        return res.status(500).json({ error: `Mua hàng thất bại: ${e.message}` });
    }
    hook('web:shop:purchase', {
        purchaseId: purchase.id, userId: req.webUser.id, itemId: item.id,
        itemName: item.name, quantity, total, remaining: taken.remaining,
    });
    res.json({
        ok: true,
        purchaseId: purchase.id,
        accounts: taken.accounts,
        remaining: taken.remaining,
        total,
        newBalance,
    });
}));

router.get('/api/purchases', requireAuth, ah(async (req, res) => {
    let purchases = await db.getPurchasesByUser(req.webUser.id, 100);
    // Đơn API còn treo: thử lấy history để cập nhật mail|pass, kể cả user đã đóng tab.
    const pendingApi = purchases
        .filter(p => meowsShop.isApiPurchase(p) && !String(p.accounts || '').trim())
        .slice(0, 3);
    if (pendingApi.length) {
        await Promise.all(pendingApi.map(p => meowsShop.refreshPurchase(p).catch(() => null)));
        purchases = await db.getPurchasesByUser(req.webUser.id, 100);
    }
    // Gộp đơn marketplace/seller shop (bảng orders) vào cùng lịch sử mua.
    const orderRows = await db.listOrders({ buyer_id: req.webUser.id }, 100).catch(() => []);
    const purchasesView = purchases.map(p => {
        const accounts = String(p.accounts || '').split('\n').filter(Boolean);
        return {
            id: p.id,
            itemName: p.item_name,
            quantity: Number(p.quantity) || 0,
            unitPrice: Number(p.unit_price) || 0,
            totalPrice: Number(p.total_price) || 0,
            accounts,
            pending: !accounts.length && !!String(p.api_order_id || '').trim(),
            apiOrderId: p.api_order_id ? String(p.api_order_id) : '',
            createdAt: p.created_at,
        };
    });
    const ordersView = (orderRows || []).map(o => ({
        id: o.id,
        itemName: o.item_name || 'Marketplace order',
        quantity: Number(o.quantity) || 1,
        unitPrice: Math.floor((Number(o.total) || 0) / (Number(o.quantity) || 1)),
        totalPrice: Number(o.total) || 0,
        accounts: String(o.accounts || '').split('\n').filter(Boolean),
        pending: String(o.status || '') === 'pending',
        apiOrderId: '',
        createdAt: o.created_at,
        marketplace: true,
        shopName: o.shop_name || '',
        currency: o.currency || 'coin',
        status: o.status || '',
    }));
    res.json({
        purchases: [...purchasesView, ...ordersView]
            .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)),
    });
}));

/** Client poll sau khi mua hàng API: chỉ trả đơn của chính user đang đăng nhập. */
router.get('/api/shop/order/:orderId', requireAuth, ah(async (req, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(orderId)) return res.status(400).json({ error: 'Mã đơn không hợp lệ.' });
    let record = await meowsShop.getOrder(orderId);
    if (!record) return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    if (String(record.userId) !== String(req.webUser.id)) return res.status(403).json({ error: 'Đây không phải đơn hàng của bạn.' });
    record = await meowsShop.refreshOrder(orderId);
    if (!record) return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    res.json({
        ok: true,
        status: record.status === 'done' ? 'done' : 'pending',
        orderId,
        purchaseId: record.purchaseId,
        itemName: record.itemName,
        quantity: record.quantity,
        unitPrice: record.unitPrice,
        total: record.totalPrice,
        accounts: record.status === 'done' ? (record.accounts || []) : [],
        message: record.lastError || '',
    });
}));

// Test POST qua chain hiện tại, KHÔNG gọi API mua máy (đích là /api/cloud-status).
router.get('/api/debug/meows-post', requireAdmin, ah(async (req, res) => {
    if (!rateLimit(`debug:${req.ip || 'unknown'}`, 10, 60 * 1000, isWhitelistedAdminIp(req))) {
        return res.status(429).json({ error: 'Quá nhiều lần gọi debug, thử lại sau.' });
    }
    try {
        res.json(await services.probeMeowsPost());
    } catch (e) {
        res.json({ error: e.message });
    }
}));

// ==================== CHẨN ĐOÁN PROXY (chỉ admin) ====================
/** Che cả user:pass lẫn host:port của proxy trước khi trả ra ngoài. */
function maskProxy(value) {
    const raw = String(value || '');
    if (!raw) return '';
    try {
        const u = new URL(raw.includes('://') ? raw : `http://${raw}`);
        return `${u.protocol}//***`;
    } catch (e) { return '***'; }
}

router.get('/api/debug/meows', requireAdmin, ah(async (req, res) => {
    if (!rateLimit(`debug:${req.ip || 'unknown'}`, 10, 60 * 1000, isWhitelistedAdminIp(req))) {
        return res.status(429).json({ error: 'Quá nhiều lần gọi debug, thử lại sau.' });
    }
    const proxyEnv = maskProxy(process.env.MEOWS_API_PROXY || process.env.MEOWS_STATUS_PROXY || '');
    const proxyDb = maskProxy((await db.getKv('meows_status_proxy')) || '');
    const proxy = services.normalizeStatusProxy(process.env.MEOWS_API_PROXY || process.env.MEOWS_STATUS_PROXY || (await db.getKv('meows_status_proxy')) || '');
    const url = 'https://meows.vn/api/cloud-status';
    const headers = { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' };

    async function probe(target, opts) {
        try {
            const r = await fetch(target, opts);
            return { status: r.status, body: (await r.text()).replace(/\s+/g, ' ').slice(0, 140) };
        } catch (e) {
            return { error: e.message };
        }
    }

    const direct = await probe(url, { headers, signal: AbortSignal.timeout(8000) });
    let viaProxy = null;
    if (proxy) {
        if (/^https?:\/\//i.test(proxy)) {
            const u = new URL(proxy);
            u.searchParams.set('url', url);
            const key = String(process.env.MEOWS_PROXY_KEY || '').trim();
            viaProxy = await probe(u.toString(), {
                headers: { ...headers, ...(key ? { 'x-proxy-key': key } : {}) },
                signal: AbortSignal.timeout(8000),
                redirect: 'manual',
            });
        } else {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            const nodeFetch = require('node-fetch');
            viaProxy = await probe(url, { agent: new SocksProxyAgent(proxy), timeout: 8000, headers });
        }
    }

    let statusSource = null;
    try { statusSource = (await services.getCloudStatus({ force: true })).source; } catch (e) { /* bỏ qua */ }

    // Gọi /echo của meows-api để thấy header mà render thực sự gửi tới proxy.
    let echo = null;
    if (proxy && /^https?:\/\//i.test(proxy)) {
        try {
            const u = new URL(proxy);
            u.pathname = '/echo';
            u.search = '';
            u.searchParams.set('url', 'probe');
            const key = String(process.env.MEOWS_PROXY_KEY || '').trim();
            const r = await fetch(u.toString(), {
                headers: key ? { 'x-proxy-key': key } : {},
                signal: AbortSignal.timeout(8000),
            });
            echo = { status: r.status, data: await r.json().catch(() => null) };
        } catch (e) { echo = { error: e.message }; }
    }

    res.json({
        renderWarp: process.env.RENDER_WARP || '0',
        proxyEnv,
        proxyDb,
        proxyActive: maskProxy(proxy),
        cookieSet: !!(await services.getMeowsCookie()),
        direct,
        viaProxy,
        statusSource,
        echo,
    });
}));

// ==================== CLOUDPHONE STATUS (public) ====================
/** Chỉ trả field công khai: không lộ nguồn/API, cấu hình hay chi tiết nội bộ. */
function publicCloudCount(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function publicCloudDevice(device) {
    if (!device) return device;
    return {
        status: device.status,
        hasMachine: !!device.hasMachine,
        retryable: !!device.retryable,
        unconfigured: !!device.unconfigured,
        message: device.message ? String(device.message) : '',
        checkedAt: device.checkedAt || null,
        // Tồn kho còn lại (Meows trả readyCount) để web hiện số acc trên nút Mua nhanh.
        readyCount: publicCloudCount(device.readyCount),
        // UGPhone: trạng thái từng vùng { SG, HK, JP, DE, US }.
        regions: device.regions && typeof device.regions === 'object' ? device.regions : null,
    };
}

router.get('/api/status/cloud', ah(async (req, res) => {
    const ip = req.ip || 'unknown';
    if (!rateLimit(`cloud:${ip}`, 30, 60 * 1000)) return res.status(429).json({ error: 'Quá nhiều lần kiểm tra, vui lòng đợi.' });
    const data = await services.getCloudStatus({ force: req.query.force === '1' });
    res.json({
        checkedAt: data.checkedAt,
        vmos: publicCloudDevice(data.vmos),
        vsphone: publicCloudDevice(data.vsphone),
        vsphone_11h: publicCloudDevice(data.vsphone_11h),
        umocloud: publicCloudDevice(data.umocloud),
        ugphone: publicCloudDevice(data.ugphone),
        errors: [],
    });
}));

// ==================== DEVICE ====================
/**
 * VMOS có 2 backend: CTVM (cũ) và AutoBuy. Khi client không chỉ định backend
 * (client cũ / gọi chung), luân phiên CTVM -> AutoBuy -> CTVM... để chia tải.
 */
let vmosBackendTurn = 0;
function pickVmosBackend() {
    const backend = vmosBackendTurn % 2 === 0 ? 'ctvm' : 'autobuy';
    vmosBackendTurn++;
    return backend;
}

router.post('/api/device/buycloud', requireAuth, ah(async (req, res) => {
    const inputData = String(req.body.inputData || '').trim();

    // Buy Device: hỗ trợ nhiều backend cho từng provider
    const choice = services.parseBuyCloudChoice(req.body.provider, req.body.backend);
    if (!choice) return res.status(400).json({ error: 'Provider không hợp lệ.' });
    const { provider } = choice;
    const backend = choice.backend || 'hanami';
    const server = services.cloudServerFor(provider, req.body.server);
    if (server === '') return res.status(400).json({ error: 'UGPhone cần chọn server.' });
    if (!inputData) return res.status(400).json({ error: 'Nhập dữ liệu (tài khoản|mật khẩu hoặc Local Storage).' });
    if (provider !== 'UG' && !inputData.includes('|')) return res.status(400).json({ error: 'Định dạng: tài khoản|mật khẩu' });
    const stockError = cloudStockBlock(provider);
    if (stockError) return res.status(400).json({ error: stockError });

    const key = balanceKey(req.webUser);
    // Giá mua cloud dùng chung (mặc định 10 xu).
    const cost = autobuy.cloudBuyCost(economy.snapshot().deviceCosts);

    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });
    busyUsers.add(key);
    try {
        const debit = await db.tryDebitSpendable(key, cost);
        if (!debit.ok) {
            return res.status(400).json({ error: `Bạn không đủ xu (cần ${cost}). Số dư: ${debit.spendable} xu.` });
        }

        // Xử lý từng backend cụ thể
        let result;
        if (backend === 'ctvm' && provider === 'VM') {
            // CTVM backend cho VMOS
            result = await services.withStockMessage(() => services.claimVmosTrial(inputData));
        } else if (backend === 'ug' && provider === 'UG') {
            // UG backend cho UGPhone - chỉ chạy khi có user mua
            // Đầu tiên lấy session cookie từ localStorage
            const cookieResult = await ugProvider.getUgSessionCookie(inputData);
            if (!cookieResult.ok) {
                throw new Error(cookieResult.message);
            }
            // Sau đó dùng session cookie để mua trial
            result = await services.withStockMessage(() => ugProvider.buyUgTrial(cookieResult.cookie, server));
            // Kết hợp kết quả
            result = {
                ...result,
                account: 'UGPhone',
                copyText: `Session cookie: ${cookieResult.session}`,
            };
        } else {
            // Backend mặc định (hanami) hoặc các backend khác
            const cloudId = services.hanamiCloudId(provider);
            if (backend !== 'autobuy' && !cloudId) return res.status(400).json({ error: 'Dịch vụ này chưa hỗ trợ provider đã chọn.' });
            result = backend === 'autobuy'
                ? await autobuy.claim({ provider: provider.toLowerCase(), account: inputData })
                : await services.buyHanami(cloudId, server, inputData).catch(async error => {
                    console.error(`[buycloud] ${provider} lỗi:`, error.message);
                    await db.creditSpent(key, debit).catch(() => {});
                    const safeError = new Error(services.userFacingCloudMessage(error.message));
                    safeError.status = error.status;
                    throw safeError;
                });
        }
        
        // Lỗi provider: hoàn xu. Trả lại đúng message provider trả về để biết lý do thật.
        if (!result || result.ok === false) {
            await db.creditSpent(key, debit).catch(() => {});
            const raw = result && result.message
                ? String(result.message).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
            console.error(`[buycloud] ${provider} thất bại: ${raw || '(không có message)'}${result && result.outOfStock ? ' (hết máy)' : ''}`);
            return res.status(400).json({
                error: services.userFacingCloudMessage(raw || services.STOCK_ERROR_MESSAGE),
            });
        }

        const newBalance = debit.spendable;
        const name = services.CLOUD_NAMES[provider] || provider;
        // Account thực giao: ưu tiên copyText của provider; nếu không có thì dùng
        // dữ liệu người dùng nhập (email|mật khẩu). Tuyệt đối không ghi message
        // provider vào lịch sử đơn thay cho tài khoản.
        const usesInputData = !result.copyText;
        const deliveredCopy = result.copyText || inputData;
        const separator = usesInputData ? deliveredCopy.indexOf('|') : -1;
        const deliveredAccount = result.account || (separator > 0 ? deliveredCopy.slice(0, separator) : deliveredCopy);
        const deliveredPassword = result.password || (separator > 0 ? deliveredCopy.slice(separator + 1) : null);
        await recordDevicePurchase(req.webUser, {
            itemId: `cloud-${provider.toLowerCase()}`,
            itemName: `${name} cloud claim`,
            price: cost,
            accounts: deliveredCopy,
        });
        // Tuỳ chọn "lấy link share" (mặc định BẬT ở form): lỗi share chỉ là
        // cảnh báo, KHÔNG làm hỏng giao dịch mua máy đã thành công.
        // VM/VS lấy được link; provider khác (UG...) được shareAfterPurchase bỏ qua.
        let shareInfo = null;
        if (cloudShare.parseShareFlag(req.body.share)) {
            shareInfo = await cloudShare.shareAfterPurchase({
                provider,
                account: inputData,
                shareHours: req.body.shareHours,
                share: (payload) => autobuy.share(payload),
            });
        }
        res.json({
            ok: true,
            message: services.userFacingCloudMessage(result.message),
            provider: name,
            ...(backend === 'hanami' ? {} : { backend }),
            server,
            cost,
            newBalance,
            account: deliveredAccount,
            password: deliveredPassword,
            copyText: deliveredCopy,
            link: result.link || '',
            share: shareInfo,
        });
    } finally {
        busyUsers.delete(key);
    }
}));

/**
 * Lấy lại link share AutoBuy cho account đã mua (nút "Thử lại" sau khi mua máy
 * thành công nhưng share lỗi). Không trừ xu: đây không phải giao dịch mua.
 */
router.post('/api/device/share', requireAuth, ah(async (req, res) => {
    const provider = cloudShare.normalizeShareProvider(req.body.provider);
    if (!provider) return res.status(400).json({ error: 'Chỉ VM/VS mới lấy được link share.' });
    const account = cloudShare.buildShareAccount(req.body.account || req.body.inputData);
    if (!account) return res.status(400).json({ error: 'Dữ liệu không đúng dạng tài khoản|mật khẩu để lấy link share.' });

    const key = balanceKey(req.webUser);
    if (!rateLimit(`deviceshare:${key}`, 10, 60 * 1000)) {
        return res.status(429).json({ error: 'Quá nhiều lần lấy link share, thử lại sau.' });
    }
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });
    busyUsers.add(key);
    try {
        // Chờ máy khởi tạo + retry: mua xong bấm "thử lại" ngay cũng không sợ lỗi.
        const result = await cloudShare.attemptShare({
            provider: provider.toLowerCase(),
            account,
            shareHours: req.body.shareHours,
            share: (payload) => autobuy.share(payload),
        });
        if (!result.ok) {
            // Giữ status upstream (400/401/500/502/504) để client phân loại lỗi.
            // Giữ đúng status upstream (400/401/500/502/504) để client phân loại lỗi.
            const upstreamStatus = Number(result.status);
            const status = Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599 ? upstreamStatus : 400;
            return res.status(status).json({ error: result.message, upstreamStatus: result.status ?? null, provider: result.provider || provider });
        }
        hook('web:device:share', { userKey: key, provider, shareHours: result.shareHours, hasLink: !!result.link });
        res.json({
            ok: true,
            provider: result.provider,
            service: result.service,
            shareHours: result.shareHours,
            link: result.link,
            message: result.message,
        });
    } finally {
        busyUsers.delete(key);
    }
}));

router.post('/api/device/reg', requireAuth, ah(async (req, res) => {
    const service = String(req.body.service || '').toLowerCase();
    if (service !== 'vmos') return res.status(400).json({ error: 'Dịch vụ không hợp lệ.' });

    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });

    const cost = economy.snapshot().deviceCosts.VM;
    // VMOS đang hết máy (Cloud Status) thì không gọi provider.
    const stockError = cloudStockBlock('vm');
    if (stockError) return res.status(400).json({ error: stockError });

    busyUsers.add(key);
    try {
        // Trừ xu có điều kiện trước khi gọi provider; hoàn nếu provider lỗi.
        const debit = await db.tryDebitSpendable(key, cost);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ coin (cần ${cost}). Số dư: ${debit.spendable}.` });
        // VMOS: CTVM hoặc AutoBuy. Không chỉ định backend thì luân phiên (tài liệu ở pickVmosBackend).
        const backend = ['ctvm', 'autobuy'].includes(String(req.body.backend || '').toLowerCase())
            ? String(req.body.backend).toLowerCase()
            : pickVmosBackend();
        let result;
        try {
            result = backend === 'autobuy'
                ? await autobuy.takeAccount('vm')
                : await services.withStockMessage(() => services.regVmosAccount());
        } catch (e) {
            await db.creditSpent(key, debit).catch(() => {});
            return res.status(400).json({ error: e.message });
        }
        if (!result || result.ok === false) {
            await db.creditSpent(key, debit).catch(() => {});
            return res.status(400).json({ error: (result && result.message) || 'Không tạo được VMOS.' });
        }
        const newBalance = debit.spendable;
        await recordDevicePurchase(req.webUser, {
            itemId: 'device-vmos',
            itemName: 'VMOS account',
            price: cost,
            accounts: result.copyText || `${result.account}|${result.password}`,
        });
        hook('web:device:reg', { service, backend, userKey: key, cost, newBalance });
        res.json({
            ok: true,
            service,
            backend,
            account: result.account,
            password: result.password,
            token: result.token || null,
            userId: result.userId || null,
            copyText: result.copyText,
            newBalance,
        });
    } finally {
        busyUsers.delete(key);
    }
}));

/** Mua account từ pool AutoBuy: vm 60, vs 150, umo 150, cp 150 (giá lấy từ economy). */
router.post('/api/device/autobuy', requireAuth, ah(async (req, res) => {
    const provider = autobuy.normalizeProvider(req.body.provider);
    const meta = autobuy.PROVIDER_META[provider];
    if (!meta) return res.status(400).json({ error: 'Provider không hợp lệ.' });

    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });

    const cost = autobuy.providerCost(provider, economy.snapshot().deviceCosts);
    // Provider hết máy theo Cloud Status: không gọi provider.
    const stockError = cloudStockBlock(provider);
    if (stockError) return res.status(400).json({ error: stockError });

    busyUsers.add(key);
    try {
        // Trừ xu có điều kiện trước khi gọi provider; hoàn nếu provider lỗi.
        const debit = await db.tryDebitSpendable(key, cost);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ coin (cần ${cost}). Số dư: ${debit.spendable}.` });
        const result = await autobuy.takeAccount(provider).catch(async e => {
            await db.creditSpent(key, debit).catch(() => {});
            throw e;
        });
        if (!result.ok) {
            await db.creditSpent(key, debit).catch(() => {});
            return res.status(400).json({ error: result.message });
        }
        const newBalance = debit.spendable;
        await recordDevicePurchase(req.webUser, {
            itemId: `device-autobuy-${provider}`,
            itemName: `${meta.label} account`,
            price: cost,
            accounts: result.copyText,
        });
        hook('web:device:autobuy', { provider, userKey: key, cost, newBalance });
        res.json({
            ok: true,
            provider: meta.label,
            kind: 'autobuy',
            cost,
            newBalance,
            account: result.account,
            password: result.password || null,
            token: result.token || null,
            userId: result.userId || null,
            copyText: result.copyText,
            message: result.message,
        });
    } finally {
        busyUsers.delete(key);
    }
}));

/**
 * Mua 1 account VSPhone từ pool AutoBuy (/reg_vs), chỉ trừ xu khi có account.
 * Tách khỏi /api/device/meows vì đây là hành động AutoBuy, không phải Meows;
 * route cũ `/api/device/meows` với provider VS vẫn được giữ làm alias.
 */
async function buyVsphoneAccount(req, res) {
    const cost = economy.snapshot().deviceCosts.VSA || 150;
    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });
    const stockError = cloudStockBlock('vs');
    if (stockError) return res.status(400).json({ error: stockError });

    busyUsers.add(key);
    try {
        // Trừ xu có điều kiện trước khi gọi provider; hoàn nếu provider lỗi.
        const debit = await db.tryDebitSpendable(key, cost);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ coin (cần ${cost}). Số dư: ${debit.spendable}.` });
        const result = await autobuy.takeAccount('vs').catch(async e => {
            await db.creditSpent(key, debit).catch(() => {});
            throw e;
        });
        if (!result.ok) {
            await db.creditSpent(key, debit).catch(() => {});
            return res.status(400).json({ error: result.message });
        }
        const newBalance = debit.spendable;
        await recordDevicePurchase(req.webUser, {
            itemId: 'device-vsphone', itemName: 'VSPhone account', price: cost, accounts: result.copyText,
        });
        hook('web:device:vsphone', { userKey: key, cost, newBalance, source: 'autobuy' });
        return res.json({
            ok: true, provider: 'VSPhone', kind: 'autobuy', cost, newBalance,
            account: result.account,
            password: result.password || null,
            copyText: result.copyText,
            message: result.message,
        });
    } finally {
        busyUsers.delete(key);
    }
}

router.post('/api/device/vsphone/account', requireAuth, ah(buyVsphoneAccount));

// Mua device qua Meows (giá mặc định đọc từ economy: UGPhone, VSPhone 6h/8-11h, UmoCloud)
router.post('/api/device/meows', requireAuth, ah(async (req, res) => {
    const provider = String(req.body.provider || '').toUpperCase();
    // VSPhone account là luồng AutoBuy đã tách route riêng: giữ alias cũ.
    if (provider === 'VS') return buyVsphoneAccount(req, res);
    const cost = economy.snapshot().deviceCosts[provider];
    if (!cost) return res.status(400).json({ error: 'Dịch vụ không hợp lệ.' });

    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });

    // Provider hết máy theo Cloud Status: không gọi provider.
    const stockError = cloudStockBlock(provider);
    if (stockError) return res.status(400).json({ error: stockError });

    busyUsers.add(key);
    try {
        // Trừ xu có điều kiện trước khi gọi provider; hoàn nếu provider lỗi.
        const debit = await db.tryDebitSpendable(key, cost);
        if (!debit.ok) return res.status(400).json({ error: `Bạn không đủ coin (cần ${cost}). Số dư: ${debit.spendable}.` });
        let result;
        try {
            result = await services.withStockMessage(() => services.buyMeows(provider));
        } catch (e) {
            await db.creditSpent(key, debit).catch(() => {});
            throw e;
        }
        const newBalance = debit.spendable;
        await recordDevicePurchase(req.webUser, {
            itemId: `device-${provider.toLowerCase()}`,
            itemName: services.MEOWS_NAMES[provider] || provider,
            price: cost,
            accounts: result.copyText || [result.account, result.password].filter(Boolean).join('|') || result.message,
        });
        hook('web:device:meows', { provider, userKey: key, cost, newBalance, source: result.source });
        if (result.kind === 'umocloud-task' && result.taskId) {
            // UmoCloud chạy nền: giữ task + giá đã trừ để route poll hoàn xu nếu lỗi.
            await db.setKv(`umo_task:${result.taskId}`, JSON.stringify({
                userKey: key, cost, provider, status: 'pending', createdAt: Date.now(),
            }));
            return res.json({
                ok: true,
                provider: services.MEOWS_NAMES[provider],
                kind: result.kind,
                taskId: result.taskId,
                steps: result.steps || [],
                cost,
                message: result.message,
                newBalance,
            });
        }
        res.json({
            ok: true,
            provider: services.MEOWS_NAMES[provider],
            kind: result.kind || 'meows',
            cost,
            account: result.account,
            password: result.password,
            token: result.token || null,
            userId: result.userId || null,
            copyText: result.copyText,
            fields: result.fields || [],
            injectSnippet: result.injectSnippet || null,
            injectRawUrl: result.injectRawUrl || null,
            injectError: result.injectError || null,
            injectFallback: !!result.injectFallback,
            youtubeUrl: result.youtubeUrl || null,
            discordUrl: result.discordUrl || null,
            details: result.details,
            message: result.message,
            source: result.source,
            newBalance,
        });
    } finally {
        busyUsers.delete(key);
    }
}));

/**
 * Redeem token mua Shop: tự nhận provider từ tiền tố (vm/vs/ug), kiểm tra Cloud Status
 * có máy rồi giao tài khoản gắn với token. Token dùng 1 lần, không hạn sử dụng.
 */
router.post('/api/device/redeem', requireAuth, ah(async (req, res) => {
    const token = String(req.body.token || '').trim();
    const provider = tokenRedeem.providerFromToken(token);
    if (!provider) return res.status(400).json({ error: 'Token không hợp lệ (định dạng vm-xxxx / vs-xxxx / ug-xxxx).' });

    const raw = await db.getKv(tokenRedeem.KEY_PREFIX + token);
    if (!raw) return res.status(404).json({ error: 'Token không tồn tại hoặc đã bị xóa.' });
    let record;
    try { record = JSON.parse(raw); } catch (e) { return res.status(400).json({ error: 'Token dữ liệu lỗi.' }); }
    if (record.used) return res.status(409).json({ error: 'Token đã được dùng.' });
    if (String(record.userId || '') !== String(req.webUser.id)) return res.status(403).json({ error: 'Token không thuộc về bạn.' });

    // Kiểm tra Cloud Status: chỉ giao tài khoản khi nhà cung cấp đang có máy.
    const status = await services.getCloudStatus({ force: false });
    const device = provider === 'vm' ? status.vmos : provider === 'vs' ? status.vsphone : status.ugphone;
    if (!device || device.hasMachine !== true) {
        return res.status(400).json({ error: `Hệ thống ${provider.toUpperCase()} hiện chưa có máy, vui lòng thử lại sau.` });
    }

    // Tạo tài khoản on-demand qua Cloud API (giống luồng mua thiết bị cũ),
    // không cần admin nhập acc vào Shop.
    const key = balanceKey(req.webUser);
    let result;
    try {
        if (provider === 'vm') {
            result = await services.withStockMessage(() => services.regVmosAccount());
        } else if (provider === 'vs') {
            result = await autobuy.takeAccount('vs');
        } else { // ug
            result = await services.withStockMessage(() => services.buyMeows('UG'));
        }
    } catch (e) {
        return res.status(400).json({ error: e.message || `Không tạo được tài khoản ${provider.toUpperCase()}.` });
    }
    if (!result || result.ok === false) {
        return res.status(400).json({ error: (result && result.message) || `Không tạo được tài khoản ${provider.toUpperCase()}.` });
    }
    // Chuẩn hoá account text (giống /api/device/*).
    const account = result.copyText || [result.account, result.password].filter(Boolean).join('|') || result.message || '';
    // Hiển thị đầy đủ email|password (giống các route mua thiết bị khác).
    const accountDisplay = account || result.account || '';

    record.account = account;
    await db.setKv(tokenRedeem.KEY_PREFIX + token, JSON.stringify(record)).catch(() => {});

    const claimed = await tokenRedeem.claimTokenRecord(token, JSON.stringify(record));
    if (!claimed) return res.status(409).json({ error: 'Token đã được dùng.' });

    // Cập nhật đơn mua token: thay token đã dùng bằng tài khoản đã giao để
    // lịch sử đơn hiển thị email|password thay vì token.
    if (record.purchaseId) {
        try {
            const purchases = await db.getPurchasesByUser(req.webUser.id, 100);
            const purchase = (purchases || []).find(p => String(p.id) === String(record.purchaseId));
            if (purchase) {
                const accounts = String(purchase.accounts || '').split('\n');
                const index = accounts.indexOf(token);
                if (index >= 0) {
                    accounts[index] = account;
                    await db.updatePurchase(purchase.id, { accounts: accounts.join('\n') }).catch(() => {});
                }
            }
        } catch (e) { /* lỗi cập nhật lịch sử không làm hỏng giao dịch đã giao */ }
    }

    res.json({
        ok: true, provider, token,
        account: accountDisplay,
        password: result.password || null,
        copyText: account,
        userId: result.userId || null,
        message: 'Đã giao tài khoản.',
    });
}));

// Theo dõi nhiệm vụ UmoCloud đã mua (máy chạy nền bên Meows). Hoàn xu 1 lần nếu lỗi.
const umoTaskLocks = new Set();
router.get('/api/device/umocloud/task/:taskId', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const taskId = String(req.params.taskId || '').trim();
    const kvKey = `umo_task:${taskId}`;
    if (!taskId) return res.status(400).json({ error: 'Thiếu taskId.' });

    const readSaved = async () => {
        const raw = await db.getKv(kvKey);
        if (!raw) return null;
        try { return JSON.parse(raw); } catch (e) { return null; }
    };
    const saved = await readSaved();
    if (!saved || saved.userKey !== key) return res.status(404).json({ error: 'Không tìm thấy nhiệm vụ.' });

    const task = await services.getUmoTask(taskId);
    if (!task) return res.status(404).json({ error: 'UmoCloud chưa có thông tin nhiệm vụ này.' });

    const status = String(task.status || '').toLowerCase();
    if (status === 'done' && saved.status !== 'done') {
        if (!umoTaskLocks.has(taskId)) {
            umoTaskLocks.add(taskId);
            try {
                saved.status = 'done';
                saved.result = {
                    email: task.email || '',
                    password: task.password || '',
                    instanceCode: task.instanceCode || '',
                    instanceId: task.instanceId ?? null,
                    loginUrl: task.loginUrl || null,
                    mailUrl: task.mailUrl || null,
                };
                saved.copyText = [task.email, task.password].filter(Boolean).join('|');
                await db.setKv(kvKey, JSON.stringify(saved));
            } finally {
                umoTaskLocks.delete(taskId);
            }
        }
    } else if (status === 'error' && !['refunded', 'refunding'].includes(saved.status)) {
        if (!umoTaskLocks.has(taskId)) {
            umoTaskLocks.add(taskId);
            try {
                const fresh = await readSaved();
                if (fresh && !['refunded', 'refunding'].includes(fresh.status)) {
                    // Claim có điều kiện trước khi cộng coin: 2 lần poll không refund 2 lần.
                    fresh.status = 'refunding';
                    await db.setKv(kvKey, JSON.stringify(fresh));
                    let newBalance;
                    try {
                        newBalance = await db.updateCoins(key, fresh.cost);
                    } catch (e) {
                        fresh.status = 'error';
                        await db.setKv(kvKey, JSON.stringify(fresh)).catch(() => {});
                        throw e;
                    }
                    fresh.status = 'refunded';
                    fresh.newBalance = newBalance;
                    await db.setKv(kvKey, JSON.stringify(fresh));
                    hook('web:device:umocloud_refund', { userKey: key, taskId, cost: fresh.cost, newBalance });
                }
            } finally {
                umoTaskLocks.delete(taskId);
            }
        }
    }

    const latest = (await readSaved()) || saved;
    res.json({
        ok: true,
        task: {
            taskId,
            status: task.status,
            steps: task.steps || [],
            message: task.message || '',
            error: task.error || '',
            email: task.email || '',
            password: task.password || '',
            instanceCode: task.instanceCode || '',
            instanceId: task.instanceId ?? null,
            loginUrl: task.loginUrl || null,
            mailUrl: task.mailUrl || null,
            refunded: latest.status === 'refunded',
            cost: latest.cost,
            newBalance: latest.newBalance ?? null,
            copyText: latest.copyText || [task.email, task.password].filter(Boolean).join('|'),
        },
    });
}));

// Tạo share link VSPhone từ full response Fast-buy (không trừ coin).
router.post('/api/device/vsphone/getss', requireAuth, ah(async (req, res) => {
    const inputData = String(req.body.inputData || '').trim();
    if (!inputData) return res.status(400).json({ error: 'Dán full response VSPhone Fast vào ô dữ liệu.' });
    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });
    busyUsers.add(key);
    try {
        const result = await services.getVsphoneShareLink(inputData);
        if (!result.ok) return res.status(400).json({ error: result.message });
        hook('web:device:vsphone-getss', {
            userKey: key, orderId: result.orderId, shareToken: result.shareToken, source: result.source,
        });
        res.json({
            ok: true,
            account: result.account,
            password: result.password,
            token: result.token,
            userId: result.userId,
            orderId: result.orderId,
            shareToken: result.shareToken,
            shareUrl: result.shareUrl,
            pad: result.pad,
            fields: result.fields,
            copyText: result.copyText,
            rawResponse: result.rawResponse,
            data: result.data,
            message: result.message,
            source: result.source,
        });
    } finally {
        busyUsers.delete(key);
    }
}));

// ==================== ĐIỂM DANH HÀNG NGÀY / QUÀ FREE ====================
router.post('/api/daily/claim', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });
    const today = getTodayString();
    busyUsers.add(key);
    try {
        if (await db.checkDailyLimit(key, 'daily', today) > 0) {
            return res.status(400).json({ error: 'Hôm nay bạn đã nhận quà rồi. Quay lại sau 0h giờ VN nhé!' });
        }
        const baseReward = crypto.randomInt(10, 101); // 10-100 xu, cùng luồng /daily Discord
        await db.increaseDailyLimit(key, 'daily', today); // đánh dấu trước để chống nhận 2 lần
        let newBalance;
        try {
            newBalance = await db.updateCoins(key, baseReward);
        } catch (e) {
            // Cộng thưởng lỗi: trả lại lượt daily để user nhận lại được.
            await db.decreaseDailyLimit(key, 'daily', today).catch(() => {});
            throw e;
        }
        hook('web:daily:claim', { userKey: key, reward: baseReward, newBalance, date: today });
        res.json({ ok: true, reward: baseReward, newBalance, date: today });
    } finally {
        busyUsers.delete(key);
    }
}));

/** 1 VMOS mới mỗi ngày, không trừ xu. Điều kiện: vượt ít nhất 1 link trong ngày. */
router.post('/api/device/vmos-free', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    if (busyUsers.has(key)) return res.status(409).json({ error: 'Bạn đang có thao tác khác, thử lại sau.' });
    // VMOS đang hết máy (Cloud Status) thì không gọi provider.
    const stockError = cloudStockBlock('vm');
    if (stockError) return res.status(400).json({ error: stockError });
    const today = getTodayString();
    busyUsers.add(key);
    try {
        const { result, linkCount } = await claimFreeDevice(key, today);
        hook('web:device:vmos-free', { userKey: key, linkCount, date: today });
        res.json({
            ok: true,
            service: 'vmos',
            account: result.account,
            password: result.password,
            copyText: result.copyText,
            linkCount,
            date: today,
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    } finally {
        busyUsers.delete(key);
    }
}));

// ==================== NHIỆM VỤ VƯỢT LINK ====================
router.get('/api/tasks', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const today = getTodayString();
    const period = await weekly.getLinkPeriod();
    // Advertisers là phía chạy quảng cáo, không phải nhiệm vụ vượt link cho user.
    const providerIds = Object.keys(linkProviders.PROVIDERS).filter(id => id !== 'advertisers');
    const [star, weeklyCount, dailyClaimed, freeVmosClaimed, linkCountAllTime, ...counts] = await Promise.all([
        db.checkDailyLimit(key, 'star', today),
        weekly.userLinkCount(key, period),
        db.checkDailyLimit(key, 'daily', today),
        db.checkDailyLimit(key, 'vmos_free', today),
        db.getAllTimeLinkCount(key),
        ...providerIds.map(id => db.checkDailyLimit(key, id, today)),
    ]);
    const daily = Object.fromEntries(providerIds.map((id, i) => [id, Number(counts[i]) || 0]));
    const linkCountToday = Object.values(daily).reduce((sum, count) => sum + count, 0);
    await linkProviders.loadAdminKeys();
    // Luật ref mới: người vượt link nhận đủ base reward (không bị trừ, không còn bonus).
    // Hoa hồng 6% cho người mời được cộng riêng khi claim redeem thành công (server.js).
    const linkRewardInfo = await invites.linkRewardFor(key, linkProviders.rewardFor('link4m'));
    const providers = Object.values(linkProviders.PROVIDERS)
        .filter(p => p.id !== 'advertisers')
        .map(p => {
            const used = daily[p.id] || 0;
            return {
                ...p,
                used,
                reward: Number(p.reward) || 0,
                remaining: Math.max(0, p.dailyMax - used),
                // Publisher không cần shortener ngoài (server tự dựng link), nên luôn sẵn sàng.
                ready: p.id === 'publisher' ? true : linkProviders.ready(p.id, req),
            };
        });
    const gmail = await gmailTasks.summary(req.webUser.id);
    res.json({
        reward: linkRewardInfo.reward,
        dailyMax: linkProviders.dailyMaxFor('link4m'),
        inviteBonus: linkRewardInfo,
        inviteLinkCommissionRate: invites.LINK_COMMISSION_RATE,
        providers,
        daily,
        weeklyCount,
        gmail,
        // BXH Gmail tuần (mail đã duyệt trong kỳ) + BXH tổng để client cũ vẫn đọc được.
        gmailTop: await decorate(await gmailTasks.leaderboard(10), 'count'),
        gmailTopWeek: await decorate(await gmailTasks.weeklyLeaderboard(period), 'count'),
        gmailWeekly: {
            reward: gmailTasks.WEEKLY_TOP_REWARD,
            minLinks: gmailTasks.WEEKLY_MIN_LINKS,
            minMails: gmailTasks.WEEKLY_MIN_MAILS,
        },
        period,
        star,
        rewards: await weekly.getRewards(),
        link4mReady: linkProviders.ready('link4m'),
        laymaReady: linkProviders.ready('layma'),
        bbmktsReady: linkProviders.ready('bbmkts'),
        twoktrafficReady: linkProviders.ready('2ktraffic'),
        date: today,
        dailyClaimed: dailyClaimed > 0,
        freeVmosClaimed: freeVmosClaimed > 0,
        freeDeviceClaimed: freeVmosClaimed > 0,
        linkCountToday,
        linkCountAllTime,
    });
}));

// Kiểm tra "còn nhiệm vụ" cho từng provider: số lần đã dùng hôm nay + còn bao nhiêu lần.
router.get('/api/tasks/check', requireAuth, ah(async (req, res) => {
    const providerId = String(req.query.provider || '').trim();
    const provider = linkProviders.get(providerId);
    if (!provider) return res.status(400).json({ error: 'Dịch vụ không hợp lệ.' });
    const key = balanceKey(req.webUser);
    const today = getTodayString();
    const used = await db.checkDailyLimit(key, provider.id, today);
    res.json({
        ok: true,
        provider: provider.id,
        used,
        remaining: Math.max(0, provider.dailyMax - used),
        dailyMax: provider.dailyMax,
    });
}));

router.post('/api/tasks/link', requireAuth, ah(async (req, res) => {
    const provider = linkProviders.get(req.body.provider || 'link4m');
    if (!provider) return res.status(400).json({ error: 'Dịch vụ không hợp lệ.' });

    const key = balanceKey(req.webUser);
    const today = getTodayString();
    const count = await db.checkDailyLimit(key, provider.id, today);
    if (count >= provider.dailyMax) {
        return res.status(400).json({ error: `Bạn đã đạt giới hạn ${provider.dailyMax} lần/ngày cho dịch vụ này.` });
    }

    const sid = crypto.randomBytes(16).toString('hex');
    await db.createSession(sid, key, provider.id);
    const base = (process.env.RENDER_DOMAIN || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const targetUrl = `${base}/redeem?sid=${sid}`;

    // Gắn trình duyệt tạo link vào cookie httpOnly + lưu theme đang dùng cho trang redeem.
    let browserId = String(req.get('x-device-id') || (req.body && req.body.browserId) || '').trim();
    if (!browserId) browserId = crypto.randomBytes(16).toString('hex');
    res.cookie('asynctas_browser', browserId, {
        httpOnly: true, sameSite: 'lax', path: '/', maxAge: 30 * 24 * 60 * 60 * 1000,
    });
    let theme = String((req.body && req.body.theme) || '').toLowerCase();
    if (!['bubble', 'classic'].includes(theme)) {
        theme = (await db.getKv(`theme:${req.webUser.id}`)) === 'classic' ? 'classic' : 'bubble';
    }
    await db.setKv(`redeem_meta:${sid}`, JSON.stringify({ browserId, theme, webUrl: base }));

    let finalUrl;
    try {
        // Publisher tự dựng link nội bộ (không gọi shortener ngoài).
        finalUrl = provider.id === 'publisher' ? targetUrl : await linkProviders.shorten(provider.id, targetUrl, req);
    } catch (e) {
        await db.getAndDeleteSession(sid).catch(() => {});
        await db.setKv(`redeem_meta:${sid}`, '').catch(() => {});
        return res.status(400).json({ error: e.message });
    }

    await db.increaseDailyLimit(key, provider.id, today);
    const linkReward = await invites.linkRewardFor(key, provider.reward);
    // Lưu lịch sử ngay khi bấm nút — kể cả khi người dùng chưa vượt link xong.
    // Dữ liệu tự hết hạn lúc 00:00 giờ VN hôm sau.
    try {
        await db.createLinkHistory({
            id: randomId(),
            sid,
            user_id: key,
            user_key: key,
            username: req.webUser.username || '',
            provider: provider.id,
            provider_name: provider.name,
            url: finalUrl,
            reward: linkReward.reward,
            expires_at: nextVnMidnightIso(),
        });
    } catch (e) {
        console.error('[link-history] không lưu được lịch sử link:', e.message);
    }
    hook('web:link:start', {
        userKey: key, provider: provider.id, providerName: provider.name,
        reward: linkReward.reward, dailyMax: provider.dailyMax,
        sid, targetUrl, finalUrl,
    });
    res.json({
        ok: true,
        url: finalUrl,
        provider: provider.id,
        reward: linkReward.reward,
        remaining: provider.dailyMax - count - 1,
    });
}));

/** Lịch sử link đã tạo trong ngày (đến 00:00 giờ VN), kể cả link chưa nhận xu. */
router.get('/api/tasks/link-history', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    try {
        await db.deleteExpiredLinkHistory();
    } catch (e) {
        console.error('[link-history] không dọn được link hết hạn:', e.message);
    }
    const rows = await db.listLinkHistory({ user_key: key }, 100);
    const now = Date.now();
    const history = rows
        .filter(row => !row.expires_at || Date.parse(row.expires_at) > now)
        .map(row => ({
            id: row.id,
            sid: row.sid,
            provider: row.provider,
            providerName: row.provider_name,
            url: row.url,
            reward: Number(row.reward) || 0,
            status: row.status || 'pending',
            createdAt: row.created_at,
            expiresAt: row.expires_at,
            claimedAt: row.claimed_at || null,
        }));
    res.json({ history, serverTime: new Date().toISOString() });
}));

// ==================== LUCKY SPIN ====================
// Vòng quay may mắn trong mục Kiếm coin: mỗi user tối đa 1 lượt quay/ngày,
// điều kiện mở lượt là đã vượt ít nhất 1 link trong ngày. Sang ngày phải vượt lại.
// Tỷ lệ trúng KHÔNG được trả về client (yêu cầu: không hiện % ra đâu).
const LUCKY_SPIN_PRIZES = [
    // Trọng số theo yêu cầu; chọn ngẫu nhiên theo trọng số, không nhân bản % ra UI.
    { type: 'coins', label: '10–50 coin', weight: 75, coins: () => 10 + Math.floor(Math.random() * 41) },
    { type: 'coins', label: '67 coin', weight: 15, coins: 67 },
    { type: 'coins', label: '100 coin', weight: 5, coins: 100 },
    { type: 'token', label: '1 code VMOS', weight: 10, provider: 'vm' },
    { type: 'token', label: '1 code UGPhone', weight: 1, provider: 'ug' },
    { type: 'coins', label: '1000 coin', weight: 0.0001, coins: 1000 },
];

function pickLuckySpinPrize() {
    const total = LUCKY_SPIN_PRIZES.reduce((sum, prize) => sum + prize.weight, 0);
    let roll = Math.random() * total;
    for (const prize of LUCKY_SPIN_PRIZES) {
        roll -= prize.weight;
        if (roll < 0) return prize;
    }
    return LUCKY_SPIN_PRIZES[0];
}

/** KV lưu kết quả quay trong ngày để reload trang vẫn thấy giải đã trúng. */
function luckySpinKvKey(key, today) {
    return `lucky_spin_result:${key}:${today}`;
}

router.get('/api/lucky-spin', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const today = getTodayString();
    const [spunToday, linksToday, prizeRaw] = await Promise.all([
        db.checkDailyLimit(key, 'lucky_spin', today),
        todayLinkCount(key, today),
        db.getKv(luckySpinKvKey(key, today)).catch(() => null),
    ]);
    let todayPrize = null;
    if (prizeRaw) {
        try { todayPrize = JSON.parse(prizeRaw); } catch (e) { todayPrize = null; }
    }
    const spun = (Number(spunToday) || 0) > 0;
    const links = Number(linksToday) || 0;
    res.json({
        ok: true,
        spunToday: spun,
        linksToday: links,
        canSpin: !spun && links >= 1,
        todayPrize,
    });
}));

router.post('/api/lucky-spin/spin', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const today = getTodayString();
    const busyKey = `lucky-spin:${key}`;
    if (busyUsers.has(busyKey)) {
        return res.status(429).json({ error: 'Bạn đang có thao tác khác, thử lại sau giây lát.' });
    }
    busyUsers.add(busyKey);
    try {
        const [spunToday, linksToday] = await Promise.all([
            db.checkDailyLimit(key, 'lucky_spin', today),
            todayLinkCount(key, today),
        ]);
        if ((Number(spunToday) || 0) > 0) {
            return res.status(400).json({ error: 'Hôm nay bạn đã quay rồi. Quay lại sau 0h giờ VN nhé!' });
        }
        if ((Number(linksToday) || 0) < 1) {
            return res.status(400).json({ error: 'Bạn cần vượt ít nhất 1 link hôm nay để nhận lượt quay.' });
        }

        // Chốt lượt quay TRƯỚC khi giao giải: request sau sẽ thấy đã quay và bị chặn.
        await db.increaseDailyLimit(key, 'lucky_spin', today);

        let out;
        try {
            const prize = pickLuckySpinPrize();
            out = { type: prize.type, label: prize.label };
            if (prize.type === 'coins') {
                const coins = typeof prize.coins === 'function' ? prize.coins() : prize.coins;
                out.coins = coins;
                out.newBalance = await db.updateCoins(key, coins);
            } else {
                // Token quà Lucky Spin: dùng 1 lần, không hạn sử dụng, redeem tại Buy Device.
                const created = await tokenRedeem.createTokenRecord({
                    provider: prize.provider, account: '', purchaseId: 'lucky-spin', userId: req.webUser.id,
                });
                out.token = created.token;
                out.provider = prize.provider;
            }
        } catch (e) {
            // Giao giải lỗi -> trả lại lượt quay cho user (decreaseDailyLimit sinh ra để rollback).
            await db.decreaseDailyLimit(key, 'lucky_spin', today).catch(() => {});
            console.error('[lucky-spin] giao giải thất bại:', e.message);
            return res.status(500).json({ error: 'Không giao được phần thưởng, vui lòng thử lại.' });
        }

        await db.setKv(luckySpinKvKey(key, today), JSON.stringify(out)).catch(() => {});
        hook('web:lucky-spin:spin', { userId: req.webUser.id, prizeType: out.type, label: out.label });
        res.json({ ok: true, prize: out, linksToday: Number(linksToday) || 0 });
    } finally {
        busyUsers.delete(busyKey);
    }
}));

// ==================== UPLOAD ẢNH (postimage) ====================
// Miễn phí cho báo lỗi; mọi upload khác tốn 5 xu/ảnh. Link nhập tay thì free.
router.post('/api/upload/image', requireAuth, ah(async (req, res) => {
    const kind = String((req.body && req.body.kind) || 'seller');
    const free = kind === 'bugreport';
    const key = balanceKey(req.webUser);
    let debit = null;
    if (!free) {
        debit = await db.tryDebitSpendable(key, 5);
        if (!debit.ok) {
            return res.status(400).json({ error: `Tải ảnh tốn 5 xu/ảnh (hiện có ${debit.spendable} xu). Nhập link ảnh thì miễn phí.` });
        }
    }
    try {
        const url = await postimage.uploadImageDataUrl(String((req.body && req.body.image) || ''), { filename: req.body.filename });
        hook('web:image:uploaded', { userId: req.webUser.id, kind, url });
        res.json({ ok: true, url });
    } catch (e) {
        // Upload thất bại -> hoàn lại 5 xu nếu đã trừ.
        if (debit) await db.creditSpent(key, debit).catch(() => {});
        throw e;
    }
}));

// ==================== BÁO LỖI (diễn đàn) ====================
/** Tên hiển thị tác giả báo lỗi: ưu tiên display_name KV, fallback username. */
async function bugAuthorName(webUser) {
    try {
        const stored = await db.getKv(`display_name:${webUser.id}`);
        return String(stored || webUser.username || 'Người dùng').slice(0, 80);
    } catch (e) {
        return String(webUser.username || 'Người dùng').slice(0, 80);
    }
}

router.get('/api/bug-reports', requireAuth, ah(async (req, res) => {
    res.json({ reports: await bugReports.listReports() });
}));

router.get('/api/bug-reports/:id', requireAuth, ah(async (req, res) => {
    const report = await bugReports.getReport(req.params.id);
    if (!report) return res.status(404).json({ error: 'Không tìm thấy báo lỗi.' });
    res.json({ report });
}));

router.post('/api/bug-reports', requireAuth, ah(async (req, res) => {
    const authorName = await bugAuthorName(req.webUser);
    const report = await bugReports.createReport({ ...req.body, authorId: req.webUser.id, authorName });
    hook('web:bug-report:created', { id: report.id, authorId: req.webUser.id });
    res.json({ ok: true, report });
}));

router.post('/api/bug-reports/:id/comments', requireAuth, ah(async (req, res) => {
    const admin = await isAdminUser(req.webUser).catch(() => false);
    const authorName = await bugAuthorName(req.webUser);
    const out = await bugReports.addComment(req.params.id, {
        body: req.body.body, authorId: req.webUser.id, authorName, admin,
    });
    res.json({ ok: true, ...out });
}));

router.patch('/api/bug-reports/:id', requireAuth, requireAdmin, ah(async (req, res) => {
    const report = await bugReports.setStatus(req.params.id, req.body.status);
    res.json({ ok: true, report });
}));

router.delete('/api/bug-reports/:id', requireAuth, requireAdmin, ah(async (req, res) => {
    await bugReports.deleteReport(req.params.id);
    res.json({ ok: true });
}));

// ==================== NOTEPAD ====================
// Miễn phí: tạo note + link ngẫu nhiên. Endpoint tuỳ chỉnh tốn 50 xu.
// Ai có link đều xem được (không cần đăng nhập). Raw: /notepad/<slug>/raw

function escHtmlNote(text) {
    return String(text == null ? '' : text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function notepadPageHtml(note, rawUrl) {
    const title = escHtmlNote(note.title || 'Notepad');
    const content = escHtmlNote(note.content || '');
    return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${title} · ASYNCTAS Notepad</title>
<link rel="icon" type="image/png" href="https://i.postimg.cc/vZd40J8V/asynctas-avatar.png">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; background: #0a0f1a; color: #e6f0ff; min-height: 100vh; display: flex; flex-direction: column; align-items: center; }
  header { width: 100%; max-width: 960px; padding: 18px 16px 10px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid rgba(57,245,138,.15); }
  header img { width: 36px; height: 36px; border-radius: 10px; }
  header b { font-size: 15px; letter-spacing: .04em; color: #39f58a; }
  header small { color: #8fa3bf; font-size: 11px; }
  main { width: 100%; max-width: 960px; padding: 18px 16px; flex: 1; }
  h1 { font-size: 22px; margin: 10px 0 4px; word-break: break-word; }
  .notepad-meta { color: #8fa3bf; font-size: 12px; margin-bottom: 12px; display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  .notepad-actions { display: flex; gap: 8px; margin: 12px 0 16px; flex-wrap: wrap; }
  .btn { cursor: pointer; border: 1px solid rgba(57,245,138,.35); background: rgba(57,245,138,.12); color: #39f58a; border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; transition: background .15s; }
  .btn:hover { background: rgba(57,245,138,.22); }
  pre { white-space: pre-wrap; word-break: break-word; background: #101a2e; border: 1px solid rgba(148,184,255,.12); padding: 16px; border-radius: 12px; font-size: 13px; line-height: 1.55; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; max-height: 72vh; overflow: auto; }
  footer { width: 100%; max-width: 960px; padding: 12px 16px 22px; color: #5d6f8f; font-size: 11px; text-align: center; border-top: 1px solid rgba(148,184,255,.08); }
  @media (max-width: 640px) { h1 { font-size: 18px; } pre { max-height: none; } }
</style>
</head>
<body>
<header>
  <img src="https://i.postimg.cc/vZd40J8V/asynctas-avatar.png" alt="ASYNCTAS">
  <div><b>ASYNCTAS Notepad</b><br><small>Note công khai · ai có link đều đọc được</small></div>
</header>
<main>
  <h1>${title}</h1>
  <div class="notepad-meta">
    <span>Cập nhật: ${escHtmlNote(new Date(note.updatedAt || Date.now()).toLocaleString('vi-VN'))}</span>
    <span>·</span>
    <span>${Math.round((Buffer.byteLength(String(note.content || ''), 'utf8') / 1024) * 10) / 10} KB</span>
  </div>
  <div class="notepad-actions">
    <button class="btn" id="copy-btn" type="button">📋 Copy nội dung</button>
    <a class="btn" href="${escHtmlNote(rawUrl)}" target="_blank" rel="noopener">📄 Raw</a>
  </div>
  <pre id="note-content">${content}</pre>
</main>
<footer>asynctas.cc.cd · Notepad công khai — không lưu thông tin nhạy cảm</footer>
<script>
  document.getElementById('copy-btn').addEventListener('click', async () => {
    const text = document.getElementById('note-content').innerText;
    try {
      await navigator.clipboard.writeText(text);
      document.getElementById('copy-btn').textContent = '✓ Đã copy!';
      setTimeout(() => { document.getElementById('copy-btn').textContent = '📋 Copy nội dung'; }, 1800);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      document.getElementById('copy-btn').textContent = '✓ Đã copy!';
    }
  });
</script>
</body>
</html>`;
}

router.get('/notepad/:slug', ah(async (req, res) => {
    const slug = String(req.params.slug || '');
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(slug)) return res.status(404).type('text/plain').send('Không tìm thấy notepad.');
    const note = await notepad.getRaw(slug);
    if (!note) return res.status(404).type('text/plain').send('Không tìm thấy notepad.');
    const rawUrl = `/notepad/${encodeURIComponent(slug)}/raw`;
    res.set('Cache-Control', 'no-store');
    res.type('html').send(notepadPageHtml(note, rawUrl));
}));

router.get('/notepad/:slug/raw', ah(async (req, res) => {
    const slug = String(req.params.slug || '');
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(slug)) return res.status(404).type('text/plain').send('Không tìm thấy notepad.');
    const note = await notepad.getRaw(slug);
    if (!note) return res.status(404).type('text/plain').send('Không tìm thấy notepad.');
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('text/plain; charset=utf-8').send(String(note.content || ''));
}));

router.get('/api/notepad', requireAuth, ah(async (req, res) => {
    res.json({ notes: await notepad.listMine(req.webUser) });
}));

router.get('/api/notepad/:slug', requireAuth, ah(async (req, res) => {
    const note = await notepad.getFull(String(req.params.slug || ''), req.webUser);
    if (!note) return res.status(404).json({ error: 'Không tìm thấy notepad.' });
    res.json({ note });
}));

router.post('/api/notepad', requireAuth, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const note = await notepad.createNote({
        title: body.title,
        content: body.content,
        customSlug: body.customSlug,
    }, req.webUser);
    hook('web:notepad:created', { slug: note.slug, custom: note.customSlug, userId: req.webUser.id });
    res.json({ ok: true, note });
}));

router.patch('/api/notepad/:slug', requireAuth, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const note = await notepad.updateNote({
        slug: String(req.params.slug || ''),
        title: body.title,
        content: body.content,
    }, req.webUser);
    res.json({ ok: true, note });
}));

router.delete('/api/notepad/:slug', requireAuth, ah(async (req, res) => {
    await notepad.deleteNote({ slug: String(req.params.slug || '') }, req.webUser);
    res.json({ ok: true });
}));

// ==================== AI API (OpenAI-compatible) ====================
// Gateway: /v1/models, /v1/chat/completions (Authorization: Bearer ask-...).
// Model ở client dạng "A/<model-id>"; router gỡ tiền tố "A/" và tìm provider sở hữu model.
// Admin thêm provider: name + base url (OpenAI-compatible) + apikey; model tự fetch từ /models.
// Phí: 1000 xu / 2.000.000 token. Lỗi gateway trả dạng dễ hiểu, không lộ lỗi gốc provider.
const ai = require('./ai-router');

// CORS mở cho /v1/* (Bearer ask-*, không dùng cookie)
router.use('/v1', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'authorization, content-type');
    res.set('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
});

router.get('/v1/models', ah(ai.v1Models));
router.post('/v1/chat/completions', ah(ai.chatCompletions));

/** 400 với thông điệp tiếng Việt cho lỗi nhập liệu của admin AI. */
function aiBadRequest(res, err) {
    return res.status(400).json({ error: (err && err.message) || 'Dữ liệu không hợp lệ.' });
}

// ---- User: tổng quan + API keys ----
router.get('/api/ai/overview', requireAuth, ah(async (req, res) => {
    const [keys, usage] = await Promise.all([
        ai.listUserKeys(req.webUser),
        ai.getUsage(ai.balanceKey(req.webUser)),
    ]);
    res.json({
        baseUrl: `${req.protocol}://${req.get('host')}/v1`,
        pricing: { coinsPer2MTokens: 1000 },
        maxKeys: ai.MAX_KEYS_PER_USER,
        keys: keys.map(k => ({ id: k.id, name: k.name, prefix: k.prefix, last4: k.last4, createdAt: k.createdAt })),
        usage,
    });
}));

router.get('/api/ai/models', requireAuth, ah(async (req, res) => {
    res.json({ models: await ai.aggregatedModels() });
}));

router.post('/api/ai/keys', requireAuth, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        const created = await ai.createUserKey(req.webUser, body.name);
        res.json({ ok: true, key: created });
    } catch (err) {
        aiBadRequest(res, err);
    }
}));

router.delete('/api/ai/keys/:id', requireAuth, ah(async (req, res) => {
    try {
        await ai.deleteUserKey(req.webUser, req.params.id);
        res.json({ ok: true });
    } catch (err) {
        aiBadRequest(res, err);
    }
}));

// ---- Admin: quản trị provider ----
router.get('/api/admin/ai/providers', requireAdmin, ah(async (req, res) => {
    const providers = await ai.listProviders();
    res.json({ providers: providers.map(p => ai.maskProvider(p)) });
}));

router.post('/api/admin/ai/providers', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        const created = await ai.createProvider({ name: body.name, baseUrl: body.baseUrl, apiKey: body.apiKey });
        res.json({ ok: true, ...created });
    } catch (err) {
        aiBadRequest(res, err);
    }
}));

router.patch('/api/admin/ai/providers/:id', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        const provider = await ai.updateProvider(req.params.id, body);
        if (!provider) return res.status(404).json({ error: 'Không tìm thấy provider.' });
        res.json({ ok: true, provider });
    } catch (err) {
        aiBadRequest(res, err);
    }
}));

router.delete('/api/admin/ai/providers/:id', requireAdmin, ah(async (req, res) => {
    await ai.deleteProviderById(req.params.id);
    res.json({ ok: true });
}));

router.post('/api/admin/ai/providers/:id/refresh', requireAdmin, ah(async (req, res) => {
    const out = await ai.refetchProviderModels(req.params.id);
    if (out.ok === false) return res.status(404).json({ error: 'Không tìm thấy provider.' });
    res.json({ ok: true, provider: out.provider, fetchError: out.fetchError });
}));

router.post('/api/admin/ai/providers/:id/models', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        const provider = await ai.addManualModel(req.params.id, body.modelId);
        if (!provider) return res.status(404).json({ error: 'Không tìm thấy provider.' });
        res.json({ ok: true, provider });
    } catch (err) {
        aiBadRequest(res, err);
    }
}));

router.post('/api/admin/ai/providers/:id/models/hide', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const provider = await ai.hideProviderModel(req.params.id, body.modelId);
    if (!provider) return res.status(404).json({ error: 'Không tìm thấy provider.' });
    res.json({ ok: true, provider });
}));

router.post('/api/admin/ai/providers/:id/models/show', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const provider = await ai.showProviderModel(req.params.id, body.modelId);
    if (!provider) return res.status(404).json({ error: 'Không tìm thấy provider.' });
    res.json({ ok: true, provider });
}));

// ==================== PUSH (FCM) ====================
// Token đăng ký qua web/app; backend tự ký service account qua JWT RS256.
// KHÔNG trả service account cho client — chỉ hiện projectId/clientEmail cho admin.
const push = require('./push');

router.post('/api/push/register', requireAuth, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        await push.registerToken({
            token: body.token,
            userId: String(req.webUser.id),
            ownerKey: balanceKey(req.webUser),
            platform: body.platform || 'android',
        });
        res.json({ ok: true });
    } catch (err) {
        res.status(400).json({ error: err.message || 'Token không hợp lệ.' });
    }
}));

router.post('/api/push/unregister', requireAuth, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const token = String(body.token || '').trim();
    if (token) {
        // Chỉ owner của token được gỡ (chống gỡ token người khác).
        const raw = await db.getKv('fcm:token:' + token).catch(() => null);
        let rec = null;
        try { rec = raw ? JSON.parse(raw) : null; } catch (e) { rec = null; }
        const ownerId = req.webUser && req.webUser.id;
        if (rec && rec.userId && ownerId && String(rec.userId) !== String(ownerId)) {
            return res.status(403).json({ error: 'Không thể gỡ thiết bị của người khác.' });
        }
        await push.unregisterToken(token).catch(() => {});
    }
    res.json({ ok: true });
}));

router.get('/api/admin/push', requireAdmin, ah(async (req, res) => {
    const sa = await push.getServiceAccount();
    const rows = await db.listKv('fcm:token:').catch(() => []);
    res.json({
        configured: !!sa,
        projectId: sa ? sa.projectId : null,
        clientEmail: sa ? sa.clientEmail : null,
        totalTokens: (rows || []).length,
    });
}));

router.post('/api/admin/push/service-account', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const raw = body.json || body.serviceAccount || body.service_account;
    let parsed = raw;
    if (typeof raw === 'string') { try { parsed = JSON.parse(raw); } catch (e) { return res.status(400).json({ error: 'Service account không phải JSON hợp lệ.' }); } }
    try {
        const out = await push.saveServiceAccount(parsed);
        res.json({ ok: true, projectId: out.projectId, clientEmail: out.clientEmail });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
}));

router.delete('/api/admin/push/service-account', requireAdmin, ah(async (req, res) => {
    await push.clearServiceAccount();
    res.json({ ok: true });
}));

router.post('/api/admin/push/test', requireAdmin, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const token = String(body.token || '').trim();
    if (!token) return res.status(400).json({ error: 'Thiếu token.' });
    try {
        const out = await push.sendTest(token, { title: body.title, body: body.body, url: body.url });
        if (out.ok) return res.json({ ok: true, sent: true });
        return res.status(502).json({ error: 'Gửi thử thất bại (có thể token đã hết hạn).', invalid: !!out.invalid });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
}));

// Advertisers trả 1000 Vcoin cho mỗi user hoàn thành traffic.
const ADVERTISERS_VCOIN_PER_USER = 1000;

// ==================== PUBLISHER: LINK RÚT GỌN ====================
/** Base URL công khai để dựng link /p/<code>. */
function publisherBase(req) {
    return (process.env.RENDER_DOMAIN || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

/** POST /api/publisher/links: tạo link rút gọn mới (link gốc + tên tuỳ chọn). */
router.post('/api/publisher/links', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let link;
    try {
        link = await publisher.createLink({
            userKey: key,
            targetUrl: body.targetUrl || body.target_url || body.url,
            title: body.title || body.ten,
            base: publisherBase(req),
        });
    } catch (e) {
        if (e.status) return res.status(e.status).json({ error: e.message });
        console.error('[publisher] tạo link lỗi:', e.message);
        return res.status(500).json({ error: 'Không tạo được link, thử lại.' });
    }
    hook('web:publisher:create', { userKey: key, code: link.code, targetUrl: link.targetUrl, title: link.title });
    res.json({ ok: true, link });
}));

/** GET /api/publisher/links: danh sách link rút gọn của publisher + thống kê. */
router.get('/api/publisher/links', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const data = await publisher.listLinks({ userKey: key, base: publisherBase(req) });
    res.json({ ok: true, ...data });
}));

/** DELETE /api/publisher/links/:id: xoá link của chính mình. */
router.delete('/api/publisher/links/:id', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const row = await publisher.deleteLink({ id: req.params.id, userKey: key });
    if (!row) return res.status(404).json({ error: 'Không tìm thấy link.' });
    hook('web:publisher:delete', { userKey: key, code: row.code });
    res.json({ ok: true });
}));

/** POST /api/publisher/visit: khách bấm "Vượt link" trên trang /p/:code (công khai). */
router.post('/api/publisher/visit', ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const code = String(body.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Thiếu mã link.' });
    // Chống spam bơm lượt: giới hạn theo IP + mã link.
    const ip = String(req.ip || 'unknown');
    if (!rateLimit(`publisher-visit:${ip}:${code}`, 20, 60 * 1000)) {
        return res.status(429).json({ error: 'Thao tác quá nhanh, thử lại sau ít phút.' });
    }
    const row = await publisher.visit(code);
    if (!row) return res.status(404).json({ error: 'Link không tồn tại hoặc đã bị xoá.' });
    const clicks = Number(row.clicks) || 0;
    hook('web:publisher:visit', { code: row.code, targetUrl: row.target_url, clicks });
    res.json({ ok: true, targetUrl: row.target_url, clicks });
}));

/** POST /api/publisher/check: kiểm tra 1 link publisher theo mã code (hoặc URL /p/...). */
router.post('/api/publisher/check', requireAuth, ah(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const raw = String(body.sid || body.code || '').trim();
    if (!raw) return res.status(400).json({ error: 'Thiếu mã link (sid/code).' });
    const result = await publisher.check(raw, publisherBase(req));
    res.json(result);
}));

/** POST /api/advertisers/create: advertisers tạo task quảng cáo (ảnh + link) có giới hạn user, trả 1000 Vcoin/user. */
router.post('/api/advertisers/create', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const targetUrl = String(body.targetUrl || body.target_url || body.url || '').trim();
    const imageUrl = String(body.imageUrl || body.image_url || body.image || '').trim();
    if (!/^https?:\/\//i.test(targetUrl)) return res.status(400).json({ error: 'targetUrl phải là link http(s).' });
    if (imageUrl && !/^https?:\/\//i.test(imageUrl)) return res.status(400).json({ error: 'imageUrl phải là link http(s).' });

    const rawLimit = body.userLimit != null ? body.userLimit : body.user_limit;
    const rawTtl = body.ttlDays != null ? body.ttlDays : body.ttl_days;
    // 0 = không giới hạn số user; 0 ngày = không hết hạn (task chạy đến khi xong).
    const userLimit = Math.min(10000, Math.max(0, Math.floor(Number(rawLimit)) || 0));
    const ttlDays = Math.min(15, Math.max(0, Math.floor(Number(rawTtl)) || 0));

    const cost = userLimit > 0 ? ADVERTISERS_VCOIN_PER_USER * userLimit : 0;
    const debit = await db.tryDebitVcoin(key, cost);
    if (!debit.ok) {
        return res.status(400).json({ error: `Không đủ Vcoin (cần ${cost} Vcoin${userLimit > 0 ? ` = ${userLimit} user × ${ADVERTISERS_VCOIN_PER_USER}` : ''}). Số dư: ${debit.vcoin} Vcoin.` });
    }

    const expiresAt = ttlDays > 0 ? new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000) : null;
    const sid = crypto.randomBytes(16).toString('hex');
    try {
        await db.createAdvertisersTask({
            id: sid, user_key: key, target_url: targetUrl, image_url: imageUrl,
            user_limit: userLimit, completed: 0, total_traffic: 0,
            expires_at: expiresAt ? expiresAt.toISOString() : null,
        });
    } catch (e) {
        await db.updateVcoin(key, cost).catch(() => {});
        throw e;
    }

    const base = (process.env.RENDER_DOMAIN || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const finalUrl = `${base}/redeem/advertisers?sid=${sid}`;
    res.json({ ok: true, sid, finalUrl, expiresAt: expiresAt ? expiresAt.toISOString() : null, userLimit, ttlDays, cost, vcoin: debit.vcoin });
}));

/** GET /api/advertisers/dash: bảng điều khiển nhiệm vụ quảng cáo của advertiser. */
router.get('/api/advertisers/dash', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    const rows = await db.listAdvertisersTasks({ user_key: key }, 100);
    const now = Date.now();
    const tasks = rows
        .filter(row => !row.expires_at || Date.parse(row.expires_at) > now)
        .map(row => ({
            id: row.id, sid: row.id, targetUrl: row.target_url, imageUrl: row.image_url || '',
            userLimit: row.user_limit, completed: row.completed || 0, totalTraffic: row.total_traffic || 0,
            expiresAt: row.expires_at, createdAt: row.created_at,
        }));
    res.json({
        tasks,
        counts: {
            total: rows.length,
            active: tasks.length,
            expired: rows.length - tasks.length,
        },
        serverTime: new Date().toISOString(),
    });
}));

// Nhiệm vụ tạo Gmail — gửi bài, chờ admin duyệt thủ công.
router.post('/api/tasks/gmail', requireAuth, ah(async (req, res) => {
    const key = balanceKey(req.webUser);
    if (busyUsers.has(`gmail:${key}`)) return res.status(409).json({ error: 'Bạn đang gửi Gmail, thử lại sau giây lát.' });
    busyUsers.add(`gmail:${key}`);
    try {
        const task = await gmailTasks.submit(req.webUser, req.body.account);
        hook('web:gmail:submit', { userKey: key, email: task.email });
        res.json({ ok: true, task, reward: gmailTasks.reward(), message: 'Đã gửi Gmail, chờ admin duyệt.' });
    } finally {
        busyUsers.delete(`gmail:${key}`);
    }
}));

// ==================== BẢNG XẾP HẠNG ====================
async function decorate(rows, valueKey) {
    const keys = rows.map(r => String(r.user_id));
    const discordIds = keys.filter(k => !k.startsWith('web_'));
    const webIds = keys.filter(k => k.startsWith('web_')).map(k => k.slice(4));
    const [byDiscord, byId] = await Promise.all([
        db.getWebUsersByDiscordIds(discordIds),
        db.getWebUsersByIds(webIds),
    ]);
    const map = new Map();
    byDiscord.forEach(u => map.set(String(u.discord_id), u.username));
    byId.forEach(u => map.set(`web_${u.id}`, u.username));

    // Ưu tiên tên đã lưu từ bot (có thể chứa ký tự đặc biệt), rồi đến Discord API.
    // Không dùng usernameHasLetter ở đây — tên lạ vẫn phải hiển thị.
    const kvNames = await Promise.all(discordIds.map(id => discordNameFromKv(id)));
    kvNames.forEach((name, i) => { if (name) map.set(discordIds[i], name); });

    const unresolved = discordIds.filter(id => !map.has(id));
    if (unresolved.length) {
        const names = await Promise.all(unresolved.map(id => discordUsername(id)));
        names.forEach((name, i) => {
            if (name && String(name).trim()) map.set(unresolved[i], String(name));
            else map.set(unresolved[i], `Discord ${unresolved[i]}`);
        });
    }

    const adminFlags = await Promise.all(rows.map(async r => {
        const key = String(r.user_id);
        const discordId = key.startsWith('web_')
            ? (byId.find(u => `web_${u.id}` === key) || {}).discord_id
            : key;
        return discordId ? isDiscordAdmin(discordId) : false;
    }));
    const rowsOut = await Promise.all(rows.map(async (r, i) => {
        const rowKey = String(r.user_id);
        const owner = rowKey.startsWith('web_')
            ? byId.find(u => `web_${u.id}` === rowKey)
            : byDiscord.find(u => String(u.discord_id) === rowKey);
        return {
            rank: i + 1,
            userId: rowKey,
            display: map.get(rowKey) || (rowKey.startsWith('web_') ? 'Người dùng web' : `Discord ${r.user_id}`),
            value: Number(r[valueKey]) || 0,
            isAdmin: !!adminFlags[i],
            badge: owner ? await badges.badgeFor(owner) : null,
        };
    }));
    return rowsOut;
}

router.get('/api/leaderboard/coins', requireAuth, ah(async (req, res) => {
    const top = await db.getTopCoins(10);
    res.json({ leaderboard: await decorate(top, 'balance') });
}));

/** BXH số dư ACOIN (1 ACOIN = exchangeRate coin, khác BXH coin). */
router.get('/api/leaderboard/acoin', requireAuth, ah(async (req, res) => {
    const top = await db.getTopAcoin(10);
    res.json({ leaderboard: await decorate(top, 'balance') });
}));

/** BXH tuần chỉ nhận user có >=5 link trong kỳ. */
function weeklyQualified(rows) {
    const min = weekly.MIN_WEEKLY_LINKS || 5;
    return (rows || []).filter(row => Number(row.count) >= min);
}

router.get('/api/leaderboard/links', requireAuth, ah(async (req, res) => {
    const period = await weekly.getLinkPeriod();
    const top = weeklyQualified(await weekly.mergedLeaderboard(period, 100));
    res.json({ leaderboard: await decorate(top.slice(0, 10), 'count'), period, rewards: await weekly.getRewards() });
}));

// Bảng vượt link 7 ngày (có thưởng, reset sau mỗi kỳ thanh toán)
router.get('/api/leaderboard/links/week', requireAuth, ah(async (req, res) => {
    const period = await weekly.getLinkPeriod();
    const top = weeklyQualified(await weekly.mergedLeaderboard(period, 100));
    res.json({ leaderboard: await decorate(top.slice(0, 10), 'count'), period, rewards: await weekly.getRewards() });
}));

// Bảng vượt link tổng (không có thưởng)
router.get('/api/leaderboard/links/all', requireAuth, ah(async (req, res) => {
    const top = await db.getAllTimeLinkLeaderboard(10);
    res.json({ leaderboard: await decorate(top, 'count'), rewards: null });
}));

/**
 * BXH Gmail theo TUẦN: số mail đã duyệt trong kỳ hiện tại.
 * Top 1 đủ điều kiện (>= 3 link + >= 2 mail trong tuần) nhận thưởng riêng cuối tuần.
 */
router.get('/api/leaderboard/gmail', requireAuth, ah(async (req, res) => {
    const period = await weekly.getLinkPeriod();
    const top = await gmailTasks.weeklyLeaderboard(period);
    res.json({
        leaderboard: await decorate(top, 'count'),
        reward: gmailTasks.reward(),
        period,
        weeklyReward: gmailTasks.WEEKLY_TOP_REWARD,
        minLinks: gmailTasks.WEEKLY_MIN_LINKS,
        minMails: gmailTasks.WEEKLY_MIN_MAILS,
        rewards: null,
    });
}));

/** BXH tổng tiền nạp, tách bank (card2k_deposits) và card (card2k_orders). */
router.get('/api/leaderboard/topup', requireAuth, ah(async (req, res) => {
    const method = String(req.query.method || 'card').toLowerCase() === 'bank' ? 'bank' : 'card';
    const top = await db.getTopTopups(method, 10);
    res.json({ leaderboard: await decorate(top, 'value'), method });
}));

// ==================== ADMIN ====================
/** Gộp đơn mua shop hệ thống + đơn User Shop để admin thấy đủ lịch sử bán hàng. */
async function allAdminPurchases(limit = 200) {
    const [shopPurchases, marketOrders] = await Promise.all([
        db.getAllPurchases(limit).catch(() => []),
        db.listOrders({}, limit).catch(() => []),
    ]);
    const merged = [
        ...shopPurchases.map(p => ({
            id: p.id,
            item_name: p.item_name,
            quantity: Number(p.quantity) || 0,
            total_price: Number(p.total_price) || 0,
            accounts: String(p.accounts || ''),
            created_at: p.created_at,
            source: 'shop',
        })),
        ...marketOrders.map(o => ({
            id: o.id,
            item_name: o.item_name || 'Marketplace order',
            quantity: Number(o.quantity) || 1,
            total_price: Number(o.total) || 0,
            accounts: String(o.accounts || ''),
            created_at: o.created_at,
            source: 'marketplace',
        })),
    ];
    return merged.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))).slice(0, limit);
}

router.get('/api/admin/overview', requireAdmin, ah(async (req, res) => {
    const [users, items, purchases, payouts] = await Promise.all([
        db.listWebUsers(1000),
        db.getShopItems(false),
        allAdminPurchases(200),
        db.getPayouts(20),
    ]);
    const revenue = purchases.reduce((s, p) => s + (Number(p.total_price) || 0), 0);
    const coinsMap = await db.getCoinsMap(new Set(users.map(balanceKey)));
    const totalCoins = [...coinsMap.values()].reduce((s, c) => s + (Number(c) || 0), 0);
    res.json({
        stats: {
            users: users.length,
            linked: users.filter(u => u.discord_id).length,
            items: items.filter(i => i.active !== false).length,
            purchases: purchases.length,
            revenue,
            totalCoins,
            gistEnabled: shop.useGist(),
        },
        recentPurchases: purchases.slice(0, 10).map(p => ({
            itemName: p.item_name, quantity: Number(p.quantity), totalPrice: Number(p.total_price), createdAt: p.created_at,
        })),
        payouts: payouts.map(p => ({ period: p.period, total: Number(p.total), createdAt: p.created_at, details: JSON.parse(p.details || '[]') })),
    });
}));

router.get('/api/admin/items', requireAdmin, ah(async (req, res) => {
    // Admin chỉ quản lý hàng hệ thống ở bảng chính; hàng của user-shop tách riêng
    // để không lẫn vào danh sách tạo từ admin.
    await ensureTokenShopItems();
    const [allItems, shops] = await Promise.all([db.getShopItems(false), db.listShops()]);
    if (!allItems.some(meowsShop.isApiItem)) {
        const created = await meowsShop.ensureItem().catch(() => null);
        if (created) allItems.push(created);
    }
    const shopNames = new Map(shops.map(s => [String(s.id), s.name]));
    const reconciled = await shop.reconcileStocks(allItems);
    const system = await Promise.all(reconciled.filter(i => !i.shop_id).map(i => meowsShop.withLiveStock(i)));
    const userItems = reconciled.filter(i => !!i.shop_id).map(i => ({
        ...publicItem(i),
        shopId: String(i.shop_id),
        shopName: shopNames.get(String(i.shop_id)) || '',
        ownerId: i.created_by ? String(i.created_by) : '',
    }));
    res.json({
        items: system.map(publicItem),
        userItems,
        shops: shops.map(s => ({ id: String(s.id), name: s.name })),
    });
}));

router.post('/api/admin/items', requireAdmin, ah(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const { currency, price } = marketplace.parsePrice(req.body.priceText != null ? req.body.priceText : req.body.price);
    const logoUrl = String(req.body.logoUrl || '').trim();
    const category = ['shop', 'device'].includes(req.body.category) ? req.body.category : 'shop';
    const accounts = String(req.body.accounts || '');

    if (name.length < 2) return res.status(400).json({ error: 'Tên sản phẩm tối thiểu 2 ký tự.' });
    if (price < 1) return res.status(400).json({ error: 'Giá phải lớn hơn 0.' });
    if (logoUrl && !validHttpUrl(logoUrl)) return res.status(400).json({ error: 'Logo phải là link http(s).' });

    const itemId = randomId();
    const stockInfo = await shop.createStock(name, accounts, itemId);
    const item = await db.createShopItem({
        id: itemId,
        name,
        description,
        price,
        currency,
        price_value: price,
        logo_url: logoUrl,
        category,
        created_by: req.webUser.id,
        ...stockInfo,
    });
    res.json({ ok: true, item: publicItem(item) });
}));

router.post('/api/admin/items/:id/stock', requireAdmin, ah(async (req, res) => {
    let item = await db.getShopItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
    item = await shop.reconcileStock(item);
    if (meowsShop.isApiItem(item)) {
        return res.status(400).json({ error: 'Hàng API tự lấy tồn kho, không nhập tay được. Chỉ cần lưu cookie.' });
    }
    const accounts = String(req.body.accounts || '');
    const info = await shop.addStock(item, accounts);
    const updated = await db.updateShopItem(item.id, info);
    res.json({ ok: true, item: publicItem(updated) });
}));

router.patch('/api/admin/items/:id', requireAdmin, ah(async (req, res) => {
    const item = await db.getShopItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
    const patch = {};
    if (req.body.name !== undefined) patch.name = String(req.body.name).trim();
    if (req.body.description !== undefined) patch.description = String(req.body.description).trim();
    if (req.body.price !== undefined || req.body.priceText !== undefined) {
        const { currency, price } = marketplace.parsePrice(req.body.priceText != null ? req.body.priceText : req.body.price);
        if (price < 1) return res.status(400).json({ error: 'Giá phải lớn hơn 0.' });
        patch.price = price;
        patch.price_value = price;
        patch.currency = currency;
    }
    if (req.body.logoUrl !== undefined) {
        const logoUrl = String(req.body.logoUrl).trim();
        if (logoUrl && !validHttpUrl(logoUrl)) return res.status(400).json({ error: 'Logo phải là link http(s).' });
        patch.logo_url = logoUrl;
    }
    if (req.body.category !== undefined) patch.category = ['shop', 'device'].includes(req.body.category) ? req.body.category : 'shop';
    if (req.body.active !== undefined) patch.active = Boolean(req.body.active);
    const updated = await db.updateShopItem(item.id, patch);
    res.json({ ok: true, item: publicItem(updated) });
}));

router.delete('/api/admin/items/:id', requireAdmin, ah(async (req, res) => {
    if (meowsShop.isApiItemId(req.params.id)) {
        return res.status(400).json({ error: 'Hàng API Meows là hàng hệ thống, chỉ có thể tắt bán (active=false).' });
    }
    await shop.deleteStock(req.params.id);
    await db.deleteShopItem(req.params.id);
    res.json({ ok: true });
}));

router.get('/api/admin/users', requireAdmin, ah(async (req, res) => {
    // Lọc trước khi đọc số dư từng user (tránh N+1 không cần thiết khi tìm kiếm).
    const users = userSearch.filterUserRows(await db.listWebUsers(1000), req.query.q || '');
    // Batch lookup thay vì N+1 tuần tự: mỗi user đọc song song 3 nguồn.
    // Filter đã chạy ở DB (searchWebUsers) và giới hạn 300 dòng để không quá tải.
    const rows = users.slice(0, 300);
    // Giới hạn có chủ đích: chỉ gắn huy hiệu admin env (rẻ, không quét bảng nạp).
    // Danh sách này tới 300 user/trang; badgeFor từng user sẽ quét card2k_orders +
    // card2k_deposits (N+1 rất nặng) nên topup/top1 KHÔNG tính ở đây. Huy hiệu đầy
    // đủ vẫn có ở BXH, shop, review, chat, khiếu nại, topup orders, seller list.
    const envAdmins = new Set(badges.envAdminIds().map(String));
    const out = await Promise.all(rows.map(async u => {
        const rowKey = balanceKey(u);
        const [balance, acoin, isAdmin] = await Promise.all([
            db.getCoins(rowKey).catch(() => 0),
            db.getAcoin(rowKey).catch(() => 0),
            isDiscordAdmin(u.discord_id).catch(() => false),
        ]);
        return {
            id: u.id,
            username: u.username,
            discordId: u.discord_id || null,
            balance,
            acoin,
            isAdmin,
            badge: u.discord_id && envAdmins.has(String(u.discord_id)) ? badges.pickBadge({ isEnvAdmin: true }) : null,
            createdAt: u.created_at,
        };
    }));
    res.json({ users: out });
}));

router.post('/api/admin/coins', requireAdmin, ah(async (req, res) => {
    const action = String(req.body.action || 'cong');
    const currency = String(req.body.currency || 'coin').toLowerCase();
    const amount = toInt(req.body.amount, 0);
    const target = String(req.body.target || '').trim();
    if (!['set', 'cong', 'tru'].includes(action)) return res.status(400).json({ error: 'Hành động không hợp lệ.' });
    if (!['coin', 'acoin'].includes(currency)) return res.status(400).json({ error: 'Loại tiền không hợp lệ.' });
    if (action !== 'set' && amount < 1) return res.status(400).json({ error: `Số ${currency === 'acoin' ? 'ACOIN' : 'coin'} phải > 0.` });

    let key;
    if (/^\d{15,25}$/.test(target)) key = target;
    else {
        const u = await db.getWebUserByUsername(target);
        if (!u) return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
        key = balanceKey(u);
    }
    const read = currency === 'acoin' ? db.getAcoin : db.getCoins;
    const write = currency === 'acoin' ? db.updateAcoin : db.updateCoins;
    const current = await read(key);
    let delta;
    if (action === 'set') delta = amount - current;
    else if (action === 'cong') delta = amount;
    else delta = -Math.min(amount, current);
    if (delta !== 0) await write(key, delta);
    // Đọc lại từ nguồn dữ liệu để số trả về (dùng để hiển thị/toast) khớp số đã lưu.
    const newBalance = await read(key);
    res.json({ ok: true, currency, current, newBalance });
}));

// ==================== ADMIN: NHIỆM VỤ GMAIL ====================
router.get('/api/admin/gmail', requireAdmin, ah(async (req, res) => {
    const tasks = await gmailTasks.listAdmin();
    const reconcile = await gmailTasks.reconcileAll();
    res.json({
        tasks,
        reconcile,
        reward: gmailTasks.reward(),
        password: gmailTasks.PASSWORD,
        pending: tasks.filter(t => t.status === 'pending').length,
        approved: tasks.filter(t => t.status === 'approved').length,
        rejected: tasks.filter(t => t.status === 'rejected').length,
    });
}));

router.post('/api/admin/gmail/:id/approve', requireAdmin, ah(async (req, res) => {
    const task = await gmailTasks.approve(req.params.id, req.webUser.discord_id || req.webUser.id);
    hook('web:gmail:approve', { email: task.email, userKey: task.userKey, reward: task.reward });
    res.json({ ok: true, task });
}));

router.post('/api/admin/gmail/:id/reject', requireAdmin, ah(async (req, res) => {
    const task = await gmailTasks.reject(req.params.id, req.webUser.discord_id || req.webUser.id, req.body.reason);
    hook('web:gmail:reject', { email: task.email, userKey: task.userKey, reason: task.rejectReason });
    res.json({ ok: true, task });
}));

router.post('/api/admin/gmail/:id/pin', requireAdmin, ah(async (req, res) => {
    const pinned = Boolean(req.body.pinned);
    const task = await gmailTasks.setPinned(req.params.id, pinned);
    res.json({ ok: true, task });
}));

router.get('/api/admin/purchases', requireAdmin, ah(async (req, res) => {
    const purchases = await allAdminPurchases(200);
    res.json({
        purchases: purchases.map(p => ({
            id: p.id,
            itemName: p.item_name,
            quantity: Number(p.quantity),
            totalPrice: Number(p.total_price),
            accounts: String(p.accounts || '').split('\n').filter(Boolean),
            createdAt: p.created_at,
            source: p.source,
        })),
    });
}));

router.get('/api/admin/payouts', requireAdmin, ah(async (req, res) => {
    const payouts = await db.getPayouts(50);
    res.json({ payouts: payouts.map(p => ({ period: p.period, total: Number(p.total), createdAt: p.created_at, details: JSON.parse(p.details || '[]') })) });
}));

router.post('/api/admin/payout', requireAdmin, ah(async (req, res) => {
    // Thưởng Gmail tuần chạy trước (cùng kỳ với thưởng link), lỗi Gmail không chặn thưởng link.
    let gmailResult = null;
    try { gmailResult = await gmailTasks.runWeeklyGmailPayout({ force: true }); }
    catch (e) { gmailResult = { error: e.message }; }
    const result = await weekly.runWeeklyPayout({ force: true });
    hook('web:admin:payout', { by: req.webUser.id, result, gmailResult });
    res.json({ ok: true, result, gmailResult });
}));

// Admin chỉnh mức thưởng tuần (lưu KV, có hiệu lực kỳ trả thưởng sau).
router.get('/api/admin/weekly-rewards', requireAdmin, ah(async (req, res) => {
    res.json({
        rewards: await weekly.getRewards(),
        defaults: weekly.DEFAULT_REWARDS,
        minLinks: weekly.MIN_WEEKLY_LINKS,
    });
}));

router.post('/api/admin/weekly-rewards', requireAdmin, ah(async (req, res) => {
    let rewards;
    try { rewards = await weekly.setRewards(req.body.rewards); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    hook('web:admin:weekly-rewards', { by: req.webUser.id, rewards });
    res.json({ ok: true, rewards, defaults: weekly.DEFAULT_REWARDS });
}));

router.delete('/api/admin/weekly-rewards', requireAdmin, ah(async (req, res) => {
    const rewards = await weekly.resetRewards();
    res.json({ ok: true, rewards, defaults: weekly.DEFAULT_REWARDS });
}));

// ==================== ADMIN: GIAO DIỆN ====================
router.get('/api/admin/background', requireAdmin, ah(async (req, res) => {
    res.json({
        url: (await db.getKv('admin_background_url')) || DEFAULT_BACKGROUND_URL,
        defaultUrl: DEFAULT_BACKGROUND_URL,
    });
}));

router.post('/api/admin/background', requireAdmin, ah(async (req, res) => {
    const url = String(req.body.url || '').trim();
    if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'URL ảnh phải bắt đầu bằng http:// hoặc https://' });
    await db.setKv('admin_background_url', url);
    hook('web:admin:background', { url, by: req.webUser.id });
    res.json({ ok: true, url: url || DEFAULT_BACKGROUND_URL });
}));

router.delete('/api/admin/background', requireAdmin, ah(async (req, res) => {
    await db.setKv('admin_background_url', '');
    res.json({ ok: true, url: DEFAULT_BACKGROUND_URL });
}));

// Link nút YouTube / Discord trên dashboard (admin đổi, mọi user thấy ngay).
router.get('/api/admin/social-links', requireAdmin, ah(async (req, res) => {
    res.json({
        youtubeUrl: (await db.getKv('youtube_url')) || DEFAULT_YOUTUBE_URL,
        discordUrl: (await db.getKv('discord_url')) || DEFAULT_DISCORD_URL,
        defaultYoutubeUrl: DEFAULT_YOUTUBE_URL,
        defaultDiscordUrl: DEFAULT_DISCORD_URL,
    });
}));

router.post('/api/admin/social-links', requireAdmin, ah(async (req, res) => {
    const youtubeUrl = String(req.body.youtubeUrl || '').trim();
    const discordUrl = String(req.body.discordUrl || '').trim();
    const valid = value => !value || /^https?:\/\//i.test(value);
    if (!valid(youtubeUrl) || !valid(discordUrl)) {
        return res.status(400).json({ error: 'Link phải bắt đầu bằng http:// hoặc https://' });
    }
    await db.setKv('youtube_url', youtubeUrl);
    await db.setKv('discord_url', discordUrl);
    const result = {
        youtubeUrl: youtubeUrl || DEFAULT_YOUTUBE_URL,
        discordUrl: discordUrl || DEFAULT_DISCORD_URL,
    };
    hook('web:admin:social-links', { ...result, by: req.webUser.id });
    res.json({ ok: true, ...result });
}));

router.delete('/api/admin/social-links', requireAdmin, ah(async (req, res) => {
    await db.setKv('youtube_url', '');
    await db.setKv('discord_url', '');
    res.json({ ok: true, youtubeUrl: DEFAULT_YOUTUBE_URL, discordUrl: DEFAULT_DISCORD_URL });
}));

// ==================== NOTIFICATION (admin -> toàn server) ====================
/** Mọi user đã đăng nhập polling lấy thông báo đang hoạt động để hiện toast. */
router.get('/api/notification', requireAuth, ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const user = req.webUser;
    const notices = await notifications.listUserNotices([user.id, user.discord_id, balanceKey(user)]);
    res.json({ notification: await notifications.current(), notices });
}));

router.post('/api/admin/notification', requireAdmin, ah(async (req, res) => {
    let result;
    try {
        result = await notifications.publish({
            message: req.body && req.body.message,
            by: req.webUser && req.webUser.id,
        });
    } catch (e) {
        if (e.status) return res.status(e.status).json({ error: e.message });
        throw e;
    }
    hook('web:admin:notification', { id: result.notification.id, by: req.webUser.id, discord: result.discord.ok });
    res.json({ ok: true, ...result });
}));

router.delete('/api/admin/notification', requireAdmin, ah(async (req, res) => {
    await notifications.clear();
    hook('web:admin:notification-clear', { by: req.webUser.id });
    res.json({ ok: true });
}));

// ==================== ADMIN: MEOWS COOKIE ====================
router.get('/api/admin/meows/cookie', requireAdmin, ah(async (req, res) => {
    const cookie = await db.getKv(services.MEOWS_COOKIE_KEY);
    res.json({
        cookie: cookie || '',
        configured: Boolean(cookie),
        updatedAt: (await db.getKv('meows_cookie_updated_at')) || null,
        format: 'Cookie: <toàn bộ cookie của meows.vn>',
    });
}));

router.post('/api/admin/meows/cookie', requireAdmin, ah(async (req, res) => {
    const cookie = services.normalizeMeowsCookie(req.body.cookie);
    if (!cookie) return res.status(400).json({ error: 'Nhập cookie (có thể dán cả header Cookie: ...).' });
    await db.setKv(services.MEOWS_COOKIE_KEY, cookie);
    const updatedAt = new Date().toISOString();
    await db.setKv('meows_cookie_updated_at', updatedAt);
    hook('web:admin:cookie', { by: req.webUser.id, configured: true, updatedAt });
    res.json({ ok: true, cookie, configured: true, updatedAt });
}));

router.delete('/api/admin/meows/cookie', requireAdmin, ah(async (req, res) => {
    await db.setKv(services.MEOWS_COOKIE_KEY, '');
    await db.setKv('meows_cookie_updated_at', new Date().toISOString());
    hook('web:admin:cookie', { by: req.webUser.id, configured: false });
    res.json({ ok: true, configured: false });
}));

// ==================== ADMIN: HANAMI WEB COOKIE (CLOUD STATUS) ====================
// Dán cả header Cookie từ trình duyệt; backend tự tách session_token để gọi
// /api/devices/check_status_cloud mà không cần deploy lại.
router.get('/api/admin/hanami-web/cookie', requireAdmin, ah(async (req, res) => {
    const cookie = await services.getHanamiWebCookie();
    res.json({
        cookie,
        configured: Boolean(cookie),
        updatedAt: (await db.getKv('hanami_web_cookie_updated_at')) || null,
        format: 'session_token=<cookie>',
    });
}));

router.post('/api/admin/hanami-web/cookie', requireAdmin, ah(async (req, res) => {
    const cookie = services.normalizeHanamiWebCookie(req.body.cookie);
    if (!cookie) return res.status(400).json({ error: 'Nhập cookie Hanami Web (dán cả chuỗi cookie cũng được, hệ thống tự lấy session_token).' });
    await db.setKv(services.HANAMI_WEB_COOKIE_KEY, cookie);
    const updatedAt = new Date().toISOString();
    await db.setKv('hanami_web_cookie_updated_at', updatedAt);
    hook('web:admin:hanami-web:cookie', { by: req.webUser.id, configured: true, updatedAt });
    res.json({ ok: true, cookie, configured: true, updatedAt });
}));

router.delete('/api/admin/hanami-web/cookie', requireAdmin, ah(async (req, res) => {
    await db.setKv(services.HANAMI_WEB_COOKIE_KEY, '');
    await db.setKv('hanami_web_cookie_updated_at', new Date().toISOString());
    hook('web:admin:hanami-web:cookie', { by: req.webUser.id, configured: false });
    res.json({ ok: true, configured: false });
}));

// ==================== ADMIN: API KEY 2KTRAFFIC ====================
// Key ưu tiên: lưu trong Admin → Dịch vụ nhanh → Cookies, fallback env 2K_KEY.
router.get('/api/admin/2ktraffic/key', requireAdmin, ah(async (req, res) => {
    await linkProviders.loadAdminKeys();
    const stored = String((await db.getKv(linkProviders.KTRAFFIC_KEY_KV)) || '');
    const envKey = String(process.env['2K_KEY'] || '');
    const key = stored || envKey;
    res.json({
        key,
        configured: !!key,
        source: stored ? 'admin' : (envKey ? 'env' : ''),
        updatedAt: (await db.getKv('2ktraffic_api_key_updated_at')) || null,
    });
}));

router.post('/api/admin/2ktraffic/key', requireAdmin, ah(async (req, res) => {
    const key = String(req.body.key || '').trim();
    if (!key) return res.status(400).json({ error: 'Nhập API key 2ktraffic.' });
    await db.setKv(linkProviders.KTRAFFIC_KEY_KV, key);
    linkProviders.setAdminKey(key);
    const updatedAt = new Date().toISOString();
    await db.setKv('2ktraffic_api_key_updated_at', updatedAt);
    hook('web:admin:twoktraffic:key', { by: req.webUser.id, configured: true, updatedAt });
    res.json({ ok: true, key, configured: true, source: 'admin', updatedAt });
}));

router.delete('/api/admin/2ktraffic/key', requireAdmin, ah(async (req, res) => {
    await db.setKv(linkProviders.KTRAFFIC_KEY_KV, '');
    await db.setKv('2ktraffic_api_key_updated_at', new Date().toISOString());
    await linkProviders.loadAdminKeys();
    const configured = linkProviders.ready('2ktraffic');
    hook('web:admin:twoktraffic:key', { by: req.webUser.id, configured });
    res.json({ ok: true, configured });
}));

// ==================== ADMIN: API KEY CTVM (CLAIM VMOS) ====================
// Key ưu tiên: lưu trong Admin → Cookie, fallback env CTVM_API_KEY.
router.get('/api/admin/ctvm/key', requireAdmin, ah(async (req, res) => {
    const stored = String((await db.getKv(services.CTVM_API_KEY_KV)) || '');
    const envKey = String(process.env.CTVM_API_KEY || '');
    const key = stored || envKey;
    res.json({
        key,
        configured: !!key,
        source: stored ? 'admin' : (envKey ? 'env' : ''),
        updatedAt: (await db.getKv('ctvm_api_key_updated_at')) || null,
    });
}));

router.post('/api/admin/ctvm/key', requireAdmin, ah(async (req, res) => {
    const key = String(req.body.key || '').trim();
    if (!key) return res.status(400).json({ error: 'Nhập API key CTVM.' });
    await db.setKv(services.CTVM_API_KEY_KV, key);
    const updatedAt = new Date().toISOString();
    await db.setKv('ctvm_api_key_updated_at', updatedAt);
    hook('web:admin:ctvm:key', { by: req.webUser.id, configured: true, updatedAt });
    res.json({ ok: true, key, configured: true, source: 'admin', updatedAt });
}));

router.delete('/api/admin/ctvm/key', requireAdmin, ah(async (req, res) => {
    await db.setKv(services.CTVM_API_KEY_KV, '');
    await db.setKv('ctvm_api_key_updated_at', new Date().toISOString());
    const configured = !!process.env.CTVM_API_KEY;
    hook('web:admin:ctvm:key', { by: req.webUser.id, configured });
    res.json({ ok: true, configured });
}));

// ==================== ADMIN: API KEY UG (UGPHONE) ====================
// Key ưu tiên: lưu trong Admin → Cookie, fallback env UG_API_KEY.
router.get('/api/admin/ug/key', requireAdmin, ah(async (req, res) => {
    const stored = String((await db.getKv(services.UG_API_KEY_KV)) || '');
    const envKey = String(process.env.UG_API_KEY || '');
    const key = stored || envKey;
    res.json({
        key,
        configured: !!key,
        source: stored ? 'admin' : (envKey ? 'env' : ''),
        updatedAt: (await db.getKv('ug_api_key_updated_at')) || null,
    });
}));

router.post('/api/admin/ug/key', requireAdmin, ah(async (req, res) => {
    const key = String(req.body.key || '').trim();
    if (!key) return res.status(400).json({ error: 'Nhập API key UG.' });
    await db.setKv(services.UG_API_KEY_KV, key);
    const updatedAt = new Date().toISOString();
    await db.setKv('ug_api_key_updated_at', updatedAt);
    hook('web:admin:ug:key', { by: req.webUser.id, configured: true, updatedAt });
    res.json({ ok: true, key, configured: true, source: 'admin', updatedAt });
}));

router.delete('/api/admin/ug/key', requireAdmin, ah(async (req, res) => {
    await db.setKv(services.UG_API_KEY_KV, '');
    await db.setKv('ug_api_key_updated_at', new Date().toISOString());
    const configured = !!process.env.UG_API_KEY;
    hook('web:admin:ug:key', { by: req.webUser.id, configured });
    res.json({ ok: true, configured });
}));

// ==================== ADMIN: TERMINAL ====================
// Chạy lệnh của bot/web (không phải shell). Dispatcher nằm ở server.js vì
// cần Discord client, DB và các helper admin; web chỉ chuyển lệnh.
router.post('/api/admin/terminal', requireAdmin, ah(async (req, res) => {
    const command = String(req.body.command || '').trim();
    if (!command) return res.status(400).json({ error: 'Nhập lệnh cần chạy.' });
    if (command.length > 500) return res.status(400).json({ error: 'Lệnh quá dài (tối đa 500 ký tự).' });
    if (!botControl || typeof botControl.runCommand !== 'function') {
        return res.status(503).json({ error: 'Bot chưa khởi động trong tiến trình này.' });
    }
    const result = await botControl.runCommand(command, req.webUser);
    hook('web:admin:terminal', { by: req.webUser.id, command: command.slice(0, 200), ok: result.ok !== false });
    res.json(result);
}));

// ==================== ADMIN: TÌM USER (PICKER NHẬP ID) ====================
/**
 * Tìm user web + thành viên Discord để chọn ID.
 * Cho admin thật hoặc bất kỳ role quản lý nào; chỉ hỗ trợ nhập liệu,
 * quyền thực thi vẫn do từng route tự kiểm tra.
 */
router.get('/api/admin/user-search', ah(async (req, res) => {
    if (!req.webUser) return res.status(401).json({ error: 'Bạn cần đăng nhập.' });
    if (!(await hasAnyAdminRole(req.webUser))) return res.status(403).json({ error: 'Bạn không có quyền tìm user.' });
    const raw = String(req.query.q || '').slice(0, 80).trim().replace(/^@+/, '');
    const candidates = [];

    let webRows = [];
    try { webRows = await db.searchWebUsers(raw, 20); }
    catch (e) { console.error('[user-search] DB lỗi:', e.message); }
    for (const user of webRows || []) {
        candidates.push({
            id: String(user.discord_id || user.id),
            kind: 'web',
            label: String(user.username || user.id),
            name: String(user.username || ''),
            display: String(user.discord_id || ''),
            webUserId: String(user.id),
            username: String(user.username || ''),
            discordId: String(user.discord_id || ''),
            recentAt: Date.parse(user.created_at) || 0,
        });
    }

    if (botControl && typeof botControl.searchMembers === 'function') {
        try {
            const members = await botControl.searchMembers(raw);
            for (const member of members || []) {
                candidates.push({
                    id: String(member.id),
                    kind: 'discord',
                    label: String(member.displayName || member.username || member.id),
                    name: String(member.username || ''),
                    display: String(member.displayName || ''),
                    webUserId: '',
                    username: String(member.username || ''),
                    discordId: String(member.id),
                    guild: String(member.guild || ''),
                    recentAt: 0,
                });
            }
        } catch (e) { console.error('[user-search] Discord lỗi:', e.message); }
    }

    // Gộp danh tính web + Discord của cùng 1 người (cùng Discord ID) trước khi xếp hạng.
    const merged = userSearch.mergeIdentities(candidates).map(item => {
        const parts = [];
        if (item.discordId) parts.push(`Discord: ${item.discordId}`);
        if (item.webUserId) parts.push(`Web: ${item.webUserId}${item.username ? ` (${item.username})` : ''}`);
        if (!item.webUserId && item.guild) parts.push(item.guild);
        return { ...item, sub: parts.join(' · ') };
    });
    const results = userSearch.rankCandidates(raw, merged, 20)
        .map(({ id, kind, label, sub, score, webUserId, username, discordId }) => ({ id, kind, label, sub, score, webUserId, username, discordId }));
    res.json({ results, q: raw });
}));

// ==================== ADMIN: TÀI KHOẢN ĐANG KHOÁ ====================
router.get('/api/admin/account-bans', requireAdmin, ah(async (req, res) => {
    res.json({ locks: await accountBans.listActive() });
}));

router.post('/api/admin/account-bans/:key/unlock', requireAdmin, ah(async (req, res) => {
    const key = String(req.params.key || '');
    const webUser = (await db.getWebUserById(key).catch(() => null))
        || (await db.getWebUserByDiscordId(key).catch(() => null))
        || null;
    const discordId = String((webUser && webUser.discord_id) || (/^\d{15,25}$/.test(key) ? key : ''));
    // Mở khoá MỌI key của cùng danh tính, không chỉ 1 key.
    const keys = [...new Set([key, webUser && webUser.id, discordId].filter(Boolean).map(String))];
    let removed = false;
    for (const item of keys) removed = (await accountBans.unlock(item)) || removed;

    // Unban Discord nếu có - lỗi Discord không làm hỏng việc mở khoá web.
    let discord = { skipped: true };
    if (discordId && botControl && typeof botControl.unbanMember === 'function') {
        try { discord = { ok: true, ...(await botControl.unbanMember(discordId)) }; }
        catch (e) { discord = { ok: false, error: String(e.message || e).slice(0, 200) }; }
    }
    hook('web:admin:account-unlock', { key, keys, removed, discord, by: req.webUser.id });
    res.json({ ok: true, removed, keys, discord });
}));

/**
 * Khoá tài khoản từ Admin → Users (giống /ban /tban):
 * body { id, permanent, duration, reason }. Khoá theo web user id + Discord id,
 * và ban Discord nếu bot ở guild (lỗi Discord không làm hỏng khoá web).
 */
router.post('/api/admin/account-bans', requireAdmin, ah(async (req, res) => {
    const id = String(req.body.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Thiếu ID user.' });
    const webUser = (await db.getWebUserById(id).catch(() => null))
        || (await db.getWebUserByDiscordId(id).catch(() => null))
        || null;
    const discordId = String((webUser && webUser.discord_id) || (/^\d{15,25}$/.test(id) ? id : ''));
    const keys = [...new Set([id, webUser && webUser.id, discordId].filter(Boolean).map(String))];

    const permanent = req.body.permanent === true || req.body.permanent === 'true';
    let until = null;
    let label = 'vĩnh viễn';
    if (!permanent) {
        const duration = accountBans.parseDuration(req.body.duration);
        if (!duration) return res.status(400).json({ error: 'Thời hạn không hợp lệ. Ví dụ: 10m, 2h, 3d (tối đa 30d).' });
        until = duration.until;
        label = duration.label;
    }
    const reason = String(req.body.reason || '').trim().slice(0, 300) || 'Không có lý do';
    const by = String(req.webUser.discord_id || req.webUser.id);
    for (const key of keys) await accountBans.lock(key, until, reason, by);

    // Ban khỏi Discord nếu bot ở guild - lỗi Discord chỉ ghi nhận, không rollback khoá web.
    let discord = { ok: false, skipped: true };
    if (discordId && botControl) {
        try {
            // Temp ban phải ghi tempban_index để tự unban; chỉ permanent mới ban vĩnh viễn.
            const result = permanent
                ? (typeof botControl.banMember === 'function' ? await botControl.banMember(discordId, `[web] ${reason}`) : null)
                : (typeof botControl.tempBanMember === 'function' ? await botControl.tempBanMember(discordId, until, `[web] ${reason}`) : null);
            discord = result
                ? { ok: true, banned: !!result.banned, guilds: result.guilds || [] }
                : { ok: false, skipped: true };
        } catch (e) {
            discord = { ok: false, error: String(e.message || e).slice(0, 200) };
        }
    }
    hook('web:admin:account-ban', { keys, until, reason, by: req.webUser.id, discord });
    res.json({ ok: true, keys, until, label, reason, discord });
}));

// ==================== ADMIN: ROLE QUẢN LÝ ====================
// Chỉ admin thật được quản lý role; role mở thêm quyền cho các mục được liệt kê.
router.get('/api/admin/roles', requireAdmin, ah(async (req, res) => {
    const id = adminRoles.identityId(req.webUser);
    const roles = await adminRoles.listRoles();
    const mine = roles.find(entry => entry.id === id);
    res.json({
        roles,
        valid: adminRoles.VALID_ROLES,
        registry: adminRoles.ROLE_REGISTRY,
        me: {
            id,
            username: req.webUser.username || '',
            roles: mine ? mine.roles : [],
            isAdmin: await isDiscordAdmin(req.webUser.discord_id),
        },
    });
}));

router.post('/api/admin/roles', requireAdmin, ah(async (req, res) => {
    const id = String(req.body.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        return res.status(400).json({ error: 'ID Discord hoặc web user id không hợp lệ.' });
    }
    let entry;
    try {
        entry = await adminRoles.setRoles(id, req.body.roles, req.body.name);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    hook('web:admin:roles', { by: req.webUser.id, id, roles: entry ? entry.roles : [] });
    res.json({ ok: true, entry, roles: await adminRoles.listRoles() });
}));

router.delete('/api/admin/roles/:id', requireAdmin, ah(async (req, res) => {
    const removed = await adminRoles.removeRoles(req.params.id);
    hook('web:admin:roles:remove', { by: req.webUser.id, id: req.params.id, removed });
    res.json({ ok: true, removed, roles: await adminRoles.listRoles() });
}));

// ==================== ADMIN: GIFTCODE ====================
// single = mã dùng 1 lần (bảng gift_codes); event = nhiều user, mỗi user 1 lần,
// giới hạn theo thời gian hoặc số user (KV giftcode_events).
// Admin thật hoặc giftcode_manager được xem/tạo/xoá event.
const giftcodeAdmin = requireAdminOrRole('giftcode_manager');

router.get('/api/admin/giftcodes/events', giftcodeAdmin, ah(async (req, res) => {
    res.json({ events: await giftcodes.listEvents() });
}));

router.post('/api/admin/giftcodes', giftcodeAdmin, ah(async (req, res) => {
    const kind = String(req.body.kind || 'single').toLowerCase();
    const amount = Math.floor(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Số xu phải > 0.' });
    // Admin thật không bị cap; quản lý chỉ được tạo giftcode thường.
    const isRealAdmin = await isDiscordAdmin(req.webUser.discord_id);

    if (kind === 'event') {
        try { giftcodeLimits.assertCanCreateEvent(isRealAdmin); }
        catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
        let event;
        try {
            event = await giftcodes.createEvent({
                code: req.body.code,
                amount,
                maxUses: req.body.maxUses,
                ttlMs: Number(req.body.ttlMinutes) > 0 ? Number(req.body.ttlMinutes) * 60 * 1000 : 0,
                createdBy: req.webUser.id,
            });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
        hook('web:admin:giftcode:event', { code: event.code, amount, by: req.webUser.id });
        return res.json({ ok: true, kind, event });
    }

    const count = Math.max(1, Math.min(50, Math.floor(Number(req.body.count) || 1)));
    // Cap tính trên TỔNG giá trị (amount × count); admin thật bỏ qua.
    const reserved = await giftcodeLimits.reserve({
        userId: req.webUser.id, amount: amount * count, isAdmin: isRealAdmin,
    });
    if (!reserved.ok) {
        return res.status(400).json({
            error: `Đã hết hạn mức giftcode hôm nay: cap ${reserved.cap}, đã dùng ${reserved.used}, cần thêm ${reserved.need}.`,
            cap: reserved.cap, used: reserved.used, remaining: reserved.remaining,
        });
    }
    const codes = [];
    try {
        for (let i = 0; i < count; i += 1) {
            const code = giftcodes.generateCode();
            await db.createGiftCode(code, amount);
            codes.push(code);
        }
    } catch (e) {
        // Tạo lỗi: chỉ hoàn phần chưa tạo được (code đã tạo vẫn dùng được).
        await giftcodeLimits.release({
            userId: req.webUser.id, amount: amount * (count - codes.length), isAdmin: isRealAdmin,
        }).catch(() => {});
        throw e;
    }
    hook('web:admin:giftcode', { count, amount, by: req.webUser.id });
    res.json({
        ok: true, kind: 'single', codes, amount,
        dailyCap: { cap: reserved.cap, used: reserved.used, remaining: reserved.remaining },
    });
}));

/** Hạn mức giftcode hôm nay của người đang đăng nhập (quản lý xem). */
router.get('/api/admin/giftcodes/limits', giftcodeAdmin, ah(async (req, res) => {
    const isRealAdmin = await isDiscordAdmin(req.webUser.discord_id);
    res.json({
        ...(await giftcodeLimits.usage(req.webUser.id)),
        isAdmin: isRealAdmin,
    });
}));

/** Admin đặt cap coin giftcode/ngày cho quản lý (0 = không giới hạn). */
router.post('/api/admin/giftcodes/cap', requireAdmin, ah(async (req, res) => {
    const cap = await giftcodeLimits.setCap(req.body.cap);
    hook('web:admin:giftcode:cap', { by: req.webUser.id, cap });
    res.json({ ok: true, cap });
}));

router.delete('/api/admin/giftcodes/events/:code', giftcodeAdmin, ah(async (req, res) => {
    const removed = await giftcodes.removeEvent(req.params.code);
    if (!removed) return res.status(404).json({ error: 'Không tìm thấy event giftcode.' });
    hook('web:admin:giftcode:event-remove', { code: req.params.code, by: req.webUser.id });
    res.json({ ok: true });
}));

// ==================== ADMIN: SERVER LOG ====================
// Raw log gần nhất của tiến trình (buffer trong bộ nhớ, tối đa 800 dòng).
router.get('/api/admin/logs', requireAdmin, ah(async (req, res) => {
    const limit = Math.max(20, Math.min(logBuffer.MAX_LINES, Number(req.query.limit) || 300));
    res.type('text/plain; charset=utf-8').send(logBuffer.read(limit));
}));

router.delete('/api/admin/logs', requireAdmin, ah(async (req, res) => {
    logBuffer.clear();
    res.json({ ok: true });
}));

// ==================== ADMIN: DISCORD STATUS / RESTART ====================
router.get('/api/admin/discord/status', requireAdmin, ah(async (req, res) => {
    if (!botControl || typeof botControl.status !== 'function') {
        return res.status(503).json({ error: 'Bot chưa khởi động trong tiến trình này.' });
    }
    res.json({ ok: true, ...(await botControl.status()) });
}));

router.post('/api/admin/discord/restart', requireAdmin, ah(async (req, res) => {
    if (!botControl || typeof botControl.restart !== 'function') {
        return res.status(503).json({ error: 'Bot chưa khởi động trong tiến trình này.' });
    }
    const result = await botControl.restart();
    hook('web:admin:discord:restart', { by: req.webUser.id, ok: result && result.ok !== false });
    res.json({ ok: true, ...(result || {}) });
}));

// ==================== ADMIN: COOKIE STATUS ====================
// Kiểm tra cookie Meows / Hanami Web còn hạn và API key CTVM còn gọi được không.
router.get('/api/admin/cookies/status', requireAdmin, ah(async (req, res) => {
    const [meows, ctvmKey] = await Promise.all([
        services.checkMeowsCookie(),
        services.getCtvmApiKey(),
    ]);
    let hanami;
    try {
        const data = await services.fetchHanamiWebStatus({ service: 'vmoscloud' });
        hanami = data
            ? { configured: true, ok: true, message: 'Cookie Cloud Status còn dùng được.', data }
            : { configured: false, ok: false, message: 'Chưa lưu cookie Cloud Status.' };
    } catch (e) {
        // Không để tên nhà cung cấp nội bộ / tên biến môi trường lọt ra UI quản trị.
        const detail = String(e.message || e)
            .replace(/\b(?:HANAMI_[A-Z_]+|MEOWS_[A-Z_]+|CTVM_[A-Z_]+)\b/gi, '')
            .replace(/\b(?:Hanami(?:\s+Web)?|Meows|CTVM|AutoBuy|KingDev)\b/gi, 'dịch vụ')
            .replace(/\s{2,}/g, ' ').trim();
        hanami = { configured: true, ok: false, message: `Lỗi kiểm tra Cloud Status: ${detail}`.slice(0, 200) };
    }
    const health = await services.getCtvmHealth();
    res.json({
        ok: true,
        meows,
        hanami,
        ctvm: {
            configured: !!ctvmKey,
            ok: !!ctvmKey && health.ok,
            message: !ctvmKey
                ? 'Chưa lưu khoá dịch vụ.'
                : (health.ok
                    ? `API sống · active ${health.data?.active ?? 0} · queued ${health.data?.queued ?? 0}`
                    : (health.error || `HTTP ${health.status}`)),
            data: health.data || null,
        },
    });
}));

// Proxy SOCKS5 cho Cloud Status (WARP). Env MEOWS_STATUS_PROXY có ưu tiên cao hơn.
router.get('/api/admin/status-proxy', requireAdmin, ah(async (req, res) => {
    res.json({
        proxy: (await db.getKv('meows_status_proxy')) || '',
        envProxy: services.normalizeStatusProxy(process.env.MEOWS_STATUS_PROXY),
        example: 'http://IP_VPS:43055 (meows-api) · socks5h://user:pass@host:1080 · https://worker.example.com/status',
        // Đọc từ cache lúc khởi động (env hoặc KV), không gọi lại dịch vụ IP.
        publicIp: await hostIp.read(),
    });
}));

router.post('/api/admin/status-proxy', requireAdmin, ah(async (req, res) => {
    const proxy = services.normalizeStatusProxy(req.body.proxy);
    if (!proxy) return res.status(400).json({ error: 'Nhập địa chỉ SOCKS5 (VD: 127.0.0.1:40000).' });
    await db.setKv('meows_status_proxy', proxy);
    hook('web:admin:proxy', { proxy, by: req.webUser.id });
    res.json({ ok: true, proxy });
}));

router.delete('/api/admin/status-proxy', requireAdmin, ah(async (req, res) => {
    await db.setKv('meows_status_proxy', '');
    res.json({ ok: true, proxy: '' });
}));

// Công tắc gọi API dev Hanami qua proxy (KV hanami_use_proxy; chưa đặt thì theo env HANAMI_USE_PROXY).
router.get('/api/admin/hanami-proxy', requireAdmin, ah(async (req, res) => {
    res.json({ enabled: await services.getHanamiUseProxy() });
}));

router.post('/api/admin/hanami-proxy', requireAdmin, ah(async (req, res) => {
    const raw = req.body && req.body.enabled;
    const enabled = raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
    await db.setKv(services.HANAMI_USE_PROXY_KV, enabled ? '1' : '0');
    hook('web:admin:hanami-proxy', { enabled, by: req.webUser.id });
    res.json({ ok: true, enabled });
}));

// Công tắc Tor cho Meows (KV meows_use_tor). Khi bật, request đi qua Tor SOCKS5 (127.0.0.1:9050).
router.get('/api/admin/meows-tor', requireAdmin, ah(async (req, res) => {
    const val = await db.getKv('meows_use_tor').catch(() => '');
    res.json({ enabled: val === '1' });
}));

router.post('/api/admin/meows-tor', requireAdmin, ah(async (req, res) => {
    const raw = req.body && req.body.enabled;
    const enabled = raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
    await db.setKv('meows_use_tor', enabled ? '1' : '0');
    hook('web:admin:meows-tor', { enabled, by: req.webUser.id });
    res.json({ ok: true, enabled });
}));

// ==================== ADMIN: PLUGIN ====================
router.get('/api/admin/plugins', requireAdmin, ah(async (req, res) => {
    const rows = await db.getPlugins();
    const runtime = new Map(pluginEngine.list().map(p => [String(p.id), p]));
    res.json({
        plugins: rows.map(p => ({
            id: p.id,
            name: p.name,
            sourceUrl: p.source_url,
            gistId: p.gist_id,
            gistUrl: p.gist_id ? `https://gist.github.com/${p.gist_id}` : null,
            enabled: p.enabled !== false,
            error: p.error || null,
            lastLoadedAt: p.last_loaded_at || null,
            runtime: runtime.get(String(p.id)) || null,
        })),
    });
}));

router.post('/api/admin/plugins', requireAdmin, ah(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const sourceUrl = String(req.body.url || '').trim();
    if (name.length < 2) return res.status(400).json({ error: 'Tên plugin tối thiểu 2 ký tự.' });

    const code = await pluginEngine.fetchScript(sourceUrl);
    const filename = github.safeFilename(`${name}-plugin`);
    const row = await db.createPlugin({
        id: randomId(),
        name,
        source_url: sourceUrl,
        enabled: true,
    });
    // Có SQL thì lưu source bền; không có thì engine tải lại từ source_url mỗi lần load.
    if (sqlStore.useSql()) await sqlStore.putPluginSource(row.id, filename, code);
    const meta = await pluginEngine.loadPlugin(row, { code });
    hook('web:plugin:installed', { id: row.id, name: row.name, meta });
    res.json({ ok: true, plugin: { id: row.id, name: row.name, gistUrl: null, storage: sqlStore.mode() }, runtime: meta });
}));

router.post('/api/admin/plugins/:id/reload', requireAdmin, ah(async (req, res) => {
    const row = await db.getPlugin(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy plugin.' });
    if (row.enabled === false) return res.status(400).json({ error: 'Plugin đang bị tắt.' });
    const meta = await pluginEngine.loadPlugin(row);
    hook('web:plugin:reloaded', { id: row.id, name: row.name, meta });
    res.json({ ok: true, runtime: meta });
}));

router.post('/api/admin/plugins/:id/source', requireAdmin, ah(async (req, res) => {
    const row = await db.getPlugin(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy plugin.' });
    const sourceUrl = String(req.body.url || row.source_url || '').trim();
    const code = await pluginEngine.fetchScript(sourceUrl);
    if (sqlStore.useSql()) {
        await sqlStore.putPluginSource(row.id, github.safeFilename(`${row.name}-plugin`), code);
    }
    await db.updatePlugin(row.id, { source_url: sourceUrl });
    const meta = await pluginEngine.loadPlugin({ ...row, source_url: sourceUrl }, { code });
    hook('web:plugin:source', { id: row.id, name: row.name, sourceUrl, meta });
    res.json({ ok: true, runtime: meta });
}));

router.patch('/api/admin/plugins/:id', requireAdmin, ah(async (req, res) => {
    const row = await db.getPlugin(req.params.id);
    if (!row) return res.status(404).json({ error: 'Không tìm thấy plugin.' });
    const enabled = req.body.enabled === undefined ? row.enabled !== false : Boolean(req.body.enabled);
    await db.updatePlugin(row.id, { enabled });
    if (!enabled) pluginEngine.unload(row.id);
    else await pluginEngine.loadPlugin({ ...row, enabled: true });
    hook('web:plugin:toggle', { id: row.id, name: row.name, enabled });
    res.json({ ok: true, enabled });
}));

router.delete('/api/admin/plugins/:id', requireAdmin, ah(async (req, res) => {
    const id = req.params.id;
    await pluginEngine.remove(id);
    hook('web:plugin:removed', { id });
    res.json({ ok: true });
}));

// ==================== CARD2K — ĐỔI THẺ CÀO (REST v3) ====================
/**
 * extra = { username, badge } do route tự resolve (batch) khi danh sách cần
 * danh tính; userKey luôn có để client hiển thị khi chưa tra được tên.
 */
function publicTopupOrder(row, extra = {}) {
    return {
        id: String(row.id),
        requestId: row.request_id,
        telco: row.telco,
        amount: Number(row.amount) || 0,
        serial: row.serial,
        code: row.code,
        status: row.status || 'pending',
        message: row.message || '',
        coins: Number(row.coins) || 0,
        declaredValue: Number(row.declared_value) || 0,
        receivedAmount: Number(row.received_amount) || 0,
        userKey: String(row.user_key || ''),
        username: String(extra.username || row.username || ''),
        badge: extra.badge || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

/** Xử lý webhook nạp coin: chỉ cộng xu khi status success, mỗi request_id đúng 1 lần. */
async function applyCard2kWebhook(data) {
    const reference = String(data.reference || '');
    const order = reference ? await db.getCardOrderByRequest(reference) : null;
    if (!order) return { ignored: true, reason: 'order_not_found' };
    if (['success', 'wrong_value', 'invalid', 'failed', 'needs_review', 'processing'].includes(order.status)) {
        return { skipped: true, status: order.status };
    }

    const status = String(data.status || '').toLowerCase();
    const patch = {
        provider_status: status,
        message: String(data.message || ''),
        declared_value: Number(data.declared_value) || Number(order.amount) || 0,
        value: Number(data.value) || null,
        received_amount: Number(data.amount) || 0,
        provider_card_id: String(data.id || ''),
    };

    // Claim có điều kiện pending -> processing: webhook trùng không cộng xu 2 lần.
    const claimed = await db.claimCardOrder(order.id, patch);
    if (!claimed) {
        const latest = await db.getCardOrderByRequest(reference);
        return { skipped: true, status: latest ? latest.status : 'processing' };
    }

    if (status === 'success') {
        const coins = economy.coinsForAmount(patch.declared_value, 'card');
        if (coins < 1) {
            await db.updateCardOrder(order.id, {
                status: 'needs_review',
                note: 'Thẻ đúng nhưng chưa có cấu hình xu cho mệnh giá này.',
            });
            return { status: 'needs_review', reason: 'coin_mapping_missing' };
        }
        let newBalance;
        try {
            // Nạp tiền chỉ tạo Vcoin (1:1 với coin, tiêu được nhưng không rút/chuyển được).
            newBalance = await db.updateVcoin(order.user_key, coins);
        } catch (e) {
            // Cộng xu lỗi: trả đơn về pending để webhook sau thử lại.
            await db.updateCardOrder(order.id, { status: 'pending', note: `Cộng xu lỗi: ${e.message}` }).catch(() => {});
            throw e;
        }
        // Giữ 'processing' nếu bước này lỗi: thà cần admin đối soát còn hơn cộng 2 lần.
        await db.updateCardOrder(order.id, { status: 'success', coins });
        hook('web:topup:credited', {
            orderId: order.id, requestId: order.request_id, userId: order.user_id,
            amount: patch.declared_value, coins, newBalance,
        });
        return { status: 'success', coins, newBalance };
    }

    const nextStatus = ['wrong_value', 'invalid', 'failed', 'pending'].includes(status) ? status : 'pending';
    await db.updateCardOrder(order.id, { status: nextStatus });
    return { status: nextStatus };
}

/** Tỷ giá nạp ngân hàng: 1đ = 1coin trừ phí bank (mặc định 10% => 10k = 9000 xu). */
function bankCoinsForAmount(amount) {
    return economy.coinsForAmount(amount, 'bank');
}

function publicBankDeposit(row) {
    if (!row) return null;
    let accounts = [];
    try {
        accounts = typeof row.accounts === 'string' ? JSON.parse(row.accounts || '[]') : (row.accounts || []);
        if (!Array.isArray(accounts)) accounts = [];
    } catch (e) { accounts = []; }
    return {
        id: String(row.id),
        code: row.code,
        transferContent: row.transfer_content || '',
        status: row.status || 'pending',
        paidAmount: Number(row.paid_amount) || 0,
        coins: Number(row.coins) || 0,
        minAmount: Number(row.min_amount) || 10000,
        maxAmount: Number(row.max_amount) || 0,
        expiresAt: row.expires_at || null,
        creditUntil: row.credit_until || null,
        accounts,
        eventId: row.event_id || '',
        message: row.message || '',
        note: row.note || '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

/** Webhook deposit.completed: chỉ cộng xu khi hoàn tất và có paid_amount > 0. */
async function applyCard2kDeposit(data = {}, eventId = '', event = '') {
    const code = String(data.code || '');
    if (!code) return { ignored: true, reason: 'code_missing' };
    const deposit = await db.getCardDepositByCode(code);
    if (!deposit) return { ignored: true, reason: 'deposit_not_found' };
    if (deposit.status === 'success' || deposit.status === 'failed') {
        return { skipped: true, status: deposit.status };
    }
    if (eventId && deposit.event_id === eventId) return { skipped: true, reason: 'event_seen' };

    const status = String(data.status || (event === 'deposit.completed' ? 'completed' : '')).toLowerCase();
    const paid = Math.floor(Number(data.paid_amount) || 0);
    const rawAccounts = data.accounts;
    const patch = {
        status: status || deposit.status,
        paid_amount: paid,
        message: String(data.message || ''),
        expires_at: data.expires_at || deposit.expires_at,
        credit_until: data.credit_until || deposit.credit_until,
        accounts: rawAccounts
            ? (typeof rawAccounts === 'string' ? rawAccounts : JSON.stringify(rawAccounts))
            : deposit.accounts,
        event_id: eventId || deposit.event_id || '',
    };

    // Claim có điều kiện pending -> processing: callback trùng không cộng xu 2 lần.
    const claimed = await db.claimCardDeposit(deposit.id, patch);
    if (!claimed) {
        const latest = await db.getCardDepositByCode(code);
        return { skipped: true, status: latest ? latest.status : 'processing' };
    }

    if (status === 'completed' && paid > 0) {
        const coins = bankCoinsForAmount(paid);
        if (coins < 1) {
            await db.updateCardDeposit(deposit.id, {
                status: 'needs_review',
                note: 'Tiền đã vào nhưng chưa có cấu hình xu. Admin cần duyệt tay.',
            });
            return { status: 'needs_review', reason: 'coin_mapping_missing' };
        }
        let newBalance;
        try {
            // Nạp tiền chỉ tạo Vcoin (1:1 với coin, tiêu được nhưng không rút/chuyển được).
            newBalance = await db.updateVcoin(deposit.user_key, coins);
        } catch (e) {
            // Cộng xu lỗi: trả deposit về pending để callback sau thử lại.
            await db.updateCardDeposit(deposit.id, { status: 'pending', note: `Cộng xu lỗi: ${e.message}` }).catch(() => {});
            throw e;
        }
        // Giữ 'processing' nếu bước này lỗi để tránh cộng 2 lần.
        await db.updateCardDeposit(deposit.id, { status: 'success', coins });
        hook('web:topup:bank:credited', {
            depositId: deposit.id, code, userId: deposit.user_id, paid, coins, newBalance,
        });
        return { status: 'success', coins, newBalance };
    }

    const nextStatus = ['pending', 'expired', 'completed', 'needs_review'].includes(status) ? status : 'pending';
    await db.updateCardDeposit(deposit.id, { status: nextStatus });
    return { status: nextStatus };
}

router.get('/api/topup/config', requireAuth, ah(async (req, res) => {
    const config = economy.snapshot();
    res.json({
        configured: card2k.configured(),
        bankConfigured: card2k.configured(),
        topupFees: config.topupFees,
        bankRate: bankCoinsForAmount(10000),
        cardRate: economy.coinsForAmount(10000, 'card'),
        telcos: card2k.TELCOS,
        amounts: Object.keys(config.topupCoins)
            .map(Number).sort((a, b) => a - b)
            .map(amount => ({ amount, coins: economy.coinsForAmount(amount, 'card') })),
        callbackUrl: `${(process.env.RENDER_DOMAIN || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')}/api/topup/callback`,
    });
}));

router.post('/api/topup/cards', requireAuth, ah(async (req, res) => {
    if (!card2k.configured()) return res.status(503).json({ error: 'Hệ thống nạp coin chưa được cấu hình.' });
    if (!rateLimit(`topup:${balanceKey(req.webUser)}`, 10, 60 * 1000)) {
        return res.status(429).json({ error: 'Gửi thẻ quá nhanh, thử lại sau 1 phút.' });
    }

    const code = String(req.body.code || '').replace(/\s+/g, '').trim();
    const serial = String(req.body.serial || '').replace(/\s+/g, '').trim();
    const telco = card2k.normalizeTelco(req.body.telco);
    const amount = parseInt(req.body.amount, 10);
    if (!code || !serial) return res.status(400).json({ error: 'Nhập đủ mã thẻ và serial.' });
    if (!telco) return res.status(400).json({ error: 'Nhà mạng không hợp lệ.' });
    if (!Number.isFinite(amount) || amount < 10000) return res.status(400).json({ error: 'Mệnh giá tối thiểu 10.000đ.' });

    const existing = await db.getCardOrderByCard(code, serial);
    if (existing) {
        return res.status(400).json({ error: 'Thẻ này đã được nạp rồi, không gửi lại lần 2.', order: publicTopupOrder(existing) });
    }

    const requestId = card2k.newReference();
    const order = await db.createCardOrder({
        id: randomId(),
        request_id: requestId,
        user_id: req.webUser.id,
        user_key: balanceKey(req.webUser),
        username: req.webUser.username,
        telco, code, serial, amount,
        status: 'pending',
        message: '',
        coins: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
    });

    const sent = await card2k.submitExchange({ telco, amount, serial, code, reference: requestId });
    if (!sent.ok) {
        const failed = await db.updateCardOrder(order.id, {
            status: 'failed',
            message: sent.message,
            provider_code: sent.code,
        });
        const message = sent.code === 'card_already_submitted'
            ? 'Thẻ này đã được nạp rồi, không gửi lại lần 2.'
            : `Gửi thẻ thất bại: ${sent.message}`;
        return res.status(400).json({ error: message, order: publicTopupOrder(failed || { ...order, status: 'failed', message: sent.message }) });
    }

    const updated = await db.updateCardOrder(order.id, {
        status: 'pending',
        message: sent.data.message || 'Đã gửi thẻ, chờ xử lý.',
        provider_code: '',
        provider_card_id: String(sent.data.id || ''),
    });
    hook('web:topup:submitted', {
        orderId: order.id, requestId, userId: req.webUser.id, telco, amount,
    });
    res.json({ ok: true, order: publicTopupOrder(updated || order), message: 'Đã gửi thẻ. Xu sẽ được cộng khi thẻ được xác nhận đúng.' });
}));

router.get('/api/topup/history', requireAuth, ah(async (req, res) => {
    const userKey = balanceKey(req.webUser);
    const rows = await db.listCardOrders({ user_key: userKey }, 100);
    const deposits = await db.listCardDeposits({ user_key: userKey }, 50);
    res.json({ orders: rows.map(publicTopupOrder), deposits: deposits.map(publicBankDeposit) });
}));

/** Nạp ngân hàng: mỗi kết nối chỉ có 1 mã đang hiện trong 30 phút. */
router.post('/api/topup/bank/request', requireAuth, ah(async (req, res) => {
    if (!card2k.configured()) return res.status(503).json({ error: 'Hệ thống nạp coin chưa được cấu hình.' });
    const userKey = balanceKey(req.webUser);
    if (!rateLimit(`bank:${userKey}`, 8, 60 * 1000)) {
        return res.status(429).json({ error: 'Lấy mã nạp quá nhanh, thử lại sau 1 phút.' });
    }

    const amount = parseInt(req.body.amount, 10);
    if (!Number.isFinite(amount) || amount < 10000) {
        return res.status(400).json({ error: 'Nạp ngân hàng tối thiểu 10.000đ/lần.' });
    }

    const sent = await card2k.requestDeposit();
    if (!sent.ok) {
        return res.status(400).json({ error: `Lấy mã nạp thất bại: ${sent.message}`, code: sent.code });
    }
    const providerMin = Number(sent.data.min_amount) || 10000;
    if (amount < providerMin) {
        return res.status(400).json({ error: `Hệ thống yêu cầu nạp tối thiểu ${providerMin.toLocaleString('vi-VN')}đ/lần.` });
    }
    const code = String(sent.data.code || '');
    if (!code) return res.status(502).json({ error: 'Không lấy được mã nạp, thử lại sau.' });

    const fresh = {
        code,
        user_id: req.webUser.id,
        user_key: userKey,
        username: String(req.webUser.username || ''),
        transfer_content: String(sent.data.transfer_content || ''),
        min_amount: Number(sent.data.min_amount) || 10000,
        max_amount: Number(sent.data.max_amount) || 0,
        expires_at: sent.data.expires_at || null,
        credit_until: sent.data.credit_until || null,
        accounts: typeof sent.data.accounts === 'string'
            ? sent.data.accounts
            : JSON.stringify(sent.data.accounts || []),
        message: '',
        updated_at: new Date().toISOString(),
    };

    const existing = await db.getCardDepositByCode(code);
    if (existing && existing.user_key !== userKey) {
        return res.status(409).json({
            error: 'Mã nạp ngân hàng đang được tài khoản khác dùng. Vui lòng thử lại sau khi mã hết hạn (30 phút).',
            deposit: publicBankDeposit(existing),
        });
    }

    let deposit = existing;
    if (!deposit) {
        deposit = await db.createCardDeposit({
            id: randomId(),
            ...fresh,
            status: 'pending',
            paid_amount: 0,
            coins: 0,
            event_id: '',
            note: '',
            created_at: new Date().toISOString(),
        });
    } else if (deposit.status !== 'success') {
        deposit = await db.updateCardDeposit(deposit.id, fresh) || deposit;
    }

    hook('web:topup:bank:requested', { userId: req.webUser.id, code, reused: sent.status === 200 });
    res.json({
        ok: true,
        created: sent.status === 201,
        deposit: publicBankDeposit(deposit),
        message: sent.status === 200
            ? 'Đây là mã nạp đang hiện. Chuyển khoản với nội dung bên dưới.'
            : 'Đã lấy mã nạp mới. Chuyển khoản với nội dung bên dưới.',
    });
}));

router.get('/api/topup/bank/status', requireAuth, ah(async (req, res) => {
    const userKey = balanceKey(req.webUser);
    const code = String(req.query.code || '').trim();
    let row = code
        ? await db.getCardDepositByCode(code)
        : (await db.listCardDeposits({ user_key: userKey }, 1))[0];
    if (!row || row.user_key !== userKey) return res.json({ deposit: null });

    if (req.query.refresh === '1') {
        if (!rateLimit(`bank-refresh:${userKey}`, 20, 60 * 1000)) {
            return res.status(429).json({ error: 'Kiểm tra mã nạp quá nhanh, thử lại sau 1 phút.' });
        }
        const fetched = await card2k.getDeposit(row.code);
        if (fetched.ok) {
            await applyCard2kDeposit(fetched.data, String(fetched.data.event_id || ''), '');
            row = await db.getCardDepositByCode(row.code) || row;
        }
    }
    res.json({ deposit: publicBankDeposit(row) });
}));

// Webhook v3: POST JSON + X-Signature-V2. Không cần cookie/admin.
async function handleTopupCallback(req, res) {
    if (!card2k.verifyWebhook(req)) return res.status(401).json({ error: 'Chữ ký webhook không hợp lệ.' });
    const body = req.body || {};
    const event = String(body.event || req.get('x-webhook-event') || '');
    if (event === 'webhook.test') return res.json({ ok: true, ignored: true });
    if (event && !['card_exchange.updated', 'deposit.completed'].includes(event)) {
        return res.json({ ok: true, ignored: true, event });
    }
    try {
        const result = event === 'deposit.completed'
            ? await applyCard2kDeposit(body.data || {}, String(body.event_id || ''), event)
            : await applyCard2kWebhook(body.data || {});
        res.json({ ok: true, ...result });
    } catch (e) {
        console.error('[card2k] xử lý webhook lỗi:', e.message);
        res.status(500).json({ error: e.message });
    }
}
router.post('/api/topup/callback', ah(handleTopupCallback));
router.post('/api/topup/webhook', ah(handleTopupCallback));

// ==================== ADMIN: KINH TẾ ====================
router.get('/api/admin/economy', requireAdmin, ah(async (req, res) => {
    res.json({ config: economy.snapshot(), defaults: economy.DEFAULTS, card2kConfigured: card2k.configured() });
}));

router.post('/api/admin/economy', requireAdmin, ah(async (req, res) => {
    const patch = {};
    for (const group of ['linkRewards', 'deviceCosts', 'topupCoins', 'topupFees']) {
        if (req.body[group] && typeof req.body[group] === 'object') patch[group] = req.body[group];
    }
    if (req.body.googleReward !== undefined) patch.googleReward = req.body.googleReward;
    if (req.body.coinPerAcoin !== undefined) patch.coinPerAcoin = req.body.coinPerAcoin;
    const config = await economy.save(patch);
    hook('web:admin:economy', { config });
    res.json({ ok: true, config });
}));

router.post('/api/admin/economy/reset', requireAdmin, ah(async (req, res) => {
    const config = await economy.reset();
    res.json({ ok: true, config });
}));

/** Migration x10 cho tài khoản cũ — chỉ chạy khi admin bấm tay, không chạy lúc deploy. */
router.get('/api/admin/economy/migration', requireAdmin, ah(async (req, res) => {
    const raw = await db.getKv('legacy_coin_x10_migration');
    let state = null;
    if (raw) {
        try { state = JSON.parse(raw); } catch (e) { state = { raw }; }
    }
    res.json({
        done: !!(state && (state.status === 'done' || state.at)),
        running: !!(state && state.status === 'running'),
        at: state && state.at ? state.at : null,
        users: Number(state && state.users) || 0,
    });
}));

router.post('/api/admin/economy/migrate-x10', requireAdmin, ah(async (req, res) => {
    if (req.body.confirm !== true) {
        return res.status(400).json({ error: 'Cần xác nhận trước khi nhân x10 coin.' });
    }
    const result = await db.runLegacyCoinMigrationOnce();
    hook('web:admin:economy:migrate-x10', { result });
    res.json({ ok: !result.skipped, ...result });
}));

/** Kho tài khoản test Hanami cho VMOS Cloud Status (mỗi 5 phút thử mua 1 lần). */
router.get('/api/admin/hanami/test-accounts', requireAdmin, ah(async (req, res) => {
    const raw = String((await db.getKv('hanami_test_accounts')) || '');
    const fromEnv = services.parseHanamiAccounts(process.env.HANAMI_TEST_ACCOUNTS || process.env.HANAMI_TEST_ACCOUNT);
    res.json({
        raw,
        count: services.parseHanamiAccounts(raw).length + fromEnv.length,
        envCount: fromEnv.length,
        placeholder: 'Để trống = tự lấy qua API get-key. Override: email|password mỗi dòng.',
    });
}));

router.post('/api/admin/hanami/test-accounts', requireAdmin, ah(async (req, res) => {
    const raw = String(req.body.accounts || '').trim();
    const accounts = services.parseHanamiAccounts(raw);
    if (!accounts.length) return res.status(400).json({ error: 'Cần ít nhất 1 tài khoản dạng email|password.' });
    await db.setKv('hanami_test_accounts', raw);
    await services.resetHanamiProbe().catch(() => {});
    hook('web:admin:hanami:test-accounts', { count: accounts.length });
    res.json({ ok: true, count: accounts.length });
}));

// Admin thật hoặc topup_manager được xem/duyệt cộng xu đơn thẻ.
const topupAdmin = requireAdminOrRole('topup_manager');

router.get('/api/admin/topup/orders', topupAdmin, ah(async (req, res) => {
    const orders = await db.listCardOrders({}, Number(req.query.limit) || 200);
    // Gom user_key -> user 1 lần (web_<id> + Discord ID); badge có cache 60s.
    const owners = await webUsersForBalanceKeys(orders.map(o => o.user_key));
    const badgeByKey = new Map();
    await Promise.all([...owners].map(async ([key, user]) => {
        badgeByKey.set(key, await badges.badgeFor(user).catch(() => null));
    }));
    res.json({
        orders: orders.map(o => {
            const key = String(o.user_key || '');
            const owner = owners.get(key);
            return publicTopupOrder(o, {
                username: owner ? owner.username : '',
                badge: badgeByKey.get(key) || null,
            });
        }),
    });
}));

router.post('/api/admin/topup/orders/:id/credit', topupAdmin, ah(async (req, res) => {
    const order = await db.getCardOrderByRequest(String(req.params.id));
    const target = order || (await db.listCardOrders({ id: String(req.params.id) }, 1))[0];
    if (!target) return res.status(404).json({ error: 'Không tìm thấy đơn thẻ.' });
    const coins = parseInt(req.body.coins, 10);
    if (!Number.isFinite(coins) || coins < 1) return res.status(400).json({ error: 'Số xu phải lớn hơn 0.' });
    if (target.status === 'success') return res.status(400).json({ error: 'Đơn này đã cộng xu rồi.' });
    // Claim có điều kiện trước khi cộng: 2 admin bấm cùng lúc chỉ 1 lần cộng.
    const claimed = await db.claimCardOrder(target.id, { coins });
    if (!claimed) return res.status(400).json({ error: 'Đơn này đã được xử lý.' });
    let newBalance;
    try {
        // Admin duyệt nạp: cộng Vcoin, không cộng coin rút được.
        newBalance = await db.updateVcoin(target.user_key, coins);
    } catch (e) {
        await db.updateCardOrder(target.id, { status: 'pending' }).catch(() => {});
        throw e;
    }
    await db.updateCardOrder(target.id, { status: 'success', coins, message: 'Admin duyệt cộng xu.', credited_by: 'admin' });
    hook('web:admin:topup:credit', { orderId: target.id, coins, newBalance });
    res.json({ ok: true, coins, newBalance });
}));

// ==================== MARKETPLACE / SELLER / CHAT / ACOIN ====================
// FE/Bot gọi trực tiếp các path dưới đây. Alias chỉ chuyển tiếp tới
// marketplace.router để giữ một luật xử lý duy nhất (không nhân bản logic).
// GET /api/profile/language?, /api/exchange?, /api/admin/exchange-rate,
// /api/orders/history, /api/messages/contacts, /api/messages,
// /api/seller/request, /api/seller/dashboard, /api/seller/shop,
// /api/user-shop, /api/admin/sellers.
const MARKETPLACE_ALIASES = [
    ['post', '/api/profile/language'],
    ['post', '/api/exchange'],
    ['get', '/api/admin/exchange-rate'],
    ['post', '/api/admin/exchange-rate'],
    ['get', '/api/orders/history'],
    ['get', '/api/messages/contacts'],
    ['get', '/api/messages'],
    ['post', '/api/messages'],
    ['post', '/api/seller/request'],
    ['get', '/api/seller/dashboard'],
    ['post', '/api/seller/shop'],
    ['get', '/api/user-shop'],
    ['get', '/api/admin/sellers'],
];
function forwardToMarketplace(req, res, next) {
    return marketplace.router.handle(req, res, next);
}
for (const [method, route] of MARKETPLACE_ALIASES) router[method](route, forwardToMarketplace);

// BXH tuần: count >= 5 mới được lên bảng và nhận thưởng.
router.use(marketplace.router);

// Script nạp localStorage UGPhone: id 128-bit ngẫu nhiên, ai có link mới đọc được.
// Không cần đăng nhập vì snippet được eval trong console của người mua.
router.get('/api/ug-inject/:id', ah(async (req, res) => {
    if (!rateLimit(`ug-inject:${req.ip || 'unknown'}`, 120, 60 * 1000)) {
        return res.status(429).type('text/plain').send('Quá nhiều lần tải, thử lại sau.');
    }
    const id = String(req.params.id || '');
    if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).type('text/plain').send('Not found');
    const content = await sqlStore.getSnippet(id);
    if (!content) return res.status(404).type('text/plain').send('Not found');
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('application/javascript').send(content);
}));

// ==================== DEBUG GITHUB (cần đăng nhập) ====================
// Tự tạo 1 gist test rồi xóa, trả nguyên response lỗi để xác định đúng nguyên nhân 422.
// Giữ nguyên path cũ cho FE/bookmark; nay kiểm tra kho SQL thay vì tạo gist test.
router.get('/api/debug/github', requireAdmin, ah(async (req, res) => {
    if (!rateLimit(`debug:${req.ip || 'unknown'}`, 10, 60 * 1000, isWhitelistedAdminIp(req))) {
        return res.status(429).json({ error: 'Quá nhiều lần gọi debug, thử lại sau.' });
    }
    let storage = null;
    let storageError = null;
    try {
        storage = await sqlStore.diagnose();
    } catch (e) {
        storageError = { message: e.message };
    }
    res.json({
        mode: sqlStore.mode(),
        storage,
        storageError,
        hasToken: github.hasToken(),
        tokenPrefix: String(process.env.GITHUB_TOKEN || '').trim().slice(0, 4),
        note: 'Gist chỉ còn dùng cho script migrate; runtime dùng PostgreSQL hoặc file local.',
    });
}));

// ==================== LỖI ====================
router.use((err, req, res, next) => {
    console.error('[web] lỗi 500:', err.message);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Lỗi server, vui lòng thử lại.' });
});

/**
 * Gọi trực tiếp handler của một route web (không mở HTTP, không qua cookie/auth).
 * Discord bot dùng để chạy cùng một logic Admin Hub / topup / 2FA... với web.
 * Auth được bot tự kiểm tra trước; hàm này chỉ giả lập req/res cho handler.
 */
async function invokeApi(method, routePath, options = {}) {
    const methodKey = String(method || 'get').toLowerCase();
    const {
        webUser = null, body = {}, query = {}, params = {}, ip = 'bot', internal = false,
    } = options || {};
    const layer = router.stack.find(item => item.route
        && item.route.path === routePath
        && item.route.methods[methodKey]);
    if (!layer) throw new Error(`Không tìm thấy API web: ${methodKey.toUpperCase()} ${routePath}`);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;

    const res = {
        statusCode: 200,
        headers: {},
        body: undefined,
        sent: false,
        status(code) { this.statusCode = Number(code) || 200; return this; },
        json(value) { this.body = value; this.sent = true; return this; },
        send(value) { this.body = value; this.sent = true; return this; },
        type(value) { this.headers['Content-Type'] = String(value); return this; },
        set(key, value) { this.headers[String(key)] = value; return this; },
        setHeader(key, value) { this.headers[String(key)] = value; return this; },
        cookie() { return this; },
        clearCookie() { return this; },
        redirect(url) { this.body = { redirect: url }; this.sent = true; return this; },
    };
    const req = {
        webUser, body, query, params, ip,
        // Cờ nội bộ CHỈ do invokeApi (bot gọi thẳng handler) set - request HTTP thật không có.
        internal: internal === true,
        protocol: 'https',
        headers: {},
        get(name) {
            const key = String(name || '').toLowerCase();
            if (key === 'host') return (process.env.RENDER_DOMAIN || 'asynctas.cc.cd').replace(/^https?:\/\//, '').replace(/\/$/, '');
            return '';
        },
    };
    let failure = null;
    await handler(req, res, err => { failure = err || new Error('Lỗi API web.'); });
    if (failure) throw failure;
    if (res.statusCode >= 400) {
        const error = Object.assign(new Error((res.body && res.body.error) || 'Lỗi API web.'), {
            status: res.statusCode,
            body: res.body,
        });
        throw error;
    }
    return res.body;
}

module.exports = {
    router, isDiscordAdmin, balanceKey, COOKIE_NAME, requireAuth, requireAdmin, hasAdminRole, publicUser, invokeApi, setBotControl,
    // Test-only: kiểm tra dọn bucket bộ nhớ + dọn KV hết hạn.
    _rateBuckets: rateBuckets,
    _pruneRateBuckets: pruneRateBuckets,
    _moveWallet: moveWallet,
    _cleanupExpiredKv: cleanupExpiredKv,
    _acapchaFailBuckets: acapchaFailBuckets,
    _acapchaBlockKeys: acapchaBlockKeys,
    _acapchaBlocked: acapchaBlocked,
    _acapchaRecordFailure: acapchaRecordFailure,
    _acapchaClearFailures: acapchaClearFailures,
};
