require('dotenv').config();
require('./log-buffer'); // bắt log sớm để Admin → Discord xem được
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Client, GatewayIntentBits, ChannelType, PermissionsBitField, REST, Routes, SlashCommandBuilder, EmbedBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const db = require('./database');
const services = require('./services');
const ugProvider = require('./ug-provider');
const autoBuyHandler = require('./auto-buy-handler');
const web = require('./web');
const cloudManager = require('./cloud-manager/router');
const weekly = require('./weekly');
const storage = require('./sql-store');
const shop = require('./shop');
const meowsShop = require('./meows-shop');
const giftcodes = require('./giftcodes');
const linkProviders = require('./link-providers');
const economy = require('./economy');
const pluginEngine = require('./plugin-engine');
const notifications = require('./notifications');
const gmailTasks = require('./gmail-tasks');
const twofa = require('./twofa');
const invites = require('./invites');
const userSearch = require('./user-search');
const autobuy = require('./autobuy');
const hostIp = require('./host-ip');
const giftcodeLimits = require('./giftcode-limits');
const accountBans = require('./account-bans');
const cloudShare = require('./cloud-share');
const bypassApi = require('./bypass');
const acapcha = require('./acapcha');
const publisher = require('./publisher');
const { chooseAnnouncementTarget, announcementChannelId } = require('./announcement-channel');
const { generateUniqueLinkToken, nextVnMidnightIso, randomId, hashPassword, sha256, LINK_TOKEN_TTL_MS } = require('./utils');

// Marketplace có thể được thêm bởi module khác: require an toàn, gọi phòng thủ.
let marketplace = {};
try {
    marketplace = require('./marketplace') || {};
} catch (e) {
    console.warn('[marketplace] module chưa sẵn sàng:', e.message);
}
const { HANAMI_URL, CLOUD_NAMES, REG_COST, MEOWS_COSTS, MEOWS_NAMES, buyHanami, claimVmosTrial, getCtvmApiKey, regVmosAccount } = services;
const PAY_MIN = 10;          // số xu tối thiểu mỗi lần /pay
const PAY_FEE_RATE = 0.05;   // phí chuyển 5%
const LEADERBOARD_INTERVAL_MS = 10 * 60 * 1000; // cập nhật bảng xếp hạng mỗi 10 phút
const WEEKLY_PAYOUT_INTERVAL_MS = 10 * 60 * 1000; // kiểm tra trả thưởng tuần mỗi 10 phút
const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000; // dọn seller inactive mỗi 24h
const DEFAULT_EXCHANGE_RATE = 1000; // 1000 coin = 1 ACOIN (mặc định, admin đổi được)
const ACOIN_KV_PREFIX = 'acoin_balance:';
const BOT_SELLER_INDEX_KEY = 'bot_seller_index';
const busyUsers = new Set();
/** Cooldown nhẹ cho /bypass theo user. */
const bypassCooldown = new Map();
const pendingStarUsers = new Set(); // userId đang chờ admin duyệt nhiệm vụ /star
const STAR_REWARD = 10;
const STAR_DAILY_MAX = 3;
 // chặn bấm lệnh đồng thời (tránh nhận/chuyển xu 2 lần)

const app = express();
const PORT = process.env.PORT || 3000;

// Chỉ chạy các tác vụ khởi động (listen, bot, scheduler, gọi mạng) khi file này
// được chạy trực tiếp (`npm start`). Test `require('./server')` để lấy app/router
// mà không bật bot, không listen cổng, không dùng DB/mạng thật.
const RUN_AS_MAIN = require.main === module || process.env.START_AS_MAIN === '1';

// Chỉ tin đúng số hop proxy của hạ tầng (mặc định 1: Railway/Render/Cloudflare).
// trust proxy=true sẽ tin cả X-Forwarded-For do client tự gửi -> spoof được
// ADMIN_IP_WHITELIST, rate limit và giới hạn trial. Đổi số hop bằng TRUST_PROXY_HOPS.
const TRUST_PROXY_HOPS = Math.max(0, parseInt(process.env.TRUST_PROXY_HOPS, 10) || 1);
app.set('trust proxy', TRUST_PROXY_HOPS);

// Anti-DDoS nhẹ: giới hạn request/IP/phút (mặc định 600, đổi bằng FLOOD_MAX).
const floodBuckets = new Map();
const FLOOD_MAX = Math.max(60, parseInt(process.env.FLOOD_MAX, 10) || 600);
const FLOOD_WINDOW_MS = 60 * 1000;
console.log(`[flood] giới hạn ${FLOOD_MAX} request/phút/IP`);
app.use((req, res, next) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const bucket = floodBuckets.get(ip);
    if (!bucket || now > bucket.reset) {
        floodBuckets.set(ip, { count: 1, reset: now + FLOOD_WINDOW_MS });
        return next();
    }
    bucket.count += 1;
    if (bucket.count > FLOOD_MAX) {
        res.set('Retry-After', String(Math.max(1, Math.ceil((bucket.reset - now) / 1000))));
        return res.status(429).json({ error: 'Quá nhiều request từ IP này, thử lại sau.' });
    }
    next();
});
setInterval(() => {
    const now = Date.now();
    for (const [ip, bucket] of floodBuckets) if (now > bucket.reset) floodBuckets.delete(ip);
}, FLOOD_WINDOW_MS).unref?.();

// Dashboard web + API
app.use(express.static(path.join(__dirname, 'public')));
app.use(cloudManager);
app.use(web.router);

// Plugin mount động: /plugin/<id>/... (script được load từ Gist)
app.use('/plugin', pluginEngine.dispatcher);

// Load lại plugin từ Gist lúc khởi động (không cần deploy lại khi đổi script).
// Test import server.js thì bỏ qua để không gọi mạng.
if (RUN_AS_MAIN) {
    pluginEngine.reloadAll().catch(e => console.error('[plugin] reloadAll lỗi:', e.message));
}

/** Fire-and-forget hook cho plugin. emit() tự catch lỗi. */
function hook(event, payload = {}) {
    pluginEngine.emit(event, payload);
}

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    rest: { timeout: 15000, retries: 5 },
});

// Cho Admin (web) xem trạng thái và khởi động lại bot.
let botRestarting = false;
// Render (hoặc supervisor do người dùng bật) sẽ khởi động lại process khi exit.
const supervised = process.env.RENDER === 'true' || !!process.env.RENDER_SERVICE_ID || process.env.BOT_SUPERVISED === '1';
// Chẩn đoán kết nối Discord, hiện trong Admin → Discord (không cần đọc log Render).
const botDiag = {
    disconnects: 0,
    lastDisconnectAt: null,
    lastDisconnectCode: null,
    lastDisconnectReason: '',
    errors: 0,
    lastError: '',
    restarts: 0,
    lastRestartAt: null,
};

/**
 * client.destroy() là không thể phục hồi (isReady luôn false sau đó), nên
 * "restart" = thoát process để Render/supervisor khởi động lại sạch sẽ.
 */
function scheduleProcessRestart(reason) {
    botDiag.restarts += 1;
    botDiag.lastRestartAt = new Date().toISOString();
    if (!supervised) {
        console.error(`[BOT] ${reason}. Không có supervisor (RENDER/BOT_SUPERVISED) nên không tự restart.`);
        return { ok: false, message: `${reason}. Không có supervisor để tự restart - hãy chạy lại bot thủ công.` };
    }
    console.error(`[BOT] ${reason} → thoát process để supervisor restart.`);
    setTimeout(() => process.exit(1), 800).unref?.();
    return { ok: true, message: 'Đang khởi động lại process bot…' };
}

async function restartBot() {
    if (botRestarting) return { ok: false, message: 'Đang khởi động lại, chờ chút.' };
    botRestarting = true;
    try {
        return scheduleProcessRestart('Admin yêu cầu khởi động lại bot');
    } finally {
        botRestarting = false;
    }
}

/**
 * Tìm thành viên Discord cho bộ chọn user ở admin dashboard.
 * Quét cache trước; nếu ít kết quả thì fetch theo query vài guild đầu
 * (bọc try/catch vì có thể thiếu intent/quyền hoặc lỗi mạng).
 */
async function searchDiscordMembers(query, { fetchMissing = true } = {}) {
    const raw = String(query || '').trim().replace(/^@+/, '');
    if (!raw) return []; // query rỗng: web trả user gần đây, không quét toàn bộ member
    const results = new Map();
    const collect = (member, guild) => {
        const user = (member && member.user) || member;
        if (!user || user.bot || !user.id) return;
        const item = {
            id: String(user.id),
            username: String(user.username || ''),
            displayName: String((member && member.displayName) || user.globalName || user.username || ''),
            guild: guild ? String(guild.name || '') : '',
        };
        const score = userSearch.scoreCandidate(raw, { id: item.id, name: item.username, display: item.displayName });
        if (score <= 0) return;
        const current = results.get(item.id);
        if (!current || score > current.score) results.set(item.id, { ...item, score });
    };
    for (const guild of client.guilds.cache.values()) {
        for (const member of guild.members.cache.values()) collect(member, guild);
    }
    // Cache thiếu member (intent GuildMembers tắt hoặc chưa fetch): thử fetch theo query.
    if (fetchMissing && results.size < 5) {
        let fetched = 0;
        for (const guild of client.guilds.cache.values()) {
            if (fetched >= 5) break;
            fetched++;
            try {
                const members = await guild.members.fetch({ query: raw, limit: 20 });
                for (const member of members.values()) collect(member, guild);
            } catch (e) { /* thiếu quyền/intent hoặc lỗi mạng: bỏ qua */ }
        }
    }
    return [...results.values()].sort((a, b) => b.score - a.score).slice(0, 50);
}

// runBotTerminal khai báo trong khối `if (RUN_AS_MAIN)` nên không nhìn thấy từ đây;
// gắn qua biến top-level để web.setBotControl luôn gọi được (không bị "not defined").
let runBotTerminalRef = null;

web.setBotControl({
    searchMembers: (query) => searchDiscordMembers(query),
    // Ban Discord khi admin khoá tài khoản từ web (lỗi Discord không làm hỏng khoá web).
    banMember: async (discordId, reason) => {
        const guilds = [];
        for (const guild of client.guilds.cache.values()) {
            try {
                const member = await guild.members.fetch(String(discordId)).catch(() => null);
                if (!member) continue;
                await guild.members.ban(String(discordId), { reason: String(reason || '').slice(0, 500) });
                guilds.push(guild.name);
            } catch (e) { /* guild khác vẫn thử tiếp */ }
        }
        return { banned: guilds.length > 0, guilds };
    },
    // Gỡ ban Discord (web.js gọi khi admin mở khoá tài khoản).
    unbanMember: async (discordId) => {
        const guilds = [];
        for (const guild of client.guilds.cache.values()) {
            try {
                await guild.members.unban(String(discordId), 'Mở khoá từ web');
                guilds.push(guild.name);
            } catch (e) { /* không có ban hoặc thiếu quyền: bỏ qua guild này */ }
        }
        return { unbanned: guilds.length > 0, guilds };
    },
    // Ban tạm: ghi tempban_index để processTempBans tự unban sau thời hạn.
    tempBanMember: async (discordId, until, reason) => {
        const guilds = [];
        for (const guild of client.guilds.cache.values()) {
            try {
                const member = await guild.members.fetch(String(discordId)).catch(() => null);
                if (!member) continue;
                await guild.members.ban(String(discordId), { reason: String(reason || '').slice(0, 500) });
                await addTempBan(guild.id, String(discordId), Number(until), reason, 'web');
                guilds.push(guild.name);
            } catch (e) { /* guild khác vẫn thử tiếp */ }
        }
        return { banned: guilds.length > 0, guilds };
    },
    // Gửi DM cho mã đặt lại mật khẩu (web.js gọi).
    sendDm: async (discordId, content) => {
        const user = await client.users.fetch(String(discordId));
        if (!user) throw new Error('Không tìm thấy user Discord.');
        await user.send(String(content));
        return true;
    },
    status: () => ({
        ready: client.isReady(),
        wsStatus: client.ws ? client.ws.status : null,
        wsDestroyed: client.ws ? !!client.ws.destroyed : null,
        tag: client.user ? client.user.tag : null,
        id: client.user ? client.user.id : null,
        ping: client.ws ? client.ws.ping : null,
        uptimeMs: client.uptime || 0,
        guilds: client.guilds.cache.size,
        channels: client.channels.cache.size,
        commands: client.application ? client.application.commands.cache.size : null,
        restarting: botRestarting,
        supervised,
        diag: { ...botDiag },
    }),
    restart: () => restartBot(),
    runCommand: (line, webUser) => (typeof runBotTerminalRef === 'function'
        ? runBotTerminalRef(line, webUser)
        : Promise.resolve({ ok: false, output: 'Bot chưa khởi động trong tiến trình này.' })),
});

// Inject nội bộ bot + web cho plugin: api.bot.*, api.web.*, api.users.*...
pluginEngine.attachContext({
    client,
    app,
    web: {
        requireAuth: web.requireAuth,
        requireAdmin: web.requireAdmin,
        balanceKey: web.balanceKey,
        publicUser: web.publicUser,
        COOKIE_NAME: web.COOKIE_NAME,
    },
});

// Lưu avatar/username Discord lúc /connect, /token để web dùng làm avatar user.
async function saveDiscordProfile(discordUser) {
    try {
        if (!discordUser || !discordUser.id) return;
        if (typeof discordUser.displayAvatarURL === 'function') {
            const url = discordUser.displayAvatarURL({ size: 128 });
            if (url) await db.setKv(`discord_avatar:${discordUser.id}`, url);
        }
        const name = discordUser.globalName || discordUser.global_name || discordUser.username;
        if (name) await db.setKv(`discord_name:${discordUser.id}`, name);
        // Lưu cả username gốc để /transfer nhận diện cả tên Discord lẫn tên hiển thị.
        if (discordUser.username) await db.setKv(`discord_username:${discordUser.id}`, discordUser.username);
    } catch (e) {
        console.error('[discord-profile] không lưu được avatar:', e.message);
    }
}

/** Đảm bảo Discord user có tài khoản web liên kết (dùng cho các lệnh đồng bộ web). */
async function ensureWebUserForDiscord(userId, discordUser) {
    await saveDiscordProfile(discordUser);
    let user = await db.getWebUserByDiscordId(userId);
    if (user) {
        if (!user.link_token) {
            const token = await generateUniqueLinkToken(db);
            user = (await db.updateWebUser(user.id, {
                link_token: token,
                link_token_hash: sha256(token),
                link_token_expires_at: null,
            })) || { ...user, link_token: token };
        } else if (!user.link_token_hash) {
            // Backfill cho tài khoản cũ: giữ nguyên token đang dùng, bỏ hạn cũ.
            user = (await db.updateWebUser(user.id, {
                link_token_hash: sha256(user.link_token),
                link_token_expires_at: null,
            })) || user;
        }
        return user;
    }
    let username;
    do {
        username = `disc_${String(userId).slice(-6)}${crypto.randomBytes(2).toString('hex')}`;
    } while (await db.getWebUserByUsername(username));
    user = await db.createWebUser({
        id: randomId(),
        username,
        password_hash: hashPassword(crypto.randomBytes(24).toString('hex')),
        link_token: await generateUniqueLinkToken(db),
        discord_id: userId,
    });
    hook('bot:user:autolinked', { discordId: userId, webUserId: user.id, username });
    return user;
}

function maskProxy(value) {
    const raw = String(value || '').trim();
    if (!raw) return '(chưa đặt)';
    return raw.replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:***@');
}

function deviceStatusLine(label, device) {
    const ok = device && device.status === 'online' && !device.retryable;
    const retrying = !!(device && device.retryable);
    const icon = ok ? '🟢' : retrying ? '🟡' : '🔴';
    const stateText = ok ? 'Online' : retrying ? 'Đang thử lại' : 'Offline';
    const msg = device && device.message ? String(device.message).slice(0, 120) : '';
    return `${icon} **${label}**: ${stateText}${msg ? ` — ${msg}` : ''}`;
}

// Hàm sinh Gift Code (8 ký tự bao gồm ký tự đặc biệt)
function generateGiftCode() {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
    let result = '';
    const bytes = crypto.randomBytes(8);
    for (let i = 0; i < 8; i++) {
        result += chars[bytes[i] % chars.length];
    }
    return result;
}

// Lấy danh sách Admin từ .env
function getAdminIds() {
    return (process.env.ADMIN_DISCORD_ID || '').split(',').map(id => id.trim()).filter(id => id);
}

// Lấy ngày hiện tại (UTC+7)
function getTodayString() {
    const now = new Date();
    const vnTime = new Date(now.getTime() + (7 * 60 * 60 * 1000));
    return vnTime.toISOString().split('T')[0];
}

/** Tổng link đã vượt hôm nay, cộng mọi provider — điều kiện mở quà free. */
async function todayFreeLinkCount(userId, today) {
    const ids = Object.keys(linkProviders.PROVIDERS);
    const counts = await Promise.all(ids.map(id => db.checkDailyLimit(userId, id, today)));
    return counts.reduce((sum, count) => sum + (Number(count) || 0), 0);
}

// ==========================================
// PHẦN 1: WEB SERVER (NHẬN XU)
// ==========================================
const REDEEM_ASSET_VERSION = '20261225a';
const BROWSER_COOKIE = 'asynctas_browser';

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function readBrowserCookie(req) {
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
        const [key, ...rest] = part.trim().split('=');
        if (key === BROWSER_COOKIE) {
            const value = rest.join('=');
            try { return decodeURIComponent(value); } catch (e) { return value; }
        }
    }
    return '';
}

function setBrowserCookie(res, value) {
    res.cookie(BROWSER_COOKIE, value, {
        httpOnly: true, sameSite: 'lax', path: '/', maxAge: 30 * 24 * 60 * 60 * 1000,
    });
}

/** Có cookie trình duyệt thì dùng, chưa có thì tạo mới + gắn ngay cho request hiện tại. */
function ensureBrowserCookie(req, res) {
    let browserId = readBrowserCookie(req);
    if (browserId) return browserId;
    browserId = crypto.randomBytes(16).toString('hex');
    setBrowserCookie(res, browserId);
    return browserId;
}

/** Danh sách trình duyệt đã qua bước /redeem/verify cho 1 session. */
function allowedBrowserIds(meta) {
    return Array.isArray(meta && meta.allowedBrowsers) ? meta.allowedBrowsers : [];
}

function redeemWebBase(req) {
    return (process.env.RENDER_DOMAIN || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

async function getRedeemMeta(sid) {
    const raw = await db.getKv(`redeem_meta:${sid}`);
    if (!raw) return {};
    try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}

async function setRedeemMeta(sid, meta) {
    // Có `at` để job dọn KV hết hạn biết entry cũ.
    try {
        await db.setKv(`redeem_meta:${sid}`, JSON.stringify({ ...(meta || {}), at: Date.now() }));
        return true;
    } catch (e) {
        console.error('[redeem] không lưu được meta:', e.message);
        return false;
    }
}

/** JSON an toàn để nhúng vào <script> inline: escape <, >, U+2028/2029. */
function escapeInlineScriptJson(value) {
    return JSON.stringify(value == null ? '' : value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/** advertiser task còn có chỗ không: user_limit = 0 nghĩa là không giới hạn. */
function advertiserTaskHasCapacity(task) {
    const limit = Number(task && task.user_limit);
    if (!Number.isFinite(limit) || limit <= 0) return true;
    return (Number(task.completed) || 0) < limit;
}

/** Chọn 1 nhiệm vụ advertisers còn hiệu lực cho link publisher (cũ nhất, chưa đủ user). */
async function pickActiveAdvertiserTask() {
    try {
        if (typeof db.listAdvertisersTasks !== 'function') return null;
        const rows = await db.listAdvertisersTasks({}, 200);
        const now = Date.now();
        return rows
            .filter(row => (!row.expires_at || Date.parse(row.expires_at) > now)
                && advertiserTaskHasCapacity(row))
            .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))[0] || null;
    } catch (e) {
        return null;
    }
}

async function redeemProviderInfo(session) {
    const config = linkProviders.get(session && session.provider);
    const base = config ? config.reward : linkProviders.rewardFor(session && session.provider);
    // Luật ref mới: người vượt link nhận đủ base reward (không bị trừ để trả hoa hồng).
    // Hoa hồng 6% cho người mời được cộng thêm riêng sau khi claim thành công.
    const bonus = await invites.linkRewardFor(session && session.user_id, base);
    return {
        reward: bonus.reward,
        baseReward: bonus.base,
        bonus: bonus.bonus,
        providerName: config ? config.name : String((session && session.provider) || 'Vượt link'),
    };
}

function renderRedeemError(res, msg, { theme = 'bubble', webUrl = 'https://asynctas.cc.cd', status = 403 } = {}) {
    const safeTheme = ['bubble', 'classic'].includes(theme) ? theme : 'bubble';
    return res.status(Number(status) || 403).send(`<!DOCTYPE html>
<html lang="vi" data-theme="${safeTheme}"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="/styles.css?v=${REDEEM_ASSET_VERSION}" /><title>ASYNCTAS — Lỗi</title></head>
<body><div class="redeem-page"><div class="card redeem-card">
  <div class="redeem-icon">!</div>
  <div class="redeem-title">LỖI TRUY CẬP</div>
  <p class="muted">${escapeHtml(msg)}</p>
  <div class="redeem-actions">
    <a class="btn btn-primary" href="${escapeHtml(webUrl)}">Quay lại web</a>
    <a class="btn btn-ghost" href="https://discord.com/app">Quay lại Discord</a>
  </div>
</div></div></body></html>`);
}

// Trang nhiệm vụ advertisers: hiện ảnh + link đích; hết hạn/đủ user thì báo không có nhiệm vụ.
app.get('/redeem/advertisers', async (req, res) => {
    const sid = String(req.query.sid || '').trim();
    const fallbackWeb = redeemWebBase(req);
    let task = null;
    try { task = sid && typeof db.getAdvertisersTask === 'function' ? await db.getAdvertisersTask(sid) : null; } catch (e) { task = null; }
    const now = Date.now();
    const active = task
        && (!task.expires_at || Date.parse(task.expires_at) > now)
        && advertiserTaskHasCapacity(task);
    if (!active) return renderRedeemError(res, 'hiện tại ko có nhiệm vụ vào', { webUrl: fallbackWeb });

    const target = /^https?:\/\//i.test(String(task.target_url || '')) ? String(task.target_url) : '';
    const img = /^https?:\/\//i.test(String(task.image_url || '')) ? String(task.image_url) : '';
    res.send(`<!DOCTYPE html>
<html lang="vi" data-theme="bubble"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ASYNCTAS — Nhiệm vụ quảng cáo</title>
<link rel="stylesheet" href="/styles.css?v=${REDEEM_ASSET_VERSION}" />
</head><body>
<div class="redeem-page"><div class="card redeem-card">
  <div class="redeem-title">Nhiệm vụ quảng cáo</div>
  ${img ? `<img src="${escapeHtml(img)}" alt="Nhiệm vụ" style="max-width:100%;border-radius:12px;display:block;margin:10px auto" />` : ''}
  ${target ? `<a class="btn btn-primary" href="${escapeHtml(target)}" target="_blank" rel="noopener">Mở nhiệm vụ</a>` : '<p class="muted">Nhiệm vụ chưa có link đích.</p>'}
  <div class="redeem-actions"><a class="btn btn-soft" href="${escapeHtml(fallbackWeb)}">Quay lại web</a></div>
</div></div></body></html>`);
});

// Trang link rút gọn Publisher: khách bấm "Vượt link" → ghi 1 lượt → chuyển hướng về link gốc.
app.get('/p/:code', async (req, res) => {
    const code = String(req.params.code || '').trim();
    const fallbackWeb = redeemWebBase(req);
    let link = null;
    try { link = code ? await db.getPublisherLinkByCode(code) : null; } catch (e) { link = null; }
    if (!link) return renderRedeemError(res, 'Link không tồn tại hoặc đã bị xoá.', { webUrl: fallbackWeb, status: 404 });

    const target = publisher.normalizeUrl(link.target_url);
    if (!target) return renderRedeemError(res, 'Link gốc của publisher không hợp lệ.', { webUrl: fallbackWeb, status: 400 });
    const title = String(link.title || '').trim() || 'Link rút gọn';
    const nonce = crypto.randomBytes(16).toString('base64');
    res.set('Content-Security-Policy', [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: https:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
    ].join('; '));
    res.send(`<!DOCTYPE html>
<html lang="vi" data-theme="bubble"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ASYNCTAS — ${escapeHtml(title)}</title>
<link rel="icon" type="image/png" href="https://i.postimg.cc/gkbfN52c/Logo-asynctas-1x.png" />
<link rel="stylesheet" href="/styles.css?v=${REDEEM_ASSET_VERSION}" />
</head><body>
<div class="redeem-page"><div class="card redeem-card">
  <div class="redeem-icon">🔗</div>
  <div class="redeem-title">${escapeHtml(title)}</div>
  <p class="muted">Bấm "Vượt link" để tiếp tục tới link gốc.</p>
  <div class="redeem-actions">
    <button class="btn btn-primary" id="pl-go" type="button">Vượt link &amp; tiếp tục</button>
  </div>
  <p class="redeem-status" id="pl-status" aria-live="polite">Sẵn sàng…</p>
  <div class="redeem-actions"><a class="btn btn-soft" href="${escapeHtml(fallbackWeb)}">Quay lại web</a></div>
</div></div>
<script nonce="${nonce}">
(function(){
  var code = ${escapeInlineScriptJson(code)};
  var targetUrl = ${escapeInlineScriptJson(target)};
  var btn = document.getElementById('pl-go');
  var status = document.getElementById('pl-status');
  btn.addEventListener('click', async function(){
    btn.disabled = true;
    status.textContent = 'Đang xử lý…';
    try {
      var r = await fetch('/api/publisher/visit', { method:'POST', credentials:'same-origin',
        headers:{'Content-Type':'application/json'}, body: JSON.stringify({ code: code }) });
      var d = {}; try { d = await r.json(); } catch (e) {}
      if (!r.ok || !d.ok) throw new Error(d.error || 'Không mở được link.');
      window.location.href = d.targetUrl || targetUrl;
    } catch (err) {
      status.textContent = err.message || 'Có lỗi xảy ra.';
      btn.disabled = false;
    }
  });
})();
</script>
</body></html>`);
});

// Trang redeem: render đúng theme đã lưu, chưa cộng xu — chờ xác minh trình duyệt.
app.get('/redeem', async (req, res) => {
    const sid = String(req.query.sid || '').trim();
    const fallbackWeb = redeemWebBase(req);
    if (!sid) return renderRedeemError(res, 'Bạn phải lấy link từ nút "Vượt link" trên web hoặc lệnh /getlink trên Discord.', { webUrl: fallbackWeb });

    try {
        const sessionData = await db.getSession(sid);
        if (!sessionData) return renderRedeemError(res, 'Link này đã được sử dụng hoặc đã hết hạn.', { webUrl: fallbackWeb });

        const meta = await getRedeemMeta(sid);
        const theme = ['bubble', 'classic'].includes(meta.theme) ? meta.theme : 'bubble';
        const webUrl = meta.webUrl || fallbackWeb;
        ensureBrowserCookie(req, res);
        // KHÔNG gán browserId vào meta ở lần GET đầu tiên: bot xem trước link
        // (Discord/Telegram/antivirus) hoặc người mở bằng trình duyệt khác sẽ
        // "chiếm" binding và làm người thật không bao giờ claim được xu.
        // Trình duyệt hợp lệ được ghi nhận ở /redeem/verify (đã tương tác thật).
        if (!meta.theme || !meta.webUrl) {
            await setRedeemMeta(sid, { ...meta, theme: meta.theme || theme, webUrl: meta.webUrl || webUrl });
        }

        const { reward, providerName } = await redeemProviderInfo(sessionData);
        // Link publisher: tự động ghép nhiệm vụ advertisers đang chạy; không có thì báo hết nhiệm vụ.
        const isPublisher = String(sessionData.provider || '') === 'publisher';
        let advertiserTask = null;
        if (isPublisher) {
            advertiserTask = await pickActiveAdvertiserTask();
            if (!advertiserTask) return renderRedeemError(res, 'hiện tại ko có nhiệm vụ vào', { webUrl: fallbackWeb });
            await setRedeemMeta(sid, { ...meta, advertiserTaskId: advertiserTask.id });
        }
        const advertiserHtml = isPublisher && advertiserTask
            ? `<a href="${escapeHtml(advertiserTask.target_url || '#')}" target="_blank" rel="noopener" style="display:block;margin:12px 0;text-align:center;color:var(--accent);font-weight:700">${advertiserTask.image_url && /^https?:\/\//i.test(String(advertiserTask.image_url)) ? `<img src="${escapeHtml(advertiserTask.image_url)}" alt="Nhiệm vụ quảng cáo" style="max-width:100%;border-radius:12px;display:block;margin:0 auto 8px" />` : ''}<span>Mở nhiệm vụ quảng cáo</span></a>`
            : '';
        // CSP chặt CHỈ cho trang /redeem (không áp dashboard) để chống XSS trên
        // trang có inline script; KHÔNG phải anti-bypass. Inline script dùng nonce.
        const redeemNonce = crypto.randomBytes(16).toString('base64');
        res.set('Content-Security-Policy', [
            "default-src 'self'",
            `script-src 'self' 'nonce-${redeemNonce}'`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: https:",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "frame-ancestors 'none'",
        ].join('; '));
        res.send(`<!DOCTYPE html>
<html lang="vi" data-theme="${theme}"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ASYNCTAS — Vượt link</title>
<link rel="icon" type="image/png" href="https://i.postimg.cc/gkbfN52c/Logo-asynctas-1x.png" />
<link rel="stylesheet" href="/styles.css?v=${REDEEM_ASSET_VERSION}" />
<script nonce="${redeemNonce}">try{var th=localStorage.getItem('asynctas_theme');if(th==='bubble'||th==='classic')document.documentElement.dataset.theme=th;}catch(e){}</script>
</head><body>
<div class="redeem-page"><div class="card redeem-card">
  <div class="redeem-icon">🎁</div>
  <div class="redeem-title">${escapeHtml(providerName)}</div>
  <p class="muted">Xác minh đúng trình duyệt đã tạo link để nhận thưởng.</p>
  <div class="redeem-amount" id="redeem-reward">+${reward} xu</div>
  ${advertiserHtml}
  <p class="redeem-stat">Bước 1 — Xác minh trình duyệt</p>
  <div class="redeem-cap-gate" id="redeem-cap-gate" role="button" tabindex="0" aria-label="Xác minh Acapcha">
    <img class="redeem-cap-logo" src="https://i.postimg.cc/gkbfN52c/Logo-asynctas-1x.png" alt="ASYNCTAS" />
    <span id="redeem-cap-gate-text">Ấn để xác minh không phải robot</span>
  </div>
  <div class="redeem-cap-popup hidden" id="redeem-cap-popup" role="dialog" aria-modal="true">
    <div class="redeem-cap-head"><b id="redeem-cap-title">Acapcha</b><button type="button" class="redeem-cap-x" id="redeem-cap-close" aria-label="Đóng">×</button></div>
    <div class="redeem-cap-board" id="redeem-cap-board">
      <img id="redeem-cap-img" alt="Acapcha" />
      <div class="redeem-cap-grid" id="redeem-cap-grid"></div>
    </div>
    <p class="redeem-cap-status" id="redeem-cap-status">Đang tải…</p>
    <button class="btn btn-primary btn-block" id="redeem-cap-confirm" type="button" disabled>Xác nhận</button>
  </div>
  <p class="redeem-stat">Bước 2 — Nhận xu vào tài khoản</p>
  <div class="redeem-status" id="redeem-status" aria-live="polite">Sẵn sàng xác minh…</div>
  <div class="redeem-actions">
    <button class="btn btn-primary" id="redeem-verify" type="button">Xác minh trình duyệt</button>
    <button class="btn btn-soft hidden" id="redeem-claim" type="button">Nhận ${reward} xu</button>
  </div>
  <div class="redeem-actions">
    <a class="btn btn-soft" href="${escapeHtml(webUrl)}">Quay lại web</a>
    <a class="btn btn-ghost" href="https://discord.com/app">Quay lại Discord</a>
  </div>
</div></div>
<script nonce="${redeemNonce}">
(function(){
  var sid = ${escapeInlineScriptJson(sid)};
  var status = document.getElementById('redeem-status');
  var verifyBtn = document.getElementById('redeem-verify');
  var claimBtn = document.getElementById('redeem-claim');
  function setStatus(text, kind) {
    status.textContent = text;
    status.className = 'redeem-status' + (kind ? ' ' + kind : '');
  }
  async function post(path, extra) {
    var payload = { sid: sid };
    if (extra) for (var k in extra) payload[k] = extra[k];
    var r = await fetch(path, { method:'POST', credentials:'same-origin',
      headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) });
    var d = {}; try { d = await r.json(); } catch (e) {}
    if (!r.ok || !d.ok) {
      var err = new Error(d.error || ('Lỗi ' + r.status));
      err.data = d; err.status = r.status;
      throw err;
    }
    return d;
  }
  verifyBtn.addEventListener('click', async function(){
    verifyBtn.disabled = true;
    setStatus('Đang xác minh trình duyệt…');
    try {
      var d = await post('/redeem/verify');
      setStatus('Xác minh thành công — ' + d.providerName + ' +' + d.reward + ' xu. Bấm nhận xu.', 'ok');
      verifyBtn.classList.add('hidden');
      if (cap.proofs.length >= 2) claimBtn.classList.remove('hidden');
      else setStatus('Xác minh xong. Hãy hoàn tất Acapcha để nhận xu.', 'ok');
    } catch (e) { setStatus(e.message, 'error'); }
    finally { verifyBtn.disabled = false; }
  });
  claimBtn.addEventListener('click', async function(){
    claimBtn.disabled = true;
    setStatus('Đang cộng xu…');
    try {
      var d = await post('/redeem/claim', { captchaProofs: cap.proofs });
      document.getElementById('redeem-reward').textContent = '+' + d.reward + ' xu';
      setStatus('Nhận thành công! Số dư: ' + d.newBalance + ' xu · Tuần này: ' + d.weeklyCount + '.', 'ok');
      claimBtn.classList.add('hidden');
    } catch (e) {
      setStatus(e.message, 'error');
      if (e.data && e.data.acapchaRequired) {
        // Proofs chỉ sống ngắn; nếu hết hạn thì mở lại luồng captcha ngay,
        // không để nút nhận xu mắc kẹt với proof cũ đến khi user reload trang.
        cap.proofs = []; cap.token = ''; cap.selection = [];
        capGate.classList.remove('verified');
        capGateText.textContent = 'Ấn để xác minh không phải robot';
        claimBtn.classList.add('hidden');
        capPopup.classList.add('hidden');
        setStatus(e.message + ' Hãy xác minh Acapcha lại rồi nhận xu.', 'error');
      } else if (e.status === 403 && /Xác minh trình duyệt thất bại/i.test(e.message)) {
        // Cho phép verify lại nếu cookie/meta browser binding bị mất sau khi
        // người dùng đã bấm verify lần đầu.
        verifyBtn.classList.remove('hidden');
        claimBtn.classList.add('hidden');
      } else if (e.status >= 500 || !e.status) {
        // Server/mạng có thể lỗi sau khi đã tiêu proof. Bỏ proof cũ để người
        // dùng có thể thử lại; server vẫn bảo đảm session chỉ cộng xu một lần.
        cap.proofs = []; cap.token = ''; cap.selection = [];
        capGate.classList.remove('verified');
        capGateText.textContent = 'Ấn để xác minh không phải robot';
        claimBtn.classList.add('hidden');
        capPopup.classList.add('hidden');
        setStatus('Lỗi tạm thời khi nhận xu. Hãy xác minh Acapcha lại rồi thử nhận lại.', 'error');
      }
    }
    finally { claimBtn.disabled = false; }
  });

  // ===== Acapcha trên trang redeem: ô nhỏ tự hiện, ấn mở popup, chọn hình 2 lần =====
  var cap = { token: '', nonce: '', skew: 0, selection: [], proofs: [], busy: false };
  var capGate = document.getElementById('redeem-cap-gate');
  var capGateText = document.getElementById('redeem-cap-gate-text');
  var capPopup = document.getElementById('redeem-cap-popup');
  var capTitle = document.getElementById('redeem-cap-title');
  var capImg = document.getElementById('redeem-cap-img');
  var capGrid = document.getElementById('redeem-cap-grid');
  var capStatus = document.getElementById('redeem-cap-status');
  var capConfirm = document.getElementById('redeem-cap-confirm');

  // ===== Thiết bị + khoá ECDSA: cùng origin với web chính nên dùng chung deviceId
  // và IndexedDB 'acapcha-device'. Private key không bao giờ rời trình duyệt. =====
  var DEVICE_ID_KEY = 'asynctas_device_id';
  var KID_KEY = 'asynctas_acapcha_kid';
  var IDB_NAME = 'acapcha-device';
  var IDB_STORE = 'keys';
  var keyPromise = null;
  var keyKid = '';
  var volatileDeviceId = '';

  function newCapDeviceId() {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'd-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  }
  function capDeviceId() {
    if (volatileDeviceId) return volatileDeviceId;
    try {
      var id = localStorage.getItem(DEVICE_ID_KEY);
      if (id) return id;
      id = newCapDeviceId();
      localStorage.setItem(DEVICE_ID_KEY, id);
      return id;
    } catch (e) {
      // Private/in-app browsers can deny localStorage. Keep one stable id in
      // memory for this page; a new id per request makes every challenge fail binding.
      if (!volatileDeviceId) volatileDeviceId = newCapDeviceId();
      return volatileDeviceId;
    }
  }

  function idbOpen() {
    return new Promise(function(resolve, reject) {
      if (!window.indexedDB) return reject(new Error('IndexedDB không khả dụng'));
      var req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = function() {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
      };
      req.onsuccess = function() { resolve(req.result); };
      req.onerror = function() { reject(req.error || new Error('Không mở được IndexedDB')); };
    });
  }

  function idbGet(key) {
    return idbOpen().then(function(db) {
      return new Promise(function(resolve, reject) {
        var req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
        req.onsuccess = function() { resolve(req.result || null); };
        req.onerror = function() { reject(req.error); };
      }).finally(function() { db.close(); });
    });
  }

  function idbPut(key, value) {
    return idbOpen().then(function(db) {
      return new Promise(function(resolve, reject) {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(value, key);
        tx.oncomplete = function() { resolve(); };
        tx.onerror = function() { reject(tx.error); };
      }).finally(function() { db.close(); });
    });
  }

  function capDeviceKeys() {
    if (!keyPromise) {
      keyPromise = (function() {
        if (!window.crypto || !crypto.subtle) return Promise.resolve(null);
        return idbGet('device').then(function(saved) {
          if (saved && saved.privateKey && saved.publicKey) return saved;
          return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
            .then(function(pair) { return idbPut('device', pair).then(function() { return pair; }); });
        });
      })().catch(function() { return null; });
    }
    return keyPromise;
  }

  function capFingerprint() {
    try {
      return {
        screen: screen.width + 'x' + screen.height + 'x' + (screen.colorDepth || 0),
        timezone: (Intl.DateTimeFormat().resolvedOptions().timeZone || '') + '|' + new Date().getTimezoneOffset(),
        language: navigator.language || '',
        cores: String(navigator.hardwareConcurrency || 0),
        memory: String(navigator.deviceMemory || 0),
        platform: navigator.platform || '',
      };
    } catch (e) { return {}; }
  }

  /** kid = base64url(sha256(JWK canonical)) — trùng keyIdFor phía server. */
  async function capLocalKid(pair) {
    if (!pair || !pair.publicKey || !crypto.subtle) return '';
    var jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    var canonical = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
    var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
    var bytes = new Uint8Array(digest);
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    // Nằm trong template literal của HTML: tránh backslash regex bị JS server nuốt
    // (/\+/g -> /+/g làm toàn bộ inline script lỗi parse, nút redeem không phản ứng).
    return btoa(binary).split('+').join('-').split('/').join('_').replace(/=+$/, '');
  }

  /** Gửi public key hiện tại lên server; rotate=true khi private key cũ đã mất. */
  async function capRegisterKey(pair, rotate) {
    if (!pair || !pair.publicKey) return '';
    var jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    var r = await fetch('/redeem/acapcha/register', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: capDeviceId(),
        publicKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
        fingerprint: capFingerprint(),
        rotate: !!rotate,
      }),
    });
    var d = {}; try { d = await r.json(); } catch (e) {}
    if (r.ok && d.ok && d.kid) {
      keyKid = d.kid;
      try { localStorage.setItem(KID_KEY, keyKid); } catch (e) {}
    }
    return keyKid;
  }

  /** Khoá server khác khoá trong máy: đăng ký lại khoá hiện tại rồi ký lại. */
  async function capRecoverKey() {
    try {
      var pair = await capDeviceKeys();
      if (!pair) return false;
      keyKid = '';
      return !!(await capRegisterKey(pair, true));
    } catch (e) { return false; }
  }

  async function capEnsureRegistered() {
    try { keyKid = localStorage.getItem(KID_KEY) || ''; } catch (e) { keyKid = ''; }
    try {
      var pair = await capDeviceKeys();
      if (!pair) {
        // If this browser blocks IndexedDB/WebCrypto but localStorage survived,
        // the saved deviceId may already have a server key we cannot sign with.
        // Use a page-local id without registering a key; verifyChallenge supports
        // that legacy/limited-browser path and still validates the image selection.
        volatileDeviceId = newCapDeviceId();
        keyKid = '';
        return '';
      }
      var localKid = await capLocalKid(pair);
      // kid đã lưu khác kid của khoá đang có => IndexedDB đã bị xoá, phải thay khoá.
      if (localKid && keyKid === localKid) return keyKid;
      return (await capRegisterKey(pair, !!keyKid)) || '';
    } catch (e) {
      try {
        var pair2 = await capDeviceKeys();
        if (pair2) return (await capRegisterKey(pair2, true)) || '';
      } catch (err) { /* thiết bị đã có khoá khác / IndexedDB bị chặn: server vẫn quyết định */ }
    }
    return keyKid;
  }

  /** Ký chuỗi token.nonce.ts; server bắt buộc chữ ký khi thiết bị đã đăng ký khoá. */
  async function capSignedFields() {
    var fields = { fingerprint: capFingerprint() };
    if (!cap.nonce) return fields;
    try {
      var pair = await capDeviceKeys();
      if (!pair) return fields;
      var ts = Date.now() + (Number(cap.skew) || 0);
      var message = cap.token + '.' + cap.nonce + '.' + ts;
      var sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(message));
      var bytes = new Uint8Array(sig);
      var binary = '';
      for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      fields.ts = ts;
      fields.signature = btoa(binary);
    } catch (e) { /* không ký được thì để server từ chối minh bạch */ }
    return fields;
  }

  /** Precheck có tự phục hồi 1 lần: lỗi chữ ký nghĩa là khoá server đã khác khoá trong máy. */
  async function capPrecheck(payload) {
    async function attempt(body) {
      var r = await fetch('/redeem/acapcha/verify', { method:'POST', credentials:'same-origin',
        headers:{'Content-Type':'application/json'}, body: JSON.stringify({ ...body, precheck: true }) });
      var d = {}; try { d = await r.json(); } catch (e) {}
      return { ok: !!(r.ok && d.ok), error: d.error || '' };
    }
    var first = await attempt(payload);
    if (first.ok || !/chữ ký captcha/i.test(first.error)) return first;
    if (!(await capRecoverKey())) return first;
    var signed = await capSignedFields();
    var retry = { token: cap.token, selection: cap.selection, deviceId: capDeviceId() };
    for (var key in signed) retry[key] = signed[key];
    return await attempt(retry);
  }

  function capRandomPos() {
    var vw = window.innerWidth || 360, vh = window.innerHeight || 640;
    var w = capPopup.offsetWidth || 320, h = capPopup.offsetHeight || 400;
    var maxX = Math.max(8, vw - w - 8), maxY = Math.max(8, vh - h - 8);
    var x = Math.round(8 + Math.random() * Math.max(0, maxX - 8));
    var y = Math.round(8 + Math.random() * Math.max(0, maxY - 8));
    capPopup.style.left = Math.min(maxX, Math.max(8, x)) + 'px';
    capPopup.style.top = Math.min(maxY, Math.max(8, y)) + 'px';
  }
  function capSetStatus(text, bad) { capStatus.textContent = text; capStatus.className = 'redeem-cap-status' + (bad ? ' error' : ''); }
  function capRenderGrid() {
    capGrid.innerHTML = '';
    for (var i = 0; i < 9; i++) {
      (function(idx){
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'redeem-cap-cell' + (cap.selection.indexOf(idx) >= 0 ? ' selected' : '');
        b.setAttribute('aria-label', 'Ô ' + (idx + 1));
        b.addEventListener('click', function(){
          if (cap.busy || !cap.token) return;
          var at = cap.selection.indexOf(idx);
          if (at >= 0) cap.selection.splice(at, 1); else cap.selection.push(idx);
          capRenderGrid();
          capConfirm.disabled = cap.selection.length < 1;
        });
        capGrid.appendChild(b);
      })(i);
    }
  }
  async function capNewChallenge() {
    cap.token = ''; cap.nonce = ''; cap.selection = []; capConfirm.disabled = true;
    capRenderGrid(); capSetStatus('Đang tải…');
    try {
      await capEnsureRegistered();
      var r = await fetch('/redeem/acapcha/challenge', { method:'POST', credentials:'same-origin',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ deviceId: capDeviceId() }) });
      var d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Không tạo được Acapcha');
      cap.token = d.token;
      cap.nonce = d.nonce || '';
      // Bù lệch đồng hồ client/server để ts không bị từ chối oan.
      cap.skew = Number.isFinite(Number(d.serverNow)) ? Number(d.serverNow) - Date.now() : 0;
      capImg.src = d.image || '';
      capTitle.textContent = 'Lần ' + (cap.proofs.length + 1) + '/2 — ' + (d.prompt || 'Chọn hình theo yêu cầu');
      capSetStatus(d.prompt || 'Chọn hình theo yêu cầu');
      capRenderGrid();
      return true;
    } catch (e) { capSetStatus(e.message, true); return false; }
  }
  function capOpen() {
    if (cap.proofs.length >= 2) return;
    capPopup.classList.remove('hidden');
    capRandomPos();
    capNewChallenge();
  }
  function capClose() { capPopup.classList.add('hidden'); }
  function capVerifiedUi() {
    capGate.classList.add('verified');
    capGateText.textContent = 'Đã xác minh Acapcha';
    if (!verifyBtn.classList.contains('hidden') || cap.proofs.length >= 2) {
      if (verifyBtn.classList.contains('hidden')) claimBtn.classList.remove('hidden');
    }
  }
  capGate.addEventListener('click', capOpen);
  capGate.addEventListener('keydown', function(e){ if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); capOpen(); } });
  document.getElementById('redeem-cap-close').addEventListener('click', capClose);
  capConfirm.addEventListener('click', async function(){
    if (cap.busy || !cap.token) return;
    cap.busy = true; capConfirm.disabled = true; capSetStatus('Đang kiểm tra…');
    try {
      // Ký như web chính: server bắt buộc chữ ký khi thiết bị đã đăng ký khoá.
      var signed = await capSignedFields();
      var payload = { token: cap.token, selection: cap.selection, deviceId: capDeviceId() };
      for (var k in signed) payload[k] = signed[k];
      // Bước 1: kiểm trước (không tiêu token) để lỗi sai chữ ký/đáp án hiện ngay tại chỗ.
      var preData = await capPrecheck(payload);
      if (!preData.ok) throw new Error(preData.error || 'Chọn sai, thử lại');
      // Bước 2: tiêu token thật + nhận proof. Server kiểm lại chữ ký, không tin client.
      var r = await fetch('/redeem/acapcha/verify', { method:'POST', credentials:'same-origin',
        headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) });
      var d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Chọn sai, thử lại');
      cap.proofs.push(d.proof);
      if (cap.proofs.length < 2) {
        cap.busy = false;
        var nextLoaded = await capNewChallenge();
        if (nextLoaded) capSetStatus('Đúng! Chọn tiếp lần 2.');
      } else {
        capClose(); capVerifiedUi();
        setStatus('Acapcha xong. ' + (claimBtn.classList.contains('hidden') ? 'Bấm xác minh trình duyệt để nhận xu.' : 'Bấm nhận xu.'), 'ok');
      }
    } catch (e) {
      var msg = (e && e.message) || 'Chọn sai, thử lại';
      // Token chết mới cần thử thách mới; sai ô thì giữ ảnh để chọn lại và vẫn đọc được lỗi.
      if (/hết hạn|đã được sử dụng|không tồn tại|Sai mục đích/i.test(msg)) await capNewChallenge();
      capSetStatus(msg, true);
    } finally {
      cap.busy = false;
      if (capPopup.classList.contains('hidden') === false && cap.token) capConfirm.disabled = cap.selection.length < 1;
    }
  });
})();
</script>
</body></html>`);
    } catch (error) {
        console.error('[redeem] lỗi render:', error);
        res.status(500).send('Lỗi Server.');
    }
});

// Bước 1: chỉ kiểm tra cookie trình duyệt, KHÔNG tiêu session / cộng xu.
app.post('/redeem/verify', express.json(), async (req, res) => {
    try {
        const sid = String((req.body && req.body.sid) || '').trim();
        const sessionData = await db.getSession(sid);
        if (!sessionData) return res.status(403).json({ ok: false, error: 'Link này đã được sử dụng hoặc đã hết hạn.' });
        const meta = await getRedeemMeta(sid);
        const browserId = ensureBrowserCookie(req, res);
        // Ghi nhận trình duyệt đã xác minh ở BƯỚC 1 để /redeem/claim kiểm tra
        // đúng chính trình duyệt này. Cho phép mở link từ trình duyệt khác/tab khác
        // (cookie dùng chung) mà không bị khoá cứng theo browserId lúc tạo link.
        const allowed = allowedBrowserIds(meta);
        const nextAllowed = allowed.includes(browserId) ? allowed : [...allowed, browserId].slice(-8);
        if (nextAllowed.length !== allowed.length || meta.verifiedBrowserId !== browserId) {
            const saved = await setRedeemMeta(sid, {
                ...meta, browserId, allowedBrowsers: nextAllowed, verifiedBrowserId: browserId,
            });
            if (!saved) {
                return res.status(503).json({ ok: false, error: 'Không lưu được xác minh trình duyệt. Mạng đang chập chờn, hãy bấm thử lại.' });
            }
        }
        const { reward, providerName, bonus } = await redeemProviderInfo(sessionData);
        return res.json({ ok: true, reward, bonus, providerName });
    } catch (error) {
        console.error('[redeem] lỗi xác minh:', error);
        return res.status(500).json({ ok: false, error: 'Lỗi Server khi xác minh.' });
    }
});

// Acapcha cho trang /redeem: tạo challenge (mode pick) và xác minh từng lần chọn.
// Trang /redeem không có session nên thiết bị được nhận diện bằng deviceId do client
// sinh + lưu localStorage, kèm khoá ECDSA đăng ký 1 lần (cùng cơ chế trang chính).
const redeemAcapchaBuckets = new Map();
function redeemAcapchaLimit(key, max, windowMs) {
    const now = Date.now();
    const hit = redeemAcapchaBuckets.get(key);
    if (!hit || now - hit.start > windowMs) {
        if (redeemAcapchaBuckets.size > 2000) {
            for (const [k, v] of redeemAcapchaBuckets) if (now - v.start > windowMs) redeemAcapchaBuckets.delete(k);
        }
        redeemAcapchaBuckets.set(key, { start: now, count: 1 });
        return true;
    }
    if (hit.count >= max) return false;
    hit.count += 1;
    return true;
}

function redeemDeviceId(req) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    return String(body.deviceId || req.get('x-device-id') || '').trim().slice(0, 120);
}

app.post('/redeem/acapcha/register', express.json(), async (req, res) => {
    try {
        const ip = req.ip || 'unknown';
        const deviceId = redeemDeviceId(req);
        if (!deviceId) return res.status(400).json({ ok: false, error: 'Thiếu mã thiết bị.' });
        // Nhiều người dùng chung IP (4G/CGNAT, wifi công cộng) nên để hạn mức rộng
        // hơn; mỗi thiết bị vẫn chỉ đăng ký được 1 khoá và mọi lần giải đều cần chữ ký.
        if (!redeemAcapchaLimit(`redeem:reg:${ip}`, 60, 5 * 60 * 1000)) {
            return res.status(429).json({ ok: false, error: 'Quá nhiều lần đăng ký Acapcha, vui lòng đợi.' });
        }
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const result = await acapcha.registerDeviceKey({
            deviceId,
            publicJwk: body.publicKey || body.publicJwk,
            fingerprint: body.fingerprint,
            // Client mất private key (xoá IndexedDB/profile) thì phải thay khoá.
            rotate: body.rotate === true || body.rotate === '1',
        });
        if (!result.ok) return res.status(400).json({ ok: false, error: `Acapcha: ${result.reason || 'không hợp lệ'}` });
        res.json({ ok: true, kid: result.kid });
    } catch (error) {
        console.error('[redeem] lỗi đăng ký acapcha:', error);
        res.status(500).json({ ok: false, error: 'Lỗi Server khi đăng ký Acapcha.' });
    }
});

app.post('/redeem/acapcha/challenge', express.json(), async (req, res) => {
    try {
        const ip = req.ip || 'unknown';
        const deviceId = redeemDeviceId(req);
        if (!redeemAcapchaLimit(`redeem:cap:${ip}`, 120, 5 * 60 * 1000)) {
            return res.status(429).json({ ok: false, error: 'Quá nhiều lần tạo Acapcha, vui lòng đợi.' });
        }
        const challenge = await acapcha.createChallenge({ purpose: 'redeem', ip, deviceId, mode: 'pick' });
        res.json({
            ok: true,
            token: challenge.token,
            nonce: challenge.nonce,
            serverNow: challenge.serverNow,
            image: challenge.image,
            prompt: challenge.prompt,
            width: challenge.width,
            height: challenge.height,
        });
    } catch (error) {
        console.error('[redeem] lỗi tạo acapcha:', error);
        res.status(500).json({ ok: false, error: 'Lỗi Server khi tạo Acapcha.' });
    }
});

app.post('/redeem/acapcha/verify', express.json(), async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const deviceId = redeemDeviceId(req);
        const common = {
            token: body.token || '',
            purpose: 'redeem',
            ip: req.ip || 'unknown',
            deviceId,
            selection: body.selection,
            signature: body.signature || body.captchaSignature || '',
            ts: body.ts == null ? body.captchaTs : body.ts,
            fingerprint: body.fingerprint || body.captchaFingerprint,
        };
        // precheck = chỉ kiểm, chưa tiêu token (dùng lúc bấm xác nhận).
        const precheck = body.precheck === true || body.precheck === '1';
        if (precheck) {
            const result = await acapcha.verifyChallenge({ ...common, precheck: true });
            if (!result.ok) return res.status(400).json({ ok: false, error: `Acapcha: ${result.reason || 'không hợp lệ'}` });
            return res.json({ ok: true, precheck: true });
        }
        // Chấp nhận đường 1 bước (tương thích client cũ): kiểm + tiêu + phát proof.
        const result = await acapcha.verifyChallenge(common);
        if (!result.ok) return res.status(400).json({ ok: false, error: `Acapcha: ${result.reason || 'không hợp lệ'}` });
        res.json({ ok: true, proof: result.proof });
    } catch (error) {
        console.error('[redeem] lỗi xác minh acapcha:', error);
        res.status(500).json({ ok: false, error: 'Lỗi Server khi xác minh Acapcha.' });
    }
});

// Bước 2: verify lại rồi mới tiêu session và cộng xu.
app.post('/redeem/claim', express.json(), async (req, res) => {
    try {
        const sid = String((req.body && req.body.sid) || '').trim();
        const meta = await getRedeemMeta(sid);
        const browserId = readBrowserCookie(req);
        // Acapcha: bắt buộc 2 lần xác minh hợp lệ, mỗi proof dùng 1 lần.
        const proofs = Array.isArray(req.body && req.body.captchaProofs)
            ? req.body.captchaProofs.map(p => String(p || '')).filter(Boolean)
            : [];
        if (proofs.length < 2 || new Set(proofs).size < 2) {
            return res.status(403).json({ ok: false, error: 'Vui lòng hoàn tất Acapcha 2 lần trước khi nhận xu.', acapchaRequired: true });
        }
        const payloads = [];
        for (const proof of proofs) {
            const payload = await acapcha.verifyToken(proof);
            // issueToken lưu mục đích ở `act` (và `purpose` để tương thích).
            if (!payload || String(payload.act || payload.purpose) !== 'redeem') {
                return res.status(403).json({ ok: false, error: 'Acapcha không hợp lệ hoặc đã hết hạn. Hãy làm lại.', acapchaRequired: true });
            }
            payloads.push(payload);
        }
        // Chỉ cần trình duyệt hiện tại đã qua /redeem/verify (hoặc đúng trình duyệt
        // gốc của link); không chặn oan khi cookie thay đổi giữa lúc tạo link và lúc nhận.
        const bound = meta.verifiedBrowserId || meta.browserId || '';
        let browserOk = !!browserId
            && (allowedBrowserIds(meta).includes(browserId) || (bound && bound === browserId));
        // Webview/app inside chặn cookie bên thứ nhất: cả 2 proof đều gắn chữ ký
        // ECDSA của CÙNG thiết bị -> vẫn coi là đã xác minh trình duyệt, không bắt
        // user bấm "Xác minh trình duyệt" mãi không được.
        const deviceHashes = new Set(payloads.map(p => String(p.sub || '')).filter(Boolean));
        if (!browserOk && !browserId && deviceHashes.size === 1) browserOk = true;
        if (!browserOk) {
            return res.status(403).json({
                ok: false,
                error: 'Xác minh trình duyệt thất bại. Vui lòng bấm "Xác minh trình duyệt" lại rồi nhận xu.',
            });
        }
        // Kiểm tra session còn hợp lệ/đúng hạn TRƯỚC khi tiêu (db.getSession đã
        // tự từ chối + xoá session hết hạn).
        const preSession = await db.getSession(sid);
        if (!preSession) {
            return res.status(403).json({ ok: false, error: 'Link này đã được sử dụng hoặc đã hết hạn.' });
        }
        // Tính thưởng/đọc các dữ liệu liên quan trước khi tiêu proof captcha.
        // Nếu kho hoặc invite lookup lỗi tạm thời thì user không phải giải lại Acapcha.
        const { reward, providerName, bonus } = await redeemProviderInfo(preSession);

        const sessionData = await db.getAndDeleteSession(sid);
        if (!sessionData) return res.status(403).json({ ok: false, error: 'Link này đã được sử dụng hoặc đã hết hạn.' });

        const { user_id, provider } = sessionData;
        let newBalance;
        try {
            newBalance = await db.updateCoins(user_id, reward);
        } catch (e) {
            // Cộng xu lỗi: tạo lại session để user thử lại thay vì mất thưởng.
            // Proof chưa bị tiêu ở bước này nên user không phải giải lại Acapcha.
            await db.createSession(sid, user_id, provider).catch(() => {});
            throw e;
        }
        // Chỉ tiêu proof SAU KHI đã cộng xu thành công: nếu cộng xu/session lỗi thì
        // user vẫn dùng lại được proof (TTL 120s) thay vì bị kẹt phải giải lại từ đầu.
        for (const proof of proofs) {
            const consumed = await acapcha.consumeToken(proof).catch(() => null);
            if (!consumed) console.error('[redeem] không đánh dấu được proof đã dùng');
        }
        try {
            await db.updateLinkHistoryBySid(sid, {
                status: 'claimed', reward, claimed_at: new Date().toISOString(),
            });
        } catch (e) {
            console.error('[link-history] không cập nhật trạng thái đã nhận:', e.message);
        }
        let weeklyCount = 0;
        let period = null;
        try {
            period = await weekly.getLinkPeriod();
            weeklyCount = await db.incrementLinkCount(user_id, period);
            await storage.recordLink(user_id, provider, period);
        } catch (e) {
            console.error('[WEB] không cập nhật được BXH vượt link:', e.message);
        }
        await setRedeemMeta(sid, { ...meta, claimed: true });

        // Link publisher: tính 1 lượt hoàn thành cho nhiệm vụ advertisers đã ghép.
        if (String(provider) === 'publisher' && meta && meta.advertiserTaskId) {
            await db.updateAdvertisersTaskCompletion(meta.advertiserTaskId).catch(() => {});
        }

        // Luật ref mới: người mời nhận hoa hồng 6% từ số xu người được mời vừa nhận
        // khi vượt link. Khoản này cộng thêm cho người mời, không trừ của người vượt link.
        // Chỉ link task đi qua /redeem/claim mới tới đây — Google/Gmail task không bị tính.
        // Lỗi hoa hồng chỉ log, không làm hỏng giao dịch người vừa vượt link đã nhận xu.
        let commissionInfo = { commission: 0, inviterKey: '' };
        try {
            commissionInfo = await invites.creditLinkCommission({
                sourceId: `link:${sid}`,
                inviteeKey: user_id,
                coins: reward,
            });
        } catch (e) {
            console.error('[invite] hoa hồng link task thất bại:', e.message);
        }

        hook('bot:link:redeemed', {
            sid, userKey: user_id, provider, providerName,
            reward, bonus, newBalance, weeklyCount, period,
            commission: commissionInfo.commission || 0,
            inviterKey: commissionInfo.inviterKey || '',
        });
        console.log(`[WEB] User ${user_id} vượt link ${provider}. +${reward} xu. Số dư: ${newBalance} | tuần này: ${weeklyCount}${commissionInfo.commission ? ` | hoa hồng người mời ${commissionInfo.inviterKey}: +${commissionInfo.commission} xu` : ''}`);
        return res.json({
            ok: true,
            reward,
            bonus,
            commission: commissionInfo.commission || 0,
            inviterKey: commissionInfo.inviterKey || '',
            newBalance,
            weeklyCount,
            providerName,
            webUrl: meta.webUrl || redeemWebBase(req),
        });
    } catch (error) {
        console.error('[redeem] lỗi nhận xu:', error);
        return res.status(500).json({ ok: false, error: 'Lỗi Server khi nhận xu.' });
    }
});

// Nạp cấu hình kinh tế. Migration x10 KHÔNG chạy ở đây — admin bấm tay trong Admin Hub.
// Test import chỉ cần route, không nạp cấu hình.
if (RUN_AS_MAIN) {
    economy.load().then(() => {
        console.log('[economy] đã nạp cấu hình kinh tế.');
    }).catch(e => console.error('[economy] load lỗi:', e.message));
}

const server = RUN_AS_MAIN
    ? app.listen(PORT, () => console.log(`\n✅ Web Server đang chạy: http://localhost:${PORT}`))
    : null;
if (server) {
    // Chống slowloris / kết nối treo.
    server.requestTimeout = 30 * 1000;
    server.headersTimeout = 20 * 1000;
    server.keepAliveTimeout = 10 * 1000;
}

// Trả thưởng bảng xếp hạng vượt link tự động vào Chủ nhật hàng tuần (giờ VN)
async function runWeeklyPayoutWithHook(source) {
    try {
        // Thưởng Gmail tuần chạy trước khi kỳ link được reset (dùng chung một kỳ).
        if (await weekly.isPayoutDue()) {
            try {
                const gmailResult = await gmailTasks.runWeeklyGmailPayout();
                hook('bot:weekly:gmail', { source, result: gmailResult });
            } catch (e) {
                // Lỗi thưởng Gmail không được chặn thưởng link.
                console.error('[weekly] lỗi thưởng Gmail:', e.message);
                hook('bot:weekly:gmail:error', { source, error: e.message });
            }
        }
        const result = await weekly.runWeeklyPayout();
        hook('bot:weekly:payout', { source, result });
        return result;
    } catch (e) {
        hook('bot:weekly:payout:error', { source, error: e.message });
        throw e;
    }
}
// Lịch trả thưởng + dọn link-history + probe IP chỉ chạy khi khởi động thật.
// Test import server.js thì bỏ qua để không đụng DB/mạng.
if (RUN_AS_MAIN) {
setInterval(() => {
    runWeeklyPayoutWithHook('auto').catch(e => console.error('[weekly] lỗi:', e.message));
}, WEEKLY_PAYOUT_INTERVAL_MS);
runWeeklyPayoutWithHook('startup').catch(e => console.error('[weekly] lỗi:', e.message));

// Lịch sử link chỉ tồn tại đến 00:00 giờ VN hôm sau.
setInterval(() => {
    db.deleteExpiredLinkHistory().catch(e => console.error('[link-history] cleanup lỗi:', e.message));
}, 60 * 1000);

// In IP outbound mỗi lần khởi động (để đưa vào whitelist) + thử xem KingDev có bị Cloudflare chặn không
(async () => {
    try {
        // Env ưu tiên; không có thì gọi 1 lần rồi cache KV cho Admin → Dịch vụ đọc lại.
        const envIp = hostIp.fromEnv();
        if (envIp) {
            await hostIp.remember(envIp.ip, envIp.source);
            console.log(`[IP] IP public từ ${envIp.source}: ${envIp.ip}`);
        } else {
            const ip = await (await fetch('https://api.ipify.org?format=json')).json();
            await hostIp.remember(ip.ip);
            console.log(`[IP] IP outbound hiện tại: ${ip.ip}`);
        }
    } catch (e) { console.log('[IP] Không lấy được IP:', e.message); }
    try {
        const r = await fetch(HANAMI_URL, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
            body: JSON.stringify({ token: 'probe', cloud_id: 'VM', input_data: 'probe' })
        });
        const t = await r.text();
        console.log(`[IP] Thử Hanami: HTTP ${r.status} - ${t.trim().startsWith('{') ? 'JSON (không bị chặn)' : 'HTML (bị Cloudflare chặn)'}`);
    } catch (e) { console.log('[IP] Thử Hanami lỗi:', e.message); }
})();
} // end RUN_AS_MAIN (weekly payout + link-history + IP probe)

// Chỉ dựng bot/handler/scheduler khi chạy thật; test chỉ require app HTTP ở trên.
if (RUN_AS_MAIN) {
// ==========================================
// PHẦN 2: DISCORD BOT
// ==========================================
// ===== ADMIN: Owner (env ADMIN_DISCORD_ID) + admin cấp bằng /op (bảng admins) =====
async function isAdmin(userId) {
    if (getAdminIds().includes(userId)) return true;
    try { return await db.isAdmin(userId); } catch (e) { console.error('[admin] không đọc được bảng admins:', e.message); return false; }
}

/**
 * Admin thật hoặc người được gán role quản lý (seller/giftcode/appeal/topup manager).
 * Chỉ đọc web user đã liên kết Discord, không tự tạo tài khoản mới.
 */
async function hasDiscordAdminRole(discordUserId, role) {
    if (await isAdmin(discordUserId)) return true;
    try {
        const users = await db.getWebUsersByDiscordIds([String(discordUserId)]);
        const webUser = users && users[0];
        return webUser ? await web.hasAdminRole(webUser, role) : false;
    } catch (e) {
        console.error('[roles] kiểm tra quyền lỗi:', e.message);
        return false;
    }
}

// ===== BAN TẠM: lưu hàng đợi trong KV, tự unban khi hết hạn =====
const TEMPBAN_INDEX_KEY = 'tempban_index';
const TEMPBAN_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/** "10m" / "2h" / "3d" / "1d12h" -> { ms, label }; tối đa 30 ngày. */
function parseBanDuration(value) {
    // Dùng chung parser với web; label tính theo ms đã clamp tối đa 30 ngày.
    const parsed = accountBans.parseDuration(value);
    return parsed ? { ms: parsed.ms, label: parsed.label } : null;
}

async function readTempBans() {
    try {
        const raw = await db.getKv(TEMPBAN_INDEX_KEY);
        const list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list.filter(x => x && x.guildId && x.userId && Number(x.until)) : [];
    } catch (e) { return []; }
}

async function writeTempBans(list) {
    // Giữ 500 bản ghi MỚI nhất (slice đầu sẽ bỏ mất mục vừa thêm).
    await db.setKv(TEMPBAN_INDEX_KEY, JSON.stringify((list || []).slice(-500)));
}

async function addTempBan(guildId, userId, until, reason, by) {
    const list = (await readTempBans()).filter(x => !(x.guildId === guildId && x.userId === userId));
    list.push({ guildId, userId, until, reason: String(reason || '').slice(0, 300), by, at: Date.now() });
    await writeTempBans(list);
}

/** Unban các mục đã hết hạn; lỗi mạng thì giữ lại để lần sau thử tiếp. */
async function processTempBans() {
    const list = await readTempBans();
    if (!list.length) return;
    const now = Date.now();
    const keep = [];
    for (const entry of list) {
        if (entry.until > now) { keep.push(entry); continue; }
        try {
            const guild = client.guilds.cache.get(entry.guildId);
            if (guild) await guild.members.unban(entry.userId, `Hết hạn ban tạm${entry.reason ? ` · ${entry.reason}` : ''}`.slice(0, 500));
        } catch (e) {
            if (!/unknown ban/i.test(e.message || '')) {
                console.error('[tban] lỗi unban:', e.message);
                if (entry.until > now - 60 * 60 * 1000) { keep.push(entry); continue; }
            }
        }
        // Hết ban tạm: dọn luôn khoá tài khoản (isLocked cũng tự coi là hết hạn).
        await accountBans.unlockIdentity(entry.userId).catch(() => {});
    }
    await writeTempBans(keep);
}

/**
 * Terminal admin: chạy lệnh của bot/web (không phải shell).
 * Trả { ok, output }. Dùng chung helper với các lệnh Discord.
 */
async function runBotTerminal(line, webUser) {
    const parts = String(line || '').trim().replace(/^\//, '').split(/\s+/).filter(Boolean);
    const cmd = String(parts.shift() || '').toLowerCase();
    const ok = (output) => ({ ok: true, output: String(output ?? '') });
    const fail = (output) => ({ ok: false, output: String(output ?? '') });
    const guild = client.guilds.cache.first();
    const actorId = String((webUser && (webUser.discord_id || webUser.id)) || 'terminal');
    const isId = (value) => /^\d{15,25}$/.test(String(value || ''));

    try {
        if (!cmd || cmd === 'help') {
            return ok([
                'Lệnh bot/web:',
                '  status                        trạng thái bot Discord',
                '  restart                       khởi động lại Discord client',
                '  op <id> / unop <id>            cấp / thu hồi quyền admin',
                '  coins <id> <set|cong|tru> <n>  đặt / cộng / trừ xu',
                '  gen <số lượng> <xu>           tạo giftcode dùng 1 lần',
                '  seller list | seller trust <id>',
                '  hanamishop <product_id> [quantity]  mua account Hanami, chờ đơn xong',
                '  ban <id> [lý do]              ban vĩnh viễn',
                '  tban <id> <10m|2h|3d> [lý do]  ban tạm thời',
                '  uban <id> [lý do]             bỏ ban',
            ].join('\n'));
        }
        if (cmd === 'status') {
            return ok([
                `Tài khoản: ${client.user ? client.user.tag : '(chưa đăng nhập)'}`,
                `Ping: ${client.ws ? client.ws.ping : '?'} ms`,
                `Uptime: ${Math.floor((client.uptime || 0) / 1000)}s`,
                `Servers: ${client.guilds.cache.size} · Channels: ${client.channels.cache.size}`,
            ].join('\n'));
        }
        if (cmd === 'restart') {
            const result = await restartBot();
            return result.ok === false ? fail(result.message) : ok(result.message);
        }
        if (cmd === 'op' || cmd === 'unop') {
            const id = parts[0];
            if (!isId(id)) return fail('Cú pháp: op <id> hoặc unop <id>');
            if (cmd === 'op') await db.addAdmin(id, actorId);
            else await db.removeAdmin(id);
            return ok(`${cmd === 'op' ? 'Đã cấp' : 'Đã thu hồi'} quyền admin cho ${id}.`);
        }
        if (cmd === 'coins') {
            const [id, action, rawAmount] = parts;
            const amount = Math.abs(parseInt(rawAmount, 10));
            if (!isId(id) || !['set', 'cong', 'tru'].includes(action) || !Number.isFinite(amount)) {
                return fail('Cú pháp: coins <id> <set|cong|tru> <số xu>');
            }
            const current = await db.getCoins(id);
            let delta;
            if (action === 'set') delta = amount - current;
            else if (action === 'cong') delta = amount;
            else delta = -Math.min(amount, current);
            if (delta !== 0) await db.updateCoins(id, delta);
            const next = await db.getCoins(id);
            return ok(`${id}: ${current} -> ${next} xu`);
        }
        if (cmd === 'gen') {
            const count = parseInt(parts[0], 10) || 0;
            const amount = parseInt(parts[1], 10) || 0;
            if (count < 1 || count > 50 || amount <= 0) return fail('Cú pháp: gen <1-50> <xu>');
            const codes = [];
            for (let i = 0; i < count; i += 1) {
                const code = generateGiftCode();
                await db.createGiftCode(code, amount);
                codes.push(`${code} (${amount} xu)`);
            }
            return ok(codes.join('\n'));
        }
        if (cmd === 'seller') {
            const [sub, id] = parts;
            if (sub === 'trust') {
                if (!isId(id)) return fail('Cú pháp: seller trust <id>');
                const result = await approveSellerSafe(id, actorId);
                const status = result && (result.status || (result.seller && result.seller.status));
                return ok(`Đã duyệt seller ${id}${status ? ` (${status})` : ''}.`);
            }
            const rows = await listSellersSafe();
            return ok(rows.slice(0, 30)
                .map((row, i) => `${i + 1}. ${row.user_id || row.discord_id || row.id || '?'} · ${row.status || 'pending'}`)
                .join('\n') || 'Chưa có seller.');
        }
        if (cmd === 'ban' || cmd === 'tban' || cmd === 'uban') {
            if (!client.isReady()) {
                return fail(`Bot đang không kết nối Discord (WS status=${client.ws?.status ?? '?'}). Thử lại sau hoặc khởi động lại bot.`);
            }
            if (!guild) return fail('Bot chưa tham gia server nào.');
            const [targetId, ...tail] = parts;
            if (!isId(targetId)) return fail('Cần ID Discord hợp lệ.');
            if (cmd === 'uban') {
                await guild.members.unban(targetId, `${tail.join(' ') || 'Không có lý do'} · bởi ${actorId}`.slice(0, 500));
                await accountBans.unlockIdentity(targetId).catch(() => {});
                return ok(`Đã bỏ ban ${targetId} ở ${guild.name} và mở khoá tài khoản.`);
            }
            if (cmd === 'tban') {
                const duration = parseBanDuration(tail.shift());
                if (!duration) return fail('Cú pháp: tban <id> <10m|2h|3d> [lý do]');
                const reason = tail.join(' ') || 'Không có lý do';
                await guild.members.ban(targetId, { reason: `${reason} · tban ${duration.label} · bởi ${actorId}`.slice(0, 500) });
                const until = Date.now() + duration.ms;
                await addTempBan(guild.id, targetId, until, reason, actorId);
                await accountBans.lockIdentity(targetId, until, reason, actorId).catch(() => {});
                return ok(`Đã ban tạm ${targetId} trong ${duration.label} ở ${guild.name} và khoá tài khoản. Hết hạn: ${new Date(until).toISOString()}`);
            }
            const reason = tail.join(' ') || 'Không có lý do';
            await guild.members.ban(targetId, { reason: `${reason} · bởi ${actorId}`.slice(0, 500) });
            await accountBans.lockIdentity(targetId, null, reason, actorId).catch(() => {});
            return ok(`Đã ban ${targetId} ở ${guild.name} và khoá tài khoản.`);
        }
        if (cmd === 'hanamishop') {
            const [productId, qty] = parts;
            if (!productId) return fail('Cú pháp: hanamishop <product_id> [quantity]');
            const order = await services.buyHanamiProduct({ productId, quantity: Number(qty) || 1 });
            if (!order.orderId) return fail('Hanami không trả order_id.');
            const done = await services.waitHanamiOrder(order.orderId, { timeoutMs: 45000 });
            const accounts = Array.isArray(done.accounts) ? done.accounts : [];
            return ok(`Đơn ${done.order_id || order.orderId} · ${done.status || 'pending'}${done.description ? ` · ${done.description}` : ''}\n${accounts.join('\n') || '(chưa có account, kiểm tra lại sau)'}`);
        }
        return fail(`Không rõ lệnh "${cmd}". Gõ "help".`);
    } catch (error) {
        return fail(`Lỗi: ${error.message}`);
    }
}
runBotTerminalRef = runBotTerminal;

// ===== MARKETPLACE: tỷ giá, ACOIN, seller (mọi helper đều có fallback) =====
function toNonNegativeInt(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

async function readJsonKv(key, fallback) {
    try {
        const raw = await db.getKv(key);
        if (!raw) return fallback;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return parsed === undefined || parsed === null ? fallback : parsed;
    } catch (e) {
        return fallback;
    }
}

async function getExchangeRateSafe() {
    let raw = null;
    if (typeof marketplace.getExchangeRate === 'function') {
        try { raw = await marketplace.getExchangeRate(); } catch (e) { /* fallback KV */ }
    }
    if (raw === null || raw === undefined) {
        try { raw = await db.getKv('exchange_coin_per_acoin'); } catch (e) { /* dùng mặc định */ }
    }
    const rate = toNonNegativeInt(raw, DEFAULT_EXCHANGE_RATE);
    return rate >= 1 ? rate : DEFAULT_EXCHANGE_RATE;
}

async function readAcoinSafe(discordId) {
    if (typeof marketplace.getAcoin === 'function') {
        try { return toNonNegativeInt(await marketplace.getAcoin(discordId)); } catch (e) { /* thử nguồn khác */ }
    }
    if (typeof db.getAcoin === 'function') {
        try { return toNonNegativeInt(await db.getAcoin(discordId)); } catch (e) { /* fallback KV */ }
    }
    return toNonNegativeInt(await db.getKv(`${ACOIN_KV_PREFIX}${discordId}`));
}

async function adjustAcoin(discordId, delta) {
    const change = Number(delta) || 0;
    // Ưu tiên hàm dùng chung của marketplace để không lệch bảng acoin_balances.
    if (typeof marketplace.adjustAcoin === 'function') {
        try {
            return toNonNegativeInt(await marketplace.adjustAcoin(discordId, change), await readAcoinSafe(discordId));
        } catch (e) {
            console.error('[acoin] marketplace.adjustAcoin lỗi:', e.message);
        }
    }
    if (typeof db.updateAcoin === 'function') {
        const next = await db.updateAcoin(discordId, change);
        return toNonNegativeInt(next, await readAcoinSafe(discordId));
    }
    // Fallback khi DB chưa có helper ACOIN.
    const current = await readAcoinSafe(discordId);
    const next = Math.max(0, current + change);
    await db.setKv(`${ACOIN_KV_PREFIX}${discordId}`, String(next));
    return next;
}

async function readSellerSafe(discordId) {
    if (typeof marketplace.getSeller === 'function') {
        try {
            const row = await marketplace.getSeller(discordId);
            if (row) return row;
        } catch (e) { console.error('[seller] marketplace.getSeller lỗi:', e.message); }
    }
    if (typeof db.getSeller === 'function') {
        try {
            const row = await db.getSeller(discordId);
            if (row) return row;
        } catch (e) { /* fallback KV */ }
    }
    return await readJsonKv(`bot_seller:${discordId}`, null);
}

async function writeSellerSafe(discordId, patch) {
    const current = await readSellerSafe(discordId);
    const record = { ...(current || {}), ...patch, user_id: String(discordId), updated_at: new Date().toISOString() };
    if (!record.created_at) record.created_at = record.updated_at;
    if (typeof db.upsertSeller === 'function') {
        try {
            const saved = await db.upsertSeller(record);
            if (saved) return saved;
        } catch (e) { console.error('[seller] upsert lỗi:', e.message); }
    }
    if (current && typeof db.updateSeller === 'function') {
        try {
            const saved = await db.updateSeller(discordId, patch);
            if (saved) return saved;
        } catch (e) { console.error('[seller] update lỗi:', e.message); }
    }
    // Fallback KV: index + record (không đụng vào key của marketplace module).
    const ids = await readJsonKv(BOT_SELLER_INDEX_KEY, []);
    const list = Array.isArray(ids) ? ids : [];
    if (!list.includes(String(discordId))) list.push(String(discordId));
    await db.setKv(`bot_seller:${discordId}`, JSON.stringify(record));
    await db.setKv(BOT_SELLER_INDEX_KEY, JSON.stringify(list));
    return record;
}

async function listSellersSafe() {
    if (typeof marketplace.listSellers === 'function') {
        try {
            const rows = await marketplace.listSellers();
            if (Array.isArray(rows)) return rows;
        } catch (e) { console.error('[seller] marketplace.listSellers lỗi:', e.message); }
    }
    for (const method of ['getSellers', 'listSellers']) {
        if (typeof db[method] === 'function') {
            try {
                const rows = await db[method]();
                if (Array.isArray(rows)) return rows;
            } catch (e) { console.error(`[seller] ${method} lỗi:`, e.message); }
        }
    }
    const ids = await readJsonKv(BOT_SELLER_INDEX_KEY, []);
    const list = Array.isArray(ids) ? ids : [];
    const rows = await Promise.all(list.map(id => readJsonKv(`bot_seller:${id}`, null)));
    return rows.filter(Boolean);
}

async function requestSellerSafe(discordId) {
    if (typeof marketplace.requestSeller === 'function') {
        try {
            const res = await marketplace.requestSeller(discordId);
            // Trả cả { ok:false } (vd hết slot) để không fallback tạo pending.
            if (res) return res;
        } catch (e) { console.error('[seller] requestSeller lỗi:', e.message); }
    }
    const current = await readSellerSafe(discordId);
    if (current && String(current.status) === 'active') {
        return { ok: true, status: 'active', seller: current };
    }
    const seller = await writeSellerSafe(discordId, { status: 'pending' });
    return { ok: true, status: 'pending', seller };
}

async function approveSellerSafe(discordId, adminId) {
    let approved = null;
    if (typeof marketplace.approveSeller === 'function') {
        try { approved = await marketplace.approveSeller(discordId, adminId); } catch (e) { console.error('[seller] approveSeller lỗi:', e.message); }
    }
    const isActive = approved && approved.ok !== false && String((approved.seller || {}).status || 'active') === 'active';
    if (isActive) return approved;
    // Chưa gửi yêu cầu / approve thất bại vẫn được trust: tạo seller active luôn.
    const seller = await writeSellerSafe(discordId, { status: 'active', approved_by: adminId });
    return { ok: true, status: 'active', seller, fallback: true };
}

async function runMarketplaceMaintenance(source = 'manual') {
    if (typeof marketplace.runMaintenance !== 'function') return null;
    const result = await marketplace.runMaintenance();
    console.log(`[marketplace] maintenance (${source}):`, result);
    return result;
}

// ===== BẢNG XẾP HẠNG COIN QUA WEBHOOK =====
async function updateLeaderboard() {
    const url = process.env.LEADERBOARD_WEBHOOK_URL;
    if (!url) return;
    try {
        const top = await db.getTopCoins(10);
        const medals = ['🥇', '🥈', '🥉'];
        const lines = top.length
            ? top.map((u, i) => `${medals[i] || `**${i + 1}.**`} <@${u.user_id}> — **${Number(u.balance).toLocaleString('en-US')}** xu`)
            : ['Chưa có ai trong bảng xếp hạng.'];
        const payload = {
            allowed_mentions: { parse: [] },
            embeds: [{
                title: '🏆 Bảng xếp hạng Coin',
                description: lines.join('\n'),
                color: 0xF1C40F,
                footer: { text: 'Cập nhật mỗi 10 phút' },
                timestamp: new Date().toISOString()
            }]
        };
        const headers = { 'Content-Type': 'application/json' };
        let msgId = null;
        try { msgId = await db.getKv('leaderboard_message_id'); } catch (e) { console.error('[BXH] không đọc được bảng kv:', e.message); }

        if (msgId) {
            const res = await fetch(`${url}/messages/${msgId}`, { method: 'PATCH', headers, body: JSON.stringify(payload) });
            if (res.ok) return;
            if (res.status !== 404) return console.error(`[BXH] sửa tin nhắn lỗi HTTP ${res.status}`);
        }
        const res = await fetch(`${url}?wait=true`, { method: 'POST', headers, body: JSON.stringify(payload) });
        if (!res.ok) return console.error(`[BXH] gửi webhook lỗi HTTP ${res.status}`);
        const msg = await res.json();
        try { await db.setKv('leaderboard_message_id', msg.id); } catch (e) { console.error('[BXH] không lưu được message id (bảng kv):', e.message); }
    } catch (e) {
        console.error('[BXH] lỗi cập nhật bảng xếp hạng:', e.message);
    }
}

client.on('shardResume', (id, r) => { console.log(`[BOT] Shard ${id} resume OK (${r} events).`); });
client.on('messageCreate', async (message) => {
    // User bị khoá: bỏ qua tin nhắn, không xử lý/không phản hồi.
    if (message.author && !message.author.bot) {
        const lockInfo = await accountBans.findLockForDiscord(message.author.id).catch(() => null);
        if (lockInfo) return;
    }
    hook('bot:message', {
        id: message.id, authorId: message.author && message.author.id,
        channelId: message.channelId, guildId: message.guildId,
        content: message.content, isBot: !!(message.author && message.author.bot),
    });
});

client.once('clientReady', async () => {
    hook('bot:ready', { botId: client.user.id, username: client.user.username, at: new Date().toISOString() });
    // Tự dọn xu Gmail bị kẹt ở key web_<id> sau khi user đã /connect.
    try {
        const reconciled = await gmailTasks.reconcileAll();
        if (reconciled.moved > 0) {
            console.log(`[gmail] tự dọn ${reconciled.moved} xu kẹt cho ${reconciled.users} user`);
        }
    } catch (e) {
        console.error('[gmail] reconcile lúc khởi động:', e.message);
    }
    // Admin gửi thông báo từ web -> bot đăng lên kênh thông báo (không cần webhook).
    notifications.setDiscordSender(async (message) => {
        // CHỈ gửi 1 kênh thông báo: env -> kênh tên "thông báo" -> webhook -> lỗi.
        const webhookUrl = String(process.env.ANNOUNCEMENT_WEBHOOK_URL || '').trim();
        const sendWebhook = async () => {
            const res = await fetch(`${webhookUrl}?wait=true`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }),
            });
            if (!res.ok) throw new Error(`Webhook thông báo lỗi HTTP ${res.status}.`);
            return { sent: 1, channel: 'webhook' };
        };
        const isUsableTextChannel = ch => ch && ch.isTextBased()
            && ![ChannelType.DM, ChannelType.GroupDM, ChannelType.GuildForum].includes(ch.type);
        const canSend = ch => {
            const perms = ch && ch.permissionsFor(client.user);
            return !!(perms && perms.has([PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages]));
        };

        // Ưu tiên ID (env hoặc mặc định): fetch thẳng theo ID, KHÔNG phụ thuộc cache kênh
        // (cache có thể trống ngay sau khi bot vào guild hoặc kênh mới tạo).
        const wantedId = announcementChannelId(process.env.ANNOUNCEMENT_CHANNEL_ID);
        let idProblem = '';
        let directChannel = null;
        let fetchError = null;
        try {
            directChannel = await client.channels.fetch(wantedId);
        } catch (e) {
            fetchError = e;
        }
        if (!directChannel) {
            idProblem = `Không tìm thấy kênh thông báo ${wantedId}: bot chưa vào server chứa kênh, ID sai hoặc kênh đã bị xoá${fetchError ? ` (${String(fetchError.message || fetchError).slice(0, 120)})` : ''}.`;
        } else if (!isUsableTextChannel(directChannel)) {
            idProblem = `Kênh thông báo ${wantedId} không phải kênh text.`;
        } else if (!canSend(directChannel)) {
            idProblem = `Bot không có quyền Xem kênh/Gửi tin nhắn trong kênh ${wantedId} (kiểm tra quyền kênh hoặc bot đã vào server chưa).`;
        } else {
            const sent = await directChannel.send({ content: message, allowedMentions: { parse: [] } });
            return { sent: 1, channelId: directChannel.id, channelName: directChannel.name, messageId: sent.id };
        }

        // ID lỗi/không gửi được: dò kênh tên "thông báo"/"announcement" rồi webhook.
        const channels = new Map();
        const collect = ch => {
            if (!isUsableTextChannel(ch)) return;
            channels.set(ch.id, ch);
        };
        for (const ch of client.channels.cache.values()) collect(ch);
        for (const guild of client.guilds.cache.values()) {
            try {
                const fetched = await guild.channels.fetch();
                for (const ch of fetched.values()) collect(ch);
            } catch (e) { /* bỏ qua guild không fetch được */ }
        }
        const decision = chooseAnnouncementTarget({
            channels: [...channels.values()],
            channelId: '',
            webhookUrl,
            canSend,
        });
        if (decision.channel) {
            const sent = await decision.channel.send({ content: message, allowedMentions: { parse: [] } });
            return { sent: 1, channelId: decision.channel.id, channelName: decision.channel.name, messageId: sent.id };
        }
        if (decision.webhook) return { ...(await sendWebhook()), warning: idProblem || undefined };
        throw new Error(idProblem || decision.error);
    });
    // Mô tả lệnh đọc cùng cấu hình kinh tế/provider với web (Admin Hub → Kinh tế).
    await economy.load().catch(e => console.error('[economy] không load được khi đăng ký lệnh:', e.message));
    const econNow = economy.snapshot();
    const priceNow = econNow.deviceCosts;
    const linkDesc = Object.values(linkProviders.PROVIDERS)
        .map(p => `${p.name} ${p.reward} xu`).join(', ');
    const linkChoices = Object.values(linkProviders.PROVIDERS)
        .map(p => ({ name: `${p.name} — ${p.reward} xu`, value: p.id }));

    const commands = [
        new SlashCommandBuilder().setName('getlink').setDescription(`Lấy link nhận xu (${linkDesc})`.slice(0, 100))
            .addStringOption(opt => opt.setName('provider').setDescription('Chọn dịch vụ rút gọn link').addChoices(linkChoices).setRequired(false)),
        new SlashCommandBuilder().setName('publisher').setDescription('Link rút gọn Publisher (tạo link cho người khác vượt rồi chuyển hướng về link gốc)')
            .addSubcommand(sub => sub.setName('tao').setDescription('Tạo link rút gọn mới')
                .addStringOption(o => o.setName('url').setDescription('Link gốc (http/https)').setRequired(true))
                .addStringOption(o => o.setName('ten').setDescription('Tên gợi nhớ (tuỳ chọn)').setRequired(false)))
            .addSubcommand(sub => sub.setName('danhsach').setDescription('Xem danh sách link rút gọn của bạn'))
            .addSubcommand(sub => sub.setName('xoa').setDescription('Xoá link rút gọn theo mã')
                .addStringOption(o => o.setName('ma').setDescription('Mã link (vd: a1b2c3d)').setRequired(true)))
            .addSubcommand(sub => sub.setName('kiemtra').setDescription('Kiểm tra số lượt vượt của 1 link')
                .addStringOption(o => o.setName('ma').setDescription('Mã link (hoặc dán link /p/...)').setRequired(true)))
            .addSubcommand(sub => sub.setName('thongke').setDescription('Thống kê link rút gọn của bạn')),
        new SlashCommandBuilder().setName('tasks').setDescription('Xem tiến độ nhiệm vụ vượt link hôm nay'),
        new SlashCommandBuilder().setName('vmosfree').setDescription('Lấy 1 VMOS free mỗi ngày (cần vượt 1 link hôm nay)'),
        new SlashCommandBuilder().setName('cloudstatus').setDescription('Xem trạng thái VMOS / VSPhone / UGPhone như web'),
        new SlashCommandBuilder().setName('cloudphone_status').setDescription('Xem trạng thái cloudphone như web (VMOS / VSPhone / UGPhone)')
            .addBooleanOption(o => o.setName('lam_moi').setDescription('Bỏ cache, gọi lại API ngay').setRequired(false)),
        new SlashCommandBuilder().setName('theme').setDescription('Đổi giao diện web (Bubble / Classic)')
            .addStringOption(o => o.setName('kieu').setDescription('Chọn giao diện').setRequired(true)
                .addChoices({ name: 'Bubble Interface', value: 'bubble' }, { name: 'Classic', value: 'classic' })),
        new SlashCommandBuilder().setName('username').setDescription('Đổi tên tài khoản web đã liên kết Discord')
            .addStringOption(o => o.setName('ten_moi').setDescription('Tên mới 3-24 ký tự, có chữ cái').setRequired(true)),
        new SlashCommandBuilder().setName('history').setDescription('Xem lịch sử mua hàng / chuyển xu / nạp coin / Gmail')
            .addStringOption(o => o.setName('loai').setDescription('Loại lịch sử').setRequired(true)
                .addChoices(
                    { name: 'Mua hàng', value: 'mua' },
                    { name: 'Chuyển xu', value: 'chuyen' },
                    { name: 'Nạp coin', value: 'topup' },
                    { name: 'Gmail', value: 'gmail' }
                )),
        new SlashCommandBuilder().setName('buy').setDescription('Mua sản phẩm trong shop bằng xu')
            .addStringOption(o => o.setName('item_id').setDescription('ID sản phẩm (xem /shop)').setRequired(true))
            .addIntegerOption(o => o.setName('soluong').setDescription('Số lượng (1-10)').setRequired(false).setMinValue(1).setMaxValue(10))
            .addStringOption(o => o.setName('loai').setDescription('Loại Gmail (subType) - chỉ dùng cho hàng API').setRequired(false)),
        new SlashCommandBuilder().setName('leaderboard').setDescription('Xem bảng xếp hạng xu, nạp tiền hoặc vượt link')
            .addStringOption(o => o.setName('loai').setDescription('Loại bảng xếp hạng').setRequired(true)
                .addChoices(
                    { name: 'Xu', value: 'coins' },
                    { name: 'Nạp ngân hàng', value: 'topup_bank' },
                    { name: 'Nạp thẻ', value: 'topup_card' },
                    { name: 'Giới thiệu bạn bè', value: 'invite' },
                    { name: 'Vượt link 7 ngày', value: 'week' },
                    { name: 'Vượt link tổng', value: 'all' }
                )),
        new SlashCommandBuilder().setName('wallpaper').setDescription('(Admin) Đổi ảnh nền web')
            .addStringOption(o => o.setName('url').setDescription('URL ảnh http(s), để trống để xem hiện tại').setRequired(false))
            .addBooleanOption(o => o.setName('xoa').setDescription('Đặt lại ảnh nền mặc định').setRequired(false)),
        new SlashCommandBuilder().setName('proxy').setDescription('(Admin) Xem / đổi proxy trạng thái cloud')
            .addStringOption(o => o.setName('proxy').setDescription('URL proxy mới, để trống để xem hiện tại').setRequired(false))
            .addBooleanOption(o => o.setName('xoa').setDescription('Xoá proxy đang dùng').setRequired(false)),
        new SlashCommandBuilder().setName('cookie').setDescription('(Admin) Cập nhật cookie mua nhanh dùng cho mua máy')
            .addStringOption(o => o.setName('cookie').setDescription('Cookie mới (không hiện lại nội dung)').setRequired(false))
            .addBooleanOption(o => o.setName('xoa').setDescription('Xoá cookie hiện tại').setRequired(false)),
        new SlashCommandBuilder().setName('reg').setDescription('Tạo tài khoản cloud nhanh (Panel chọn dịch vụ)'),
        new SlashCommandBuilder().setName('vi').setDescription('Xem số dư xu của bạn'),
        new SlashCommandBuilder().setName('gift').setDescription('Tạo giftcode từ ví của bạn (phí 3%)')
            .addIntegerOption(o => o.setName('xutat').setDescription('Số xu tặng').setRequired(true).setMinValue(10)),
        new SlashCommandBuilder().setName('code').setDescription('Nhập Gift Code để nhận xu')
            .addStringOption(o => o.setName('gift_code').setDescription('Mã quà tặng').setRequired(true)),
        new SlashCommandBuilder().setName('buycloud').setDescription('Mua máy Cloud (mọi provider 10 xu)')
            .addStringOption(o => o.setName('provider').setDescription('Loại cloud').setRequired(true)
                .addChoices(
                    { name: 'VMOS', value: 'VM_HANAMI' },
                    { name: 'VMOS (CTVM)', value: 'VM_CTVM' },
                    { name: 'VSPhone', value: 'VS_HANAMI' },
                    { name: 'UGPhone', value: 'UG_HANAMI' },
                    { name: 'UGPhone (UG)', value: 'UG' }
                ))
            .addStringOption(o => o.setName('server').setDescription('Khu vực (bắt buộc với UGPhone)').setRequired(false)
                .addChoices(
                    { name: 'Singapore', value: 'SG' }, { name: 'Hong Kong', value: 'HK' },
                    { name: 'Japan', value: 'JP' }, { name: 'Germany', value: 'DE' }, { name: 'US', value: 'US' }
                ))
            .addBooleanOption(o => o.setName('lay_link_share').setDescription('Lấy link share 12h sau khi mua (chỉ VM/VS)').setRequired(false)),
        new SlashCommandBuilder().setName('asynctas').setDescription(`Mua nhanh UGPhone (${priceNow.UG} xu)`.slice(0, 100))
            .addStringOption(o => o.setName('provider').setDescription('Chọn dịch vụ').setRequired(true)
                .addChoices(
                    { name: `UGPhone — ${priceNow.UG} xu`, value: 'UG' }
                )),
        new SlashCommandBuilder().setName('bypass').setDescription('Bypass link (chỉ trừ xu khi thành công)')
            .addStringOption(o => o.setName('provider').setDescription('Provider bypass (gõ để tìm)').setRequired(true).setAutocomplete(true))
            .addStringOption(o => o.setName('url').setDescription('URL cần bypass (nếu provider cần)').setRequired(false)),
        new SlashCommandBuilder().setName('withdraw').setDescription('Rút coin lấy thẻ Garena (gửi qua email)')
            .addStringOption(o => o.setName('hanhdong').setDescription('Tạo yêu cầu hoặc xem lịch sử').setRequired(true)
                .addChoices({ name: 'Tạo yêu cầu', value: 'tao' }, { name: 'Lịch sử', value: 'lichsu' }))
            .addStringOption(o => o.setName('menhgia').setDescription('Mệnh giá VND (vd 20000)').setRequired(false))
            .addStringOption(o => o.setName('email').setDescription('Email nhận thẻ').setRequired(false)),
        new SlashCommandBuilder().setName('donate').setDescription('Yêu cầu donate trong cộng đồng')
            .addStringOption(o => o.setName('hanhdong').setDescription('Tạo / xem / huỷ / donate').setRequired(true)
                .addChoices(
                    { name: 'Tạo yêu cầu', value: 'tao' }, { name: 'Danh sách', value: 'xem' },
                    { name: 'Huỷ', value: 'huy' }, { name: 'Donate', value: 'donate' }
                ))
            .addIntegerOption(o => o.setName('sotien').setDescription('Số coin').setRequired(false).setMinValue(1))
            .addStringOption(o => o.setName('noidung').setDescription('Nội dung (khi tạo)').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('ID yêu cầu (khi huỷ/donate)').setRequired(false)),
        new SlashCommandBuilder().setName('devapi').setDescription('Developer API: token + IP whitelist')
            .addStringOption(o => o.setName('hanhdong').setDescription('Xem token hoặc đặt IP').setRequired(true)
                .addChoices({ name: 'Xem token', value: 'token' }, { name: 'Đặt IP', value: 'ip' }))
            .addStringOption(o => o.setName('ips').setDescription('Danh sách IP/CIDR, cách nhau dấu phẩy').setRequired(false)),
        new SlashCommandBuilder().setName('shop').setDescription('Xem danh sách hàng hoá và giá trong shop'),
        new SlashCommandBuilder().setName('connect').setDescription('Liên kết tài khoản web với Discord để đồng bộ coin')
            .addStringOption(o => o.setName('token').setDescription('Token 64 ký tự lấy trong mục Hồ sơ trên web').setRequired(true)),
        new SlashCommandBuilder().setName('disconnect').setDescription('Huỷ liên kết Discord với tài khoản web')
            .addStringOption(o => o.setName('giu_coin').setDescription('Nơi giữ/gộp coin sau khi huỷ (mặc định Discord)').setRequired(false)
                .addChoices(
                    { name: 'Discord (mặc định)', value: 'discord' },
                    { name: 'Tài khoản web', value: 'web' }
                )),
        new SlashCommandBuilder().setName('token').setDescription('Lấy token đăng nhập web có hạn của tài khoản Discord này'),
        new SlashCommandBuilder().setName('2fa').setDescription('2FA: xem mã, setup, bật/tắt như mục Hồ sơ trên web')
            .addStringOption(o => o.setName('hanhdong').setDescription('Thao tác 2FA').setRequired(false)
                .addChoices(
                    { name: 'Xem mã hiện tại', value: 'code' },
                    { name: 'Xem trạng thái', value: 'status' },
                    { name: 'Tạo secret mới', value: 'setup' },
                    { name: 'Xem secret', value: 'secret' },
                    { name: 'Bật 2FA', value: 'enable' },
                    { name: 'Tắt 2FA', value: 'disable' }
                ))
            .addStringOption(o => o.setName('xacnhan').setDescription('Mã 6 chữ số để bật/tắt 2FA').setRequired(false)),
        new SlashCommandBuilder().setName('topup').setDescription('Nạp coin qua thẻ/ngân hàng, xem lịch sử như web')
            .addStringOption(o => o.setName('hanhdong').setDescription('Thao tác nạp coin').setRequired(true)
                .addChoices(
                    { name: 'Xem cấu hình', value: 'cauhinh' },
                    { name: 'Gửi thẻ cào', value: 'the' },
                    { name: 'Lấy mã ngân hàng', value: 'nganhang' },
                    { name: 'Kiểm tra mã ngân hàng', value: 'kiemtra' },
                    { name: 'Lịch sử nạp', value: 'lichsu' }
                ))
            .addStringOption(o => o.setName('code').setDescription('Mã thẻ / mã nạp ngân hàng').setRequired(false))
            .addStringOption(o => o.setName('serial').setDescription('Serial thẻ cào').setRequired(false))
            .addStringOption(o => o.setName('telco').setDescription('Nhà mạng (VIETTEL, MOBIFONE...)').setRequired(false))
            .addIntegerOption(o => o.setName('sotien').setDescription('Mệnh giá VND (tối thiểu 10000)').setRequired(false).setMinValue(10000)),
        new SlashCommandBuilder().setName('thongbao').setDescription('Xem thông báo hệ thống đang áp dụng trên web'),
        new SlashCommandBuilder().setName('hub').setDescription('(Admin) Thao tác Admin Hub trên Discord (đồng bộ web)')
            .addStringOption(o => o.setName('nhom').setDescription('Nhóm quản lý').setRequired(true)
                .addChoices(
                    { name: 'Tổng quan', value: 'tongquan' },
                    { name: 'Kinh tế', value: 'kinhte' },
                    { name: 'Gmail', value: 'gmail' },
                    { name: 'Thông báo', value: 'thongbao' },
                    { name: 'Shop', value: 'shop' },
                    { name: 'Plugin', value: 'plugin' },
                    { name: 'Nạp coin', value: 'napcoin' },
                    { name: 'Thưởng tuần', value: 'tuan' },
                    { name: 'Ảnh nền', value: 'nen' },
                    { name: 'Link mạng xã hội', value: 'mangxa' },
                    { name: 'Cookie ASYNCTAS', value: 'cookie' },
                    { name: 'Proxy trạng thái', value: 'proxy' }
                ))
            .addStringOption(o => o.setName('hanhdong').setDescription('Hành động').setRequired(true)
                .addChoices(
                    { name: 'Xem', value: 'xem' },
                    { name: 'Thêm / đặt', value: 'dat' },
                    { name: 'Thêm mới', value: 'them' },
                    { name: 'Gửi thông báo', value: 'gui' },
                    { name: 'Sửa', value: 'sua' },
                    { name: 'Xoá', value: 'xoa' },
                    { name: 'Duyệt', value: 'duyet' },
                    { name: 'Từ chối', value: 'tu' },
                    { name: 'Ghim / bỏ ghim', value: 'ghim' },
                    { name: 'Nạp lại', value: 'naplai' },
                    { name: 'Đổi nguồn', value: 'nguon' },
                    { name: 'Thêm kho', value: 'themnhap' },
                    { name: 'Reset', value: 'reset' },
                    { name: 'Migration x10', value: 'migrate' },
                    { name: 'Trả thưởng tuần', value: 'payout' }
                ))
            .addStringOption(o => o.setName('id').setDescription('ID bản ghi (Gmail / shop / plugin / đơn nạp)').setRequired(false))
            .addStringOption(o => o.setName('ten').setDescription('Tên sản phẩm / plugin').setRequired(false))
            .addStringOption(o => o.setName('noidung').setDescription('Nội dung thông báo, tài khoản, lý do...').setRequired(false))
            .addStringOption(o => o.setName('giatri').setDescription('Giá hoặc JSON cấu hình kinh tế / thưởng tuần').setRequired(false))
            .addStringOption(o => o.setName('mota').setDescription('Mô tả ngắn').setRequired(false))
            .addStringOption(o => o.setName('url').setDescription('URL ảnh hoặc nguồn plugin').setRequired(false))
            .addStringOption(o => o.setName('loai').setDescription('Loại (shop/device, coin/acoin...)').setRequired(false))
            .addIntegerOption(o => o.setName('soluong').setDescription('Số xu / số lượng').setRequired(false).setMinValue(0))
            .addBooleanOption(o => o.setName('bat').setDescription('Bật = true, tắt = false (ghim, enable...)').setRequired(false))
            .addBooleanOption(o => o.setName('xacnhan').setDescription('Xác nhận thao tác nguy hiểm (migration x10)').setRequired(false)),
        new SlashCommandBuilder().setName('plugin').setDescription('Gọi lệnh của plugin đã cài (Admin hoặc mọi user tuỳ plugin)')
            .addStringOption(o => o.setName('lenh').setDescription('Tên plugin:lệnh, ví dụ hello:ping').setRequired(true)),
        new SlashCommandBuilder().setName('star').setDescription('Nhận nhiệm vụ đăng ký kênh YouTube để nhận xu'),
        new SlashCommandBuilder().setName('sdone').setDescription('(Admin) Xác nhận user hoàn thành nhiệm vụ /star')
            .addUserOption(o => o.setName('user').setDescription('Chọn người dùng').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc nhập ID Discord').setRequired(false)),
        new SlashCommandBuilder().setName('adcoin').setDescription('Chỉnh số xu hoặc ACOIN của người dùng (Admin)')
            .addStringOption(o => o.setName('hanhdong').setDescription('Hành động').setRequired(true)
                .addChoices({ name: 'cộng', value: 'cong' }, { name: 'trừ', value: 'tru' }, { name: 'set (đặt bằng)', value: 'set' }))
            .addIntegerOption(o => o.setName('sotien').setDescription('Số tiền').setRequired(true).setMinValue(0))
            .addStringOption(o => o.setName('loai').setDescription('Loại tiền (mặc định: xu)').setRequired(false)
                .addChoices({ name: 'Xu (coin)', value: 'coin' }, { name: 'ACOIN', value: 'acoin' }))
            .addUserOption(o => o.setName('user').setDescription('Chọn người dùng').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc nhập ID Discord').setRequired(false)),
        new SlashCommandBuilder().setName('daily').setDescription('Nhận quà hàng ngày (ngẫu nhiên 10-100 xu)'),
        new SlashCommandBuilder().setName('pay').setDescription('Chuyển xu cho người khác (phí 5%)')
            .addUserOption(o => o.setName('nguoinhan').setDescription('Người nhận').setRequired(true))
            .addIntegerOption(o => o.setName('sotien').setDescription(`Số xu muốn chuyển (tối thiểu ${PAY_MIN})`).setRequired(true).setMinValue(PAY_MIN)),
        new SlashCommandBuilder().setName('op').setDescription('Cấp quyền admin (Owner)')
            .addUserOption(o => o.setName('user').setDescription('Chọn người dùng').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc nhập ID Discord').setRequired(false)),
        new SlashCommandBuilder().setName('unop').setDescription('Thu hồi quyền admin (Owner)')
            .addUserOption(o => o.setName('user').setDescription('Chọn người dùng').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc nhập ID Discord').setRequired(false)),
        new SlashCommandBuilder().setName('gen').setDescription('Tạo Gift Code (Admin)')
            .addIntegerOption(o => o.setName('soluong').setDescription('Số lượng code').setRequired(true))
            .addIntegerOption(o => o.setName('xuthuong').setDescription('Số xu mỗi code').setRequired(true)),
        new SlashCommandBuilder().setName('clear').setDescription('Xóa tin nhắn của Bot cũ hơn 2 giờ (Admin)'),
        new SlashCommandBuilder().setName('seller').setDescription('Yeu cau lam seller, admin duyet hoac xem danh sach')
            .addStringOption(o => o.setName('hanhdong').setDescription('request / trust / list').setRequired(true)
                .addChoices(
                    { name: 'request - gui yeu cau', value: 'request' },
                    { name: 'trust - admin duyet seller', value: 'trust' },
                    { name: 'list - admin xem danh sach', value: 'list' }
                ))
            .addUserOption(o => o.setName('user').setDescription('Nguoi can duyet (trust)').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoac ID Discord (trust)').setRequired(false)),
        new SlashCommandBuilder().setName('exchange').setDescription('Doi coin sang ACOIN hoac nguoc lai')
            .addStringOption(o => o.setName('loai').setDescription('Chieu doi').setRequired(true)
                .addChoices({ name: 'coin -> ACOIN', value: 'coin' }, { name: 'ACOIN -> coin', value: 'acoin' }))
            .addIntegerOption(o => o.setName('soluong').setDescription('So coin (coin->ACOIN) hoac so ACOIN (ACOIN->coin)').setRequired(true).setMinValue(1)),
        new SlashCommandBuilder().setName('acoin').setDescription('Xem so du ACOIN va ty le quy doi'),
        new SlashCommandBuilder().setName('usershop').setDescription('Xem shop của user: danh sách shop hoặc sản phẩm 1 shop')
            .addStringOption(o => o.setName('ten_shop').setDescription('Tên shop (để trống để xem danh sách)').setRequired(false))
            .addBooleanOption(o => o.setName('list').setDescription('Liệt kê toàn bộ shop').setRequired(false)),
        new SlashCommandBuilder().setName('shops').setDescription('Tim kiem shop trong marketplace')
            .addStringOption(o => o.setName('q').setDescription('Tu khoa ten shop').setRequired(false))
            .addStringOption(o => o.setName('filter').setDescription('Cach sap xep').setRequired(false)
                .addChoices(
                    { name: 'recommended', value: 'recommended' },
                    { name: 'newest', value: 'newest' },
                    { name: 'oldest', value: 'oldest' },
                    { name: 'cheapest', value: 'cheapest' },
                    { name: 'priciest', value: 'priciest' },
                    { name: 'topRated', value: 'topRated' },
                    { name: 'bestSelling', value: 'bestSelling' }
                )),
        new SlashCommandBuilder().setName('appeal').setDescription('(Admin) Chap nhan/tu choi review hoac khieu nai')
            .addStringOption(o => o.setName('loai').setDescription('Loai can xu ly').setRequired(true)
                .addChoices({ name: 'review', value: 'review' }, { name: 'complaint', value: 'complaint' }))
            .addStringOption(o => o.setName('id').setDescription('ID cua review/complaint').setRequired(true))
            .addBooleanOption(o => o.setName('approve').setDescription('true = chap nhan, false = tu choi').setRequired(true))
            .addStringOption(o => o.setName('note').setDescription('Ghi chu').setRequired(false)),
        new SlashCommandBuilder().setName('ban').setDescription('(Admin) Ban thành viên khỏi server')
            .addUserOption(o => o.setName('user').setDescription('Thành viên cần ban').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc ID Discord').setRequired(false))
            .addStringOption(o => o.setName('lydo').setDescription('Lý do ban').setRequired(false))
            .addIntegerOption(o => o.setName('xoa_tin_nhan').setDescription('Xoá tin nhắn N ngày gần nhất (0-7)').setRequired(false).setMinValue(0).setMaxValue(7)),
        // Discord bắt buộc option required phải đứng TRƯỚC option không required.
        new SlashCommandBuilder().setName('tban').setDescription('(Admin) Ban tạm thời có lý do')
            .addStringOption(o => o.setName('thoihan').setDescription('Thời hạn: 10m, 2h, 3d (tối đa 30d)').setRequired(true))
            .addUserOption(o => o.setName('user').setDescription('Thành viên cần ban').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc ID Discord').setRequired(false))
            .addStringOption(o => o.setName('lydo').setDescription('Lý do ban').setRequired(false)),
        new SlashCommandBuilder().setName('uban').setDescription('(Admin) Bỏ ban thành viên')
            .addUserOption(o => o.setName('user').setDescription('Thành viên cần bỏ ban').setRequired(false))
            .addStringOption(o => o.setName('id').setDescription('Hoặc ID Discord').setRequired(false))
            .addStringOption(o => o.setName('lydo').setDescription('Lý do').setRequired(false))
    ].map(c => c.toJSON());

    try {
        const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log(`✅ Bot online: ${client.user.tag}`);
        console.log(`✅ Đã đăng ký lệnh Slash!`);
    } catch (error) {
        console.error('Lỗi đăng ký lệnh:', error);
    }

    // Dọn seller không hoạt động: chạy lúc startup + mỗi 24h (ready event nên DISABLE_BOT=1 tự bỏ qua).
    runMarketplaceMaintenance('startup').catch(e => console.error('[marketplace] maintenance lỗi:', e.message));
    setInterval(() => {
        runMarketplaceMaintenance('auto').catch(e => console.error('[marketplace] maintenance lỗi:', e.message));
    }, MAINTENANCE_INTERVAL_MS);

    if (process.env.LEADERBOARD_WEBHOOK_URL) {
        updateLeaderboard();
        setInterval(updateLeaderboard, LEADERBOARD_INTERVAL_MS);
    }
});

// ===== MUA CLOUD (VMOS: CTVM claim trial, UGPhone: Hanami) =====

async function handleBuycloudModal(interaction) {
    const userId = interaction.user.id;
    // customId: buycloud:<cloudId>:<server|->[:<share 1/0>] (phần share là tuỳ chọn để link cũ vẫn chạy).
    const [, cloudIdRaw, serverRaw, shareRaw] = interaction.customId.split(':');
    const inputData = interaction.fields.getTextInputValue('input_data').trim();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        // Buy Device: hỗ trợ nhiều backend cho từng provider
        const choices = {
            VM_HANAMI: { provider: 'VM', backend: 'hanami' },
            VM_CTVM: { provider: 'VM', backend: 'ctvm' },
            VS_HANAMI: { provider: 'VS', backend: 'hanami' },
            UG_HANAMI: { provider: 'UG', backend: 'hanami' },
            UG: { provider: 'UG', backend: 'ug' },
        };
        const choice = choices[cloudIdRaw];
        if (!choice) {
            return await interaction.editReply({ content: '❌ Provider này đã ngừng hỗ trợ. Dùng /buycloud để chọn lại.' });
        }
        const { provider, backend } = choice;
        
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
            result = await services.withStockMessage(() => ugProvider.buyUgTrial(cookieResult.cookie, serverRaw));
            // Kết hợp kết quả
            result = {
                ...result,
                copyText: `Session cookie: ${cookieResult.session}`,
            };
        } else {
            // Backend mặc định (hanami) hoặc các backend khác
            const server = provider === 'UG' ? services.cloudServerFor('UG', serverRaw) : null;
            if (server === '') {
                return await interaction.editReply({ content: '❌ UGPhone cần chọn server (khu vực).' });
            }
            if (provider !== 'UG' && !inputData.includes('|')) {
                return await interaction.editReply({ content: '❌ Sai định dạng. Nhập theo dạng: `tài khoản|mật khẩu`' });
            }
            result = backend === 'autobuy'
                ? await autobuy.claim({ provider: provider.toLowerCase(), account: inputData })
                : await buyHanami(provider, server, inputData);
        }
        
        // Lỗi provider: hoàn xu, báo đúng lý do provider trả về.
        if (!result.ok) {
            await db.creditSpent(userId, debit).catch(() => {});
            const raw = result.message ? String(result.message).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
            console.error(`[buycloud] ${provider} thất bại: ${raw || '(không có message)'}${result.outOfStock ? ' (hết máy)' : ''}`);
            return await interaction.editReply({ content: `❌ ${services.userFacingCloudMessage(raw || services.STOCK_ERROR_MESSAGE)}` });
        }
        
        // Trừ xu có điều kiện trước khi gọi provider (Vcoin trước, rồi coin); hoàn đúng ví nếu lỗi.
        const cost = autobuy.cloudBuyCost(economy.snapshot().deviceCosts);
        const debit = await db.tryDebitSpendable(userId, cost);
        if (!debit.ok) return await interaction.editReply({ content: `❌ Không đủ xu (cần ${cost}). Số dư: ${debit.spendable} xu.` });
        
        const newBalance = debit.spendable;
        let backendText = backend === 'ctvm' ? ' (CTVM)' : backend === 'ug' ? ' (UG)' : '';
        let content = `✅ **Mua ${CLOUD_NAMES[provider] || provider}${backendText} thành công!** Đã trừ ${cost} xu (còn ${newBalance} xu).\n${services.userFacingCloudMessage(result.message)}`;
        
        // Tuỳ chọn lấy link share: lỗi share chỉ cảnh báo, giao dịch mua vẫn thành công.
        // Chỉ VM/VS lấy được link share; UGPhone thì không.
        if (cloudShare.isShareableProvider(provider) && cloudShare.parseShareFlag(shareRaw) && backend !== 'ctvm' && backend !== 'ug') {
            const share = await cloudShare.shareAfterPurchase({
                provider,
                account: inputData,
                shareHours: 12,
                share: (payload) => autobuy.share(payload),
            });
            if (share.ok && share.link) {
                content += `\n🔗 Link share ${share.shareHours || 12}h: ${share.link}`;
            } else if (!share.skipped) {
                content += `\n⚠️ ${cloudShare.shareWarning(share)}`;
            }
        }
        
        await interaction.editReply({ content: content.slice(0, 1900) });
    } catch (error) {
        console.error('[buycloud] lỗi:', error, error.cause);
        const safeMessage = services.userFacingCloudMessage(error.message);
        const safeCause = error.cause ? services.userFacingCloudMessage(error.cause.code || error.cause.message) : '';
        await interaction.editReply({ content: `❌ Lỗi kết nối: ${safeMessage}${safeCause ? ' - ' + safeCause : ''}` });
    }
}

// ===== /reg PANEL (VMOS / VSPhone / UGPhone) =====

// Logo nút: đặt ID emoji (Developer Portal -> Emojis) hoặc <:ten:id> vào env; không có thì dùng emoji mặc định
function regEmoji(envName, fallback) {
    const v = (process.env[envName] || '').trim();
    if (/^\d{15,25}$/.test(v)) return { id: v, name: 'logo' };
    if (/^<a?:\w+:\d+>$/.test(v)) return v;
    return fallback;
}
function regButton(customId, label, style, envName, fallbackEmoji, disabled) {
    const btn = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style).setDisabled(disabled);
    try { btn.setEmoji(regEmoji(envName, fallbackEmoji)); } catch (e) { btn.setEmoji(fallbackEmoji); }
    return btn;
}
function buildRegPanel(ownerId) {
    const logos = services.DEVICE_LOGOS || {};
    const prices = economy.snapshot().deviceCosts;
    const main = new EmbedBuilder()
        .setTitle('📋 Reg Panel')
        .setDescription([
            'Chọn dịch vụ bên dưới để tạo tài khoản nhanh gọn.',
            '',
            '**Đăng ký tài khoản**',
            `• VMOS Cloud — ${prices.VM} xu`,
            '• VMOS Free — 0 xu (1 link/ngày)',
            '',
            '**Mua nhanh ASYNCTAS**',
            `• UGPhone — ${prices.UG} xu`,
            `• UGPhone 2 — ${prices.UG2} xu`,
            `• VSPhone — ${prices.VSA || 150} xu`,
            '',
            '💰 Chỉ trừ xu khi tạo thành công.',
            '',
            '*Panel chỉ dùng được bởi người đã mở lệnh.*'
        ].join('\n'))
        .setColor(0x00B0F4)
        .setFooter({ text: 'ASYNCTAS • Reg System' });
    if (logos.VM) main.setThumbnail(logos.VM);

    const ugEmbed = new EmbedBuilder()
        .setTitle('UGPhone — Mua nhanh')
        .setDescription(`Tài khoản trả về ngay · **${prices.UG} xu**`)
        .setColor(0x5865F2);
    if (logos.UG) ugEmbed.setThumbnail(logos.UG);

    const vsEmbed = new EmbedBuilder()
        .setTitle('VSPhone — Mua nhanh')
        .setDescription(`**VSPhone ${prices.VSA || 150} xu**`)
        .setColor(0x39F58A);
    if (logos.VS) vsEmbed.setThumbnail(logos.VS);

    const paidRow = new ActionRowBuilder().addComponents(
        regButton(`reg:vmos:${ownerId}`, `VMOS · ${prices.VM} xu`, ButtonStyle.Success, 'REG_EMOJI_VMOS', '🌐', false),
        regButton(`reg:vmos-auto:${ownerId}`, `VMOS · ${prices.VM} xu`, ButtonStyle.Success, 'REG_EMOJI_VMOS', '🌐', false),
        regButton(`reg:meows-ug:${ownerId}`, `UGPhone · ${prices.UG} xu`, ButtonStyle.Primary, 'REG_EMOJI_UGPHONE', '🟢', false),
        regButton(`reg:meows-ug2:${ownerId}`, `UGPhone 2 · ${prices.UG2} xu`, ButtonStyle.Primary, 'REG_EMOJI_UGPHONE', '🟢', false),
        regButton(`reg:vsphone:${ownerId}`, `VSPhone · ${prices.VSA || 150} xu`, ButtonStyle.Primary, 'REG_EMOJI_VSVIP', '💎', false)
    );
    const freeRow = new ActionRowBuilder().addComponents(
        regButton(`reg:vmos-free:${ownerId}`, 'VMOS Free · 0 xu', ButtonStyle.Secondary, 'REG_EMOJI_VMOS', '🌐', false)
    );
    return { embeds: [main, ugEmbed, vsEmbed], components: [paidRow, freeRow] };
}

// Lưu tài khoản tạm vào KV để nút "Copy" gửi lại đúng nội dung (có thể thêm nút copy phụ).
async function sendAccountWithCopy(interaction, { header, copyText, lines, extraCopy = null, copyLabel = 'Copy acc|pass' }) {
    const save = async (text) => {
        const copyId = crypto.randomBytes(8).toString('hex');
        try {
            await db.setKv(`copyacc:${copyId}`, JSON.stringify({ text, exp: Date.now() + 24 * 60 * 60 * 1000 }));
        } catch (e) {
            console.error('[copy] không lưu được dữ liệu copy:', e.message);
        }
        return copyId;
    };
    const buttons = [];
    if (extraCopy && extraCopy.text) {
        buttons.push(new ButtonBuilder()
            .setCustomId(`copy:${await save(extraCopy.text)}`)
            .setLabel(extraCopy.label || 'Copy email|pass')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('📋'));
    }
    buttons.push(new ButtonBuilder()
        .setCustomId(`copy:${await save(copyText)}`)
        .setLabel(copyLabel)
        .setStyle(ButtonStyle.Primary)
        .setEmoji('📋'));
    const row = new ActionRowBuilder().addComponents(...buttons);
    return interaction.editReply({ content: [`✅ ${header}`, ...lines].join('\n'), components: [row] });
}

/** Quà free hôm nay: VMOS. Mỗi ngày phải vượt link lại. */
async function claimFreeDeviceForUser(interaction, userId) {
    const today = getTodayString();
    const [vmosClaimed, linkCount] = await Promise.all([
        db.checkDailyLimit(userId, 'vmos_free', today),
        todayFreeLinkCount(userId, today),
    ]);
    if (vmosClaimed > 0) {
        return interaction.editReply({ content: '⏰ Hôm nay bạn đã lấy quà free rồi. Quay lại sau 0h giờ VN nhé!' });
    }
    if (linkCount < 1) {
        return interaction.editReply({ content: '🔒 Bạn cần vượt ít nhất **1 link hôm nay** để mở quà free.' });
    }
    const result = await services.withStockMessage(() => services.regVmosAccount());
    await db.increaseDailyLimit(userId, 'vmos_free', today);
    hook('bot:device:vmos-free', { userId, linkCount, date: today });
    const lines = [
        `📧 \`${result.account}\``,
        `🔑 \`${result.password}\``,
        `🔗 Đã vượt ${linkCount} link hôm nay.`,
    ];
    return await sendAccountWithCopy(interaction, {
        header: '🎁 VMOS free hôm nay',
        copyText: result.copyText,
        lines,
    });
}

/** Dùng chung cho /vmosfree và nút VMOS Free trong /reg. */
async function claimVmosFreeForUser(interaction, userId) {
    return claimFreeDeviceForUser(interaction, userId);
}

/** Mua account từ pool AutoBuy (VMOS/VSPhone/UmoCloud) - chỉ trừ xu khi thành công. */
async function regAutobuyAccount(interaction, userId, provider) {
    const meta = autobuy.PROVIDER_META[provider];
    const cost = autobuy.providerCost(provider, economy.snapshot().deviceCosts);

    // Trừ xu có điều kiện trước khi gọi provider (Vcoin trước, rồi coin); hoàn đúng ví nếu lỗi.
    const debit = await db.tryDebitSpendable(userId, cost);
    if (!debit.ok) return interaction.editReply({ content: `❌ Không đủ xu (cần ${cost}). Số dư: ${debit.spendable} xu.` });

    let result;
    try {
        result = await autobuy.takeAccount(provider);
    } catch (e) {
        await db.creditSpent(userId, debit).catch(() => {});
        throw e;
    }
    if (!result.ok) {
        await db.creditSpent(userId, debit).catch(() => {});
        return interaction.editReply({ content: `❌ ${result.message}` });
    }

    const newBalance = debit.spendable;
    const lines = [`📧 \`${result.account}\``];
    if (provider === 'umo') {
        if (result.userId) lines.push(`🆔 \`${result.userId}\``);
        if (result.token) lines.push(`🔑 \`${result.token}\``);
    } else if (result.password) {
        lines.push(`🔑 \`${result.password}\``);
    }
    lines.push(`💰 Số dư còn lại: **${newBalance} xu**`);
    return sendAccountWithCopy(interaction, {
        header: `Mua ${meta.label} thành công! (Đã trừ ${cost} xu)`,
        copyText: result.copyText,
        lines,
    });
}

async function regVmos(interaction, userId) {
    const cost = economy.snapshot().deviceCosts.VM;
    // Trừ xu có điều kiện trước khi gọi provider; hoàn nếu provider lỗi.
    const debit = await db.tryDebitSpendable(userId, cost);
    if (!debit.ok) {
        return interaction.editReply({ content: `❌ Bạn không đủ xu (Cần ${cost} xu). Số dư: **${debit.spendable} xu**.` });
    }
    let result;
    try {
        result = await services.withStockMessage(() => regVmosAccount());
    } catch (e) {
        await db.creditSpent(userId, debit).catch(() => {});
        throw e;
    }
    const newBalance = debit.spendable;
    return sendAccountWithCopy(interaction, {
        header: `Tạo VMOS thành công! (Đã trừ ${cost} xu)`,
        copyText: result.copyText,
        lines: [
            `📧 \`${result.account}\``,
            `🔑 \`${result.password}\``,
            `💰 Số dư còn lại: **${newBalance} xu**`,
        ],
    });
}

/** Dùng chung cho /asynctas và các nút mua nhanh trong /reg. Giả định busyUsers đã được giữ bởi caller. */
async function buyMeowsForUser(interaction, userId, provider) {
    const cost = economy.snapshot().deviceCosts[provider];
    if (!cost) return interaction.editReply({ content: '❌ Dịch vụ không hợp lệ.' });

    // Trừ xu có điều kiện trước khi gọi provider; hoàn nếu provider lỗi.
    const debit = await db.tryDebitSpendable(userId, cost);
    if (!debit.ok) {
        return interaction.editReply({ content: `❌ Bạn không đủ xu (cần ${cost} xu). Số dư: **${debit.spendable} xu**.` });
    }

    let result;
    try {
        result = await services.withStockMessage(() => services.buyMeows(provider, { waitMs: provider === 'UMO' ? 180000 : 0 }));
    } catch (e) {
        await db.creditSpent(userId, debit).catch(() => {});
        throw e;
    }
    const newBalance = debit.spendable;
    hook('bot:device:meows', {
        userId, provider, cost, newBalance, source: result.source || null,
    });
    const copyText = result.copyText
        || [result.account, result.password].filter(Boolean).join('|')
        || String(result.raw || '').slice(0, 1000);
    const lines = [
        `🎯 Dịch vụ: **${MEOWS_NAMES[provider]}**`,
        `💰 Đã trừ: **${cost} xu** · Số dư: **${newBalance} xu**`,
    ];
    if (result.account) lines.push(`📧 \`${result.account}\``);
    if (result.password) lines.push(`🔑 \`${result.password}\``);
    if (result.token) lines.push(`🎫 Token: \`${result.token}\``);
    if (result.userId) lines.push(`🆔 User ID: \`${result.userId}\``);
    if (result.taskId) lines.push(`🛰️ Task UmoCloud: \`${result.taskId}\`${result.kind === 'umocloud-task' ? ' (đang xử lý nền)' : ''}`);
    if (result.instanceCode) lines.push(`🖥️ Instance: \`${result.instanceCode}\``);
    if (!result.account && !result.password) lines.push(`📄 Dữ liệu: \`\`\`${String(copyText).slice(0, 600)}\`\`\``);

    let extraCopy = result.account && result.password
        ? { text: `${result.account}|${result.password}`, label: 'Copy email|pass' }
        : null;
    if (result.injectSnippet) {
        // Fallback tự chứa base64 rất dài: không đưa vào nội dung Discord (giới hạn 2000 ký tự).
        if (!result.injectFallback) {
            lines.push(`🧩 Script giải UGPhone: \`\`\`${result.injectSnippet}\`\`\``);
            if (result.injectRawUrl) lines.push(`🔗 Gist: ${result.injectRawUrl}`);
        }
        extraCopy = { text: result.injectSnippet, label: 'Copy script giải' };
    }
    if (result.injectError) {
        lines.push(`⚠️ Script giải (dự phòng): ${String(result.injectError).slice(0, 120)}`);
    }
    return sendAccountWithCopy(interaction, {
        header: `Mua ${MEOWS_NAMES[provider]} thành công!`,
        copyText,
        lines,
        extraCopy,
        copyLabel: extraCopy ? 'Copy đầy đủ' : 'Copy acc|pass',
    });
}

// Xử lý nút Copy acc|pass
async function handleCopyButton(interaction) {
    const id = interaction.customId.split(':')[1];
    let data = null;
    try {
        const raw = await db.getKv(`copyacc:${id}`);
        if (raw) data = JSON.parse(raw);
    } catch (e) {
        console.error('[copy] lỗi đọc dữ liệu:', e.message);
    }
    if (!data || !data.text || (data.exp && data.exp < Date.now())) {
        return interaction.reply({ content: '❌ Dữ liệu copy đã hết hạn. Hãy tạo lại.', flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({
        content: `📋 **Tài khoản của bạn** (bấm giữ / Ctrl+C để copy):\n\`\`\`\n${data.text}\n\`\`\``,
        flags: MessageFlags.Ephemeral,
    });
}

async function handleRegButton(interaction) {
    const [, service, ownerId] = interaction.customId.split(':');
    const userId = interaction.user.id;
    if (userId !== ownerId) {
        return interaction.reply({ content: '❌ Panel này không phải của bạn. Dùng `/reg` để mở panel riêng.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (busyUsers.has(userId)) {
        return interaction.editReply({ content: '⏳ Bạn đang có thao tác khác, thử lại sau giây lát.' });
    }
    busyUsers.add(userId);
    try {
        if (service === 'vmos-free') {
            await claimVmosFreeForUser(interaction, userId);
            return;
        }
        if (service === 'vmos') await regVmos(interaction, userId);
        else if (service === 'vmos-auto') await regAutobuyAccount(interaction, userId, 'vm');
        else if (service === 'meows-ug') await buyMeowsForUser(interaction, userId, 'UG');
        else if (service === 'meows-ug2') await buyMeowsForUser(interaction, userId, 'UG2');
        else if (service === 'vsphone') await regAutobuyAccount(interaction, userId, 'vs');
        else await interaction.editReply({ content: '🚧 Dịch vụ này sắp có.' });
        const prices = economy.snapshot().deviceCosts;
        const regCost = service === 'vmos' ? prices.VM
            : service === 'vmos-auto' ? autobuy.providerCost('vm', prices)
                : service === 'meows-ug' ? prices.UG
                    : service === 'meows-ug2' ? prices.UG2
                        : service === 'vsphone' ? autobuy.providerCost('vs', prices)
                            : prices.VM;
        hook('bot:device:reg', { service, userId, cost: regCost });
    } catch (error) {
        console.error(`[reg:${service}] lỗi:`, error, error.cause);
        await interaction.editReply({ content: `❌ ${error.message}${error.cause ? ' - ' + (error.cause.code || error.cause.message) : ''} (Chưa bị trừ xu).` }).catch(() => {});
    } finally {
        busyUsers.delete(userId);
    }
}

// ==================== WEB ↔ DISCORD: dùng chung handler của web.js ====================
function parseJsonArg(raw, fallback = null) {
    if (raw == null || raw === '') return fallback;
    const text = String(raw).trim();
    try { return JSON.parse(text); } catch (e) { return text; }
}

function compactJson(value, max = 1400) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Tóm tắt kết quả Admin Hub để không lộ secret (cookie/mật khẩu) và không vượt 1900 ký tự. */
function formatHubResult(group, action, data) {
    const d = data || {};
    if (group === 'tongquan' && d.stats) {
        const s = d.stats;
        return `📊 **Tổng quan Admin Hub**\n• Người dùng: ${s.users} (liên kết: ${s.linked})\n• Sản phẩm: ${s.items}\n• Đơn hàng: ${s.purchases}\n• Doanh thu: ${s.revenue}\n• Tổng xu: ${s.totalCoins}\n• Gist: ${s.gistEnabled ? 'bật' : 'tắt'}`;
    }
    if (group === 'kinhte') {
        if (d.config) {
            const c = d.config;
            return `⚙️ **Kinh tế**\n• Link: ${Object.entries(c.linkRewards || {}).map(([k, v]) => `${k} ${v}`).join(', ')}\n• Máy: ${Object.entries(c.deviceCosts || {}).map(([k, v]) => `${k} ${v}`).join(', ')}\n• Tỷ giá: ${c.coinPerAcoin} xu = 1 ACOIN\n• Card2K: ${d.card2kConfigured ? 'sẵn sàng' : 'chưa cấu hình'}`;
        }
        if (d.migrate) return `✅ Migration x10: ${d.migrate.skipped ? 'đã chạy trước đó' : `đã xử lý ${d.migrate.users || 0} user`}`;
        if (d.done !== undefined) return `🔄 Migration x10: ${d.done ? 'đã hoàn tất' : 'chưa chạy'} · users: ${d.users || 0}`;
        return `✅ Đã lưu cấu hình kinh tế.`;
    }
    if (group === 'gmail') {
        if (Array.isArray(d.tasks)) {
            const rows = d.tasks.slice(0, 10).map(t => `• \`${t.id}\` · ${t.email} · ${t.status}${t.pinned ? ' · ghim' : ''}`);
            const cleaned = d.reconcile && d.reconcile.moved > 0
                ? `\n🧹 Đã tự dọn ${d.reconcile.moved} xu kẹt cho ${d.reconcile.users} user.` : '';
            return `📨 **Gmail** — chờ ${d.pending || 0} · duyệt ${d.approved || 0} · từ chối ${d.rejected || 0}\n${rows.join('\n') || '(trống)'}${cleaned}`;
        }
        if (d.task) return `✅ ${action === 'duyet' ? 'Đã duyệt' : action === 'tu' ? 'Đã từ chối' : 'Đã cập nhật'} ${d.task.email}.`;
    }
    if (group === 'thongbao') {
        if (action === 'gui') return `✅ Đã gửi thông báo${d.discord && d.discord.ok ? ' lên web + Discord' : ' lên web (Discord chưa cấu hình)'}.`;
        if (action === 'xoa') return '✅ Đã xoá thông báo đang hoạt động.';
        if (d.notification) return `🔔 ${String(d.notification.message || '')}\n⏳ ${d.notification.expiresAt || ''}`;
        return '📭 Hiện không có thông báo nào.';
    }
    if (group === 'shop') {
        if (Array.isArray(d.items)) {
            const rows = d.items.slice(0, 10).map(i => `• \`${i.id}\` · ${i.name} · ${i.price || 0} ${i.currency || ''} · kho ${i.stock || 0}`);
            return `🛒 **Shop** (${d.items.length} hệ thống, ${(d.userItems || []).length} user)\n${rows.join('\n') || '(trống)'}`;
        }
        if (d.item) return `✅ \`${d.item.id}\` · ${d.item.name} · kho ${d.item.stock || 0}.`;
        return '✅ Đã cập nhật kho hàng.';
    }
    if (group === 'plugin') {
        if (Array.isArray(d.plugins)) {
            const rows = d.plugins.slice(0, 10).map(p => `• \`${p.id}\` · ${p.name} · ${p.enabled ? 'bật' : 'tắt'}${p.error ? ` · lỗi: ${p.error}` : ''}`);
            return `🧩 **Plugin** (${d.plugins.length})\n${rows.join('\n') || '(trống)'}`;
        }
        if (d.plugin) return `✅ Đã cài plugin **${d.plugin.name}** (\`${d.plugin.id}\`).`;
        if (d.runtime) return `✅ Đã nạp lại plugin: ${d.runtime.name || d.runtime.id || 'ok'}.`;
        return '✅ Đã cập nhật plugin.';
    }
    if (group === 'napcoin') {
        if (Array.isArray(d.orders)) {
            const rows = d.orders.slice(0, 10).map(o => `• \`${o.id}\` · ${o.amount || 0}đ · ${o.telco || 'bank'} · ${o.status || '?'} · ${o.coins || 0} xu`);
            return `💳 **Đơn nạp** (${d.orders.length})\n${rows.join('\n') || '(trống)'}`;
        }
        return `✅ Đã cộng ${d.coins || 0} xu cho đơn.`;
    }
    if (group === 'tuan') {
        if (d.rewards) return `🏆 **Thưởng tuần**: ${JSON.stringify(d.rewards)}${d.result ? `\n${compactJson(d.result, 400)}` : ''}`;
        return '✅ Đã chạy trả thưởng tuần.';
    }
    if (group === 'nen') return `🖼️ Ảnh nền: ${d.url || '(mặc định)'}`;
    if (group === 'mangxa') return `🔗 YouTube: ${d.youtubeUrl || ''}\n🔗 Discord: ${d.discordUrl || ''}`;
    if (group === 'cookie') return `🍪 Cookie ASYNCTAS: ${d.configured ? 'đã cấu hình' : 'chưa cấu hình'}${d.updatedAt ? ` · ${d.updatedAt}` : ''}`;
    if (group === 'proxy') return `🌐 Proxy: ${maskProxy(d.proxy)}${d.envProxy ? ` · env: ${maskProxy(d.envProxy)}` : ''}`;
    return `✅ ${action}\n\`\`\`${compactJson(d)}\`\`\``;
}

/** Luôn phản hồi lỗi cho Discord, không để hiện "The application did not respond". */
async function replyInteractionError(interaction, error) {
    const label = interaction.commandName || interaction.customId || 'interaction';
    console.error(`[bot:${label}] lỗi:`, (error && (error.stack || error.message)) || error);
    const content = `❌ Bot gặp lỗi khi xử lý \`${label}\`. Hãy thử lại; nếu vẫn lỗi báo admin kèm thời điểm ${new Date().toISOString()}.`.slice(0, 1900);
    try {
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content, allowedMentions: { parse: [] } });
        } else if (!interaction.isRepliable || interaction.isRepliable()) {
            await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
    } catch (replyError) {
        console.error(`[bot:${label}] không gửi được thông báo lỗi:`, (replyError && replyError.message) || replyError);
    }
}

/**
 * Chống "The application did not respond": nếu handler chưa ack sau 2.5s thì tự defer.
 * deferReply/reply sau đó được chuyển thành no-op/editReply để handler cũ không lỗi.
 */
function guardInteractionAck(interaction) {
    if (!interaction.isChatInputCommand?.()) return () => {};
    // Lệnh mở modal không được tự defer (đã defer thì không showModal được).
    if (interaction.commandName === 'buycloud') return () => {};
    const originalDefer = interaction.deferReply.bind(interaction);
    const originalReply = interaction.reply.bind(interaction);
    const timer = setTimeout(() => {
        if (interaction.deferred || interaction.replied) return;
        originalDefer({ flags: MessageFlags.Ephemeral }).catch(() => {});
    }, 2500);
    if (timer.unref) timer.unref();

    interaction.deferReply = async (options) => {
        if (interaction.deferred || interaction.replied) return;
        clearTimeout(timer);
        return originalDefer(options);
    };
    interaction.reply = async (options) => {
        if (interaction.deferred || interaction.replied) {
            const { flags, ...rest } = options || {};
            return interaction.editReply(rest);
        }
        clearTimeout(timer);
        return originalReply(options);
    };
    return () => clearTimeout(timer);
}

async function handleInteraction(interaction) {
    const release = guardInteractionAck(interaction);
    try {
        return await handleInteractionInner(interaction);
    } finally {
        release();
    }
}

/**
 * Lệnh admin có option `user`/`id` là target user -> gợi ý autocomplete
 * (picker của Discord, cùng nguồn dữ liệu với picker trên web).
 */
const AUTOCOMPLETE_COMMANDS = new Map([
    ['adcoin', ['user', 'id']],
    ['op', ['user', 'id']],
    ['unop', ['user', 'id']],
    ['ban', ['user', 'id']],
    ['tban', ['user', 'id']],
    ['uban', ['user', 'id']],
    ['seller', ['user', 'id']],
    ['sdone', ['user', 'id']],
]);

async function handleAutocomplete(interaction) {
    try {
        const focused = interaction.options.getFocused(true);
        // /bypass: gợi ý provider từ registry (không giới hạn 25 như choices).
        if (interaction.commandName === 'bypass' && focused.name === 'provider') {
            const q = userSearch.normalizeText(focused.value || '');
            const choices = bypassApi.PROVIDERS
                .filter(p => !q || userSearch.normalizeText(`${p.id} ${p.label}`).includes(q))
                .slice(0, 25)
                .map(p => ({ name: `${p.label}${p.needsUrl ? ' · cần URL' : ''}`.slice(0, 100), value: p.id }));
            return await interaction.respond(choices);
        }
        const optionNames = AUTOCOMPLETE_COMMANDS.get(interaction.commandName);
        if (!optionNames) return await interaction.respond([]);
        if (!optionNames.includes(focused.name)) return await interaction.respond([]);
        const userId = interaction.user.id;
        // Chỉ admin thật (hoặc seller_manager cho /seller) mới thấy gợi ý.
        const allowed = await isAdmin(userId)
            || (interaction.commandName === 'seller' && await hasDiscordAdminRole(userId, 'seller_manager'));
        if (!allowed) return await interaction.respond([]);

        const q = String(focused.value || '').trim().slice(0, 80);
        const candidates = [];
        try {
            for (const user of await db.searchWebUsers(q, 10)) {
                candidates.push({
                    id: String(user.discord_id || user.id), kind: 'web',
                    label: user.username || user.id, name: user.username || '', display: user.discord_id || '',
                    webUserId: String(user.id), username: String(user.username || ''), discordId: String(user.discord_id || ''),
                });
            }
        } catch (e) { /* DB lỗi: vẫn thử Discord */ }
        // Không fetch member khi gõ phím để autocomplete trả trong 3 giây.
        for (const member of await searchDiscordMembers(q, { fetchMissing: false })) {
            candidates.push({
                id: String(member.id), kind: 'discord',
                label: member.displayName || member.username || member.id, name: member.username || '', display: member.displayName || '',
                webUserId: '', username: String(member.username || ''), discordId: String(member.id),
            });
        }
        const ranked = userSearch.rankCandidates(q, userSearch.mergeIdentities(candidates), 25);
        return await interaction.respond(ranked.map(row => {
            const bits = [row.label];
            if (row.discordId) bits.push(`Discord ${row.discordId}`);
            if (row.webUserId) bits.push(`Web ${row.username || row.webUserId}`);
            return { name: bits.join(' · ').slice(0, 100), value: row.id };
        }));
    } catch (e) {
        console.error('[autocomplete] lỗi:', e.message);
        try { await interaction.respond([]); } catch (err) { /* ignore */ }
    }
}

/** "2 ngày 3 giờ 5 phút" cho thông báo khoá tài khoản. */
function formatLockRemaining(ms) {
    if (ms === Infinity) return 'vĩnh viễn';
    const total = Math.max(0, Number(ms) || 0);
    const days = Math.floor(total / 86400000);
    const hours = Math.floor((total % 86400000) / 3600000);
    const minutes = Math.ceil((total % 3600000) / 60000);
    return [days && `${days} ngày`, hours && `${hours} giờ`, minutes && `${minutes} phút`]
        .filter(Boolean).join(' ') || 'vài giây';
}

async function handleInteractionInner(interaction) {
    // Tài khoản bị khoá (ban/tempban): chặn mọi interaction, chỉ báo thời gian còn lại.
    if (interaction.user) {
        const lockInfo = await accountBans.findLockForDiscord(interaction.user.id).catch(() => null);
        if (lockInfo) {
            if (interaction.isAutocomplete && interaction.isAutocomplete()) {
                return interaction.respond([]).catch(() => {});
            }
            return interaction.reply({
                content: `Tài khoản đã bị khoá, vui lòng đợi ${formatLockRemaining(lockInfo.remainingMs)}.`,
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        }
    }
    if (interaction.isAutocomplete && interaction.isAutocomplete()) return handleAutocomplete(interaction);
    if (interaction.isModalSubmit() && interaction.customId.startsWith('buycloud:')) return handleBuycloudModal(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('reg:')) return handleRegButton(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('copy:')) return handleCopyButton(interaction);
    if (!interaction.isChatInputCommand()) return;
    const adminIds = getAdminIds();
    const userId = interaction.user.id;
    hook('bot:interaction', {
        id: interaction.id, command: interaction.commandName, userId,
        channelId: interaction.channelId, guildId: interaction.guildId,
    });

    // LỆNH /shop
    if (interaction.commandName === 'shop') {
        await interaction.deferReply();
        try {
            // /shop chỉ hiện hàng của admin/hệ thống; hàng user-shop dùng /usershop.
            let items = (await db.getShopItems(true)).filter(i => i.active !== false && !i.shop_id);
            if (!items.some(meowsShop.isApiItem)) {
                const created = await meowsShop.ensureItem().catch(() => null);
                if (created && created.active !== false) items = [created, ...items];
            }
            items = await Promise.all(items.map(i => meowsShop.withLiveStock(i)));
            const base = (process.env.RENDER_DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
            if (!items.length) {
                return interaction.editReply({ content: `🛒 Shop hiện chưa có sản phẩm nào. Quay lại sau nhé!\n👉 Mở dashboard: ${base}` });
            }
            const embeds = items.slice(0, 10).map(item => {
                const e = new EmbedBuilder()
                    .setTitle(`${item.name} — ${Number(item.price).toLocaleString('en-US')} xu`)
                    .setDescription((item.description || 'Không có mô tả.').slice(0, 300))
                    .addFields({ name: '📦 Kho', value: `${Number(item.stock) || 0} sản phẩm`, inline: true });
                const logo = String(item.logo_url || '');
                if (/^https?:\/\//i.test(logo)) {
                    try { e.setThumbnail(logo); } catch (err) { /* logo không hợp lệ */ }
                }
                return e;
            });
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Mua trên Web').setStyle(ButtonStyle.Link).setURL(`${base}/#shop`).setEmoji('🛒')
            );
            return interaction.editReply({ embeds, components: [row] });
        } catch (error) {
            console.error('[shop] lỗi:', error);
            return interaction.editReply({ content: `❌ Lỗi tải shop: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /usershop <tên shop hoặc list>
    if (interaction.commandName === 'usershop') {
        await interaction.deferReply();
        try {
            const name = String(interaction.options.getString('ten_shop') || '').trim();
            const listOnly = interaction.options.getBoolean('list') === true;
            const shops = await db.listShops();
            if (listOnly || !name) {
                const lines = shops.slice(0, 30).map((s, i) => `${i + 1}. ${s.name}`);
                return interaction.editReply({
                    content: `🏪 **User shop** (${shops.length})\n${lines.join('\n') || 'Chưa có shop nào.'}\nDùng \`/usershop ten_shop:<tên>\` để xem sản phẩm.`.slice(0, 1900),
                });
            }
            const needle = name.toLowerCase();
            const shopRow = shops.find(s => String(s.name || '').toLowerCase() === needle)
                || shops.find(s => String(s.name || '').toLowerCase().includes(needle));
            if (!shopRow) return interaction.editReply({ content: `❌ Không tìm thấy shop "${name}". Dùng \`/usershop list\` để xem danh sách.` });

            const items = (await db.getShopItemsByShop(shopRow.id, true)).filter(i => i.active !== false);
            if (!items.length) return interaction.editReply({ content: `🏪 **${shopRow.name}** chưa có sản phẩm nào.` });

            const base = (process.env.RENDER_DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
            const embeds = items.slice(0, 10).map(item => new EmbedBuilder()
                .setTitle(`${item.name} — ${Number(item.price).toLocaleString('en-US')} ${item.currency === 'acoin' ? 'ACOIN' : 'xu'}`)
                .setDescription(String(item.description || 'Không có mô tả.').slice(0, 300))
                .addFields({ name: '📦 Kho', value: `${Number(item.stock) || 0} sản phẩm`, inline: true }));
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Mở Marketplace').setStyle(ButtonStyle.Link).setURL(`${base}/#shops`)
            );
            return interaction.editReply({ embeds, components: [row] });
        } catch (error) {
            console.error('[usershop] lỗi:', error);
            return interaction.editReply({ content: `❌ Lỗi tải user shop: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /connect <token>
    if (interaction.commandName === 'connect') {
        const token = interaction.options.getString('token').trim();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            if (!/^[A-Za-z0-9]{64}$/.test(token)) {
                return interaction.editReply({ content: '❌ Token phải gồm đúng 64 ký tự chữ và số.' });
            }
            const webUser = await db.getWebUserByLinkToken(token);
            if (!webUser) return interaction.editReply({ content: '❌ Token không tồn tại hoặc đã hết hạn. Hãy Reset token trong mục Hồ sơ trên web.' });
            if (webUser.discord_id && String(webUser.discord_id) !== userId) {
                return interaction.editReply({ content: '❌ Token này đã được liên kết với một tài khoản Discord khác.' });
            }
            const existingLink = await db.getWebUserByDiscordId(userId);
            if (existingLink && existingLink.id !== webUser.id) {
                return interaction.editReply({ content: '❌ Tài khoản Discord này đã liên kết với một tài khoản web khác.' });
            }
            if (String(webUser.discord_id) === userId) {
                return interaction.editReply({ content: `✅ Tài khoản web **${webUser.username}** đã liên kết với Discord này rồi.` });
            }

            // Gộp coin + ACOIN: ví web (web_<id>) -> Discord. Trừ ví web TRƯỚC,
            // nếu cộng Discord lỗi thì hoàn lại (không mất coin).
            const webKey = `web_${webUser.id}`;
            const webBalance = await db.getCoins(webKey);
            let newBalance = await db.getCoins(userId);
            if (webBalance > 0) {
                const debit = await db.tryDebitCoins(webKey, webBalance);
                if (!debit.ok) throw new Error('Số dư ví web vừa thay đổi, thử lại.');
                try { newBalance = await db.updateCoins(userId, webBalance); }
                catch (e) { await db.updateCoins(webKey, webBalance).catch(() => {}); throw e; }
            }
            const webAcoin = await db.getAcoin(webKey);
            let newAcoin = await db.getAcoin(userId);
            if (webAcoin > 0) {
                const debit = await db.tryDebitAcoin(webKey, webAcoin);
                if (!debit.ok) throw new Error('Số dư ACOIN ví web vừa thay đổi, thử lại.');
                try { newAcoin = await db.updateAcoin(userId, webAcoin); }
                catch (e) { await db.updateAcoin(webKey, webAcoin).catch(() => {}); throw e; }
            }
            await db.updateWebUser(webUser.id, { discord_id: userId });
            await saveDiscordProfile(interaction.user);

            // Gộp số link đã vượt của tài khoản web vào Discord trong kỳ hiện tại
            try {
                const period = await weekly.getLinkPeriod();
                await db.mergeLinkStats(`web_${webUser.id}`, userId, period);
            } catch (e) {
                console.error('[connect] không gộp được BXH vượt link:', e.message);
            }

            hook('bot:user:connected', {
                discordId: userId, webUserId: webUser.id,
                username: webUser.username, newBalance, mergedWebBalance: webBalance,
            });
            const adminNote = (await isAdmin(userId)) ? '\n🛡️ Bạn là **admin**, mục Quản trị đã mở trên web.' : '';
            return interaction.editReply({
                content: `✅ Liên kết thành công với tài khoản web **${webUser.username}**!\n💰 Coin đã đồng bộ: **${newBalance} xu**${adminNote}`
            });
        } catch (error) {
            console.error('[connect] lỗi:', error);
            return interaction.editReply({ content: `❌ Lỗi liên kết: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /disconnect - huỷ liên kết Discord <-> web (ngược của /connect)
    if (interaction.commandName === 'disconnect') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            // Mặc định gộp coin về Discord; 'web' thì gộp về ví web.
            const target = String(interaction.options.getString('giu_coin') || 'discord') === 'web' ? 'web' : 'discord';
            // internal: true = bot gọi nội bộ nên route bỏ qua mật khẩu web (client HTTP không set được).
            const data = await web.invokeApi('post', '/api/profile/unlink-discord', {
                webUser, body: { target }, internal: true,
            });
            const moved = (data && data.moved) || { coins: 0, acoin: 0 };
            hook('bot:user:disconnected', { discordId: userId, webUserId: webUser.id, target });
            return interaction.editReply({
                content: `✅ Đã huỷ liên kết với tài khoản web **${webUser.username}**.\n💰 Đã gộp **${Number(moved.coins) || 0} coin** và **${Number(moved.acoin) || 0} ACOIN** về **${target === 'web' ? 'tài khoản web' : 'Discord'}**.`,
            });
        } catch (error) {
            console.error('[disconnect] lỗi:', error);
            return interaction.editReply({ content: `❌ Huỷ liên kết thất bại: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /token — lấy token web (không hết hạn; dùng cho /connect và Developer API)
    if (interaction.commandName === 'token') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const user = await ensureWebUserForDiscord(userId, interaction.user);
            const sync = await db.getCoins(userId);
            const needRename = !/[A-Za-z]/.test(String(user.username || ''));
            hook('bot:user:token', {
                discordId: userId, webUserId: user.id,
                username: user.username, needsRename: needRename,
            });
            return interaction.editReply({
                content: [
                    '🔑 **Token đăng nhập web của bạn** (không hết hạn; dùng cho `/connect` và Developer API):',
                    `\`\`\`${user.link_token}\`\`\``,
                    '🔄 Token chỉ mất hiệu lực khi bạn bấm **Reset token** trong Hồ sơ.',
                    `👤 Tài khoản web: **${user.username}**`,
                    `💰 Số dư Discord: **${sync} xu**`,
                    needRename ? '⚠️ Tên tài khoản hiện chỉ có số. Khi đăng nhập web bạn sẽ được yêu cầu đổi tên.' : '',
                    '🌐 Dán token ở tab **Token Discord** trên web để đăng nhập.',
                ].filter(Boolean).join('\n'),
            });
        } catch (error) {
            console.error('[token] lỗi:', error);
            return interaction.editReply({ content: `❌ Lỗi lấy token: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /2fa — dùng chung API 2FA của web (setup/enable/disable/code/secret/status).
    if (interaction.commandName === '2fa') {
        const action = interaction.options.getString('hanhdong') || 'code';
        const confirmCode = String(interaction.options.getString('xacnhan') || '').trim();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const linked = await ensureWebUserForDiscord(userId, interaction.user);
            const user = (db.getWebUserById && await db.getWebUserById(linked.id)) || linked;
            if (action === 'code') {
                if (!user.twofa_enabled || !user.twofa_secret) {
                    return interaction.editReply({ content: '❌ Tài khoản web này chưa bật 2FA. Dùng `/2fa hanhdong:setup` rồi `enable` để bật.' });
                }
                if (user.twofa_lock_until && Date.parse(user.twofa_lock_until) > Date.now()) {
                    return interaction.editReply({ content: `🔒 Tài khoản đang bị khoá đến ${user.twofa_lock_until} do sai mã 2FA quá 3 lần.` });
                }
                return interaction.editReply({ content: `🔐 Mã 2FA: \`${twofa.currentCode(user.twofa_secret)}\`\n⏱️ Mã đổi mỗi 15 giây.` });
            }

            const apiMethod = ['setup', 'enable', 'disable'].includes(action) ? 'post' : 'get';
            const apiPath = action === 'status' ? '/api/2fa/status'
                : action === 'secret' ? '/api/2fa/secret'
                    : `/api/2fa/${action}`;
            const body = (action === 'enable' || action === 'disable') ? { code: confirmCode } : {};
            const result = await web.invokeApi(apiMethod, apiPath, { webUser: user, body });
            hook('bot:2fa:sync', { userId, action });
            if (action === 'status') {
                return interaction.editReply({ content: `🔐 2FA: ${result.enabled ? 'đang bật' : 'chưa bật'}\n🔑 Secret: ${result.secretConfigured ? 'đã có' : 'chưa có'}\n⏱️ Chu kỳ: ${twofa.STEP_SECONDS}s${result.lockedUntil ? `\n🔒 Khoá đến: ${result.lockedUntil}` : ''}` });
            }
            if (action === 'secret') {
                return interaction.editReply({ content: result.secret
                    ? `🔑 Secret 2FA: \`${result.secret}\`\n⏱️ Mã đổi mỗi ${result.stepSeconds || twofa.STEP_SECONDS}s.`
                    : '❌ Chưa có secret. Dùng `/2fa hanhdong:setup` để tạo.' });
            }
            if (action === 'setup') {
                return interaction.editReply({ content: `✅ Đã tạo secret 2FA: \`${result.secret}\`\nNhập \`/2fa hanhdong:enable xacnhan:<mã 6 số>\` để bật.` });
            }
            return interaction.editReply({ content: `✅ 2FA đã ${action === 'enable' ? 'bật' : 'tắt'} cho tài khoản web của bạn.` });
        } catch (error) {
            console.error('[2fa] lỗi:', error);
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /topup — gọi trực tiếp handler web (/api/topup/*), không gọi HTTP nội bộ.
    if (interaction.commandName === 'topup') {
        const action = interaction.options.getString('hanhdong');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            const code = String(interaction.options.getString('code') || '').trim();
            const serial = String(interaction.options.getString('serial') || '').trim();
            const telco = String(interaction.options.getString('telco') || '').trim();
            const amount = interaction.options.getInteger('sotien');
            let result;
            if (action === 'cauhinh') {
                result = await web.invokeApi('get', '/api/topup/config', { webUser });
                const amounts = (result.amounts || []).map(a => `${(a.amount || 0).toLocaleString('vi-VN')}đ → ${a.coins} xu`).join(', ');
                return interaction.editReply({ content: `💳 **Nạp coin**\n• Trạng thái: ${result.configured ? 'sẵn sàng' : 'chưa cấu hình'}\n• Mệnh giá: ${amounts || '(chưa có)'}\n• Tỷ giá ngân hàng: ${result.bankRate || 0} xu/10.000đ` });
            }
            if (action === 'the') {
                result = await web.invokeApi('post', '/api/topup/cards', {
                    webUser,
                    body: { code, serial, telco, amount },
                });
                return interaction.editReply({ content: `✅ Đã gửi thẻ \`${result.order.id}\`. Xu sẽ được cộng khi thẻ xác nhận.` });
            }
            if (action === 'nganhang') {
                result = await web.invokeApi('post', '/api/topup/bank/request', { webUser, body: { amount } });
                const dep = result.deposit || {};
                const accounts = Array.isArray(dep.accounts) ? dep.accounts
                    : (() => { try { return JSON.parse(dep.accounts || '[]'); } catch (e) { return []; } })();
                const bankLines = accounts.map(a => `• ${a.bank_label || a.bank || ''}: ${a.account_number || ''} (${a.account_name || ''})`).join('\n');
                return interaction.editReply({ content: `🏦 **Mã nạp** \`${dep.code || ''}\`\nNội dung: \`${dep.transferContent || dep.code || ''}\`\n${bankLines}\nHết hạn: ${dep.expiresAt || ''}`.slice(0, 1900) });
            }
            if (action === 'kiemtra') {
                result = await web.invokeApi('get', '/api/topup/bank/status', {
                    webUser,
                    query: { ...(code ? { code } : {}), refresh: '1' },
                });
                const dep = result.deposit;
                if (!dep) return interaction.editReply({ content: '📭 Không tìm thấy mã nạp của bạn.' });
                return interaction.editReply({ content: `🏦 Mã \`${dep.code}\`: **${dep.status}** · ${dep.coins || 0} xu${dep.message ? ` · ${dep.message}` : ''}` });
            }
            result = await web.invokeApi('get', '/api/topup/history', { webUser });
            const orders = (result.orders || []).slice(0, 10).map(o => `• \`${o.id}\` · ${o.amount || 0}đ · ${o.status}${o.coins ? ` · +${o.coins} xu` : ''}`);
            const deposits = (result.deposits || []).slice(0, 5).map(d => `• ${d.code} · ${d.status}`);
            return interaction.editReply({ content: `📜 **Lịch sử nạp coin**\n${orders.join('\n') || '(chưa có thẻ)'}\n${deposits.join('\n') || ''}`.slice(0, 1900) });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /thongbao — cùng nguồn KV `admin_notification` với toast trên web.
    if (interaction.commandName === 'thongbao') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            const result = await web.invokeApi('get', '/api/notification', { webUser });
            const n = result.notification;
            return interaction.editReply({ content: n ? `🔔 ${n.message}\n⏳ ${n.expiresAt || ''}` : '📭 Hiện không có thông báo nào.' });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /withdraw - tạo/xem yêu cầu rút (dùng chung handler web).
    if (interaction.commandName === 'withdraw') {
        const action = interaction.options.getString('hanhdong');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            if (action === 'tao') {
                const amountVnd = Number(interaction.options.getString('menhgia') || 0);
                const email = String(interaction.options.getString('email') || '').trim();
                const result = await web.invokeApi('post', '/api/withdraw/request', { webUser, body: { amountVnd, email } });
                const row = result.request || {};
                return interaction.editReply({
                    content: `✅ Đã tạo yêu cầu rút **${Number(row.amountVnd || 0).toLocaleString('vi-VN')}đ** · giữ **${row.coins} coin** (phí ${row.feePercent || 0}%).\n💰 Số dư: **${result.newBalance} xu**.`,
                });
            }
            const result = await web.invokeApi('get', '/api/withdraw/history', { webUser });
            const rows = (result.requests || []).slice(0, 10).map(r =>
                `• ${Number(r.amountVnd || 0).toLocaleString('vi-VN')}đ · ${r.status} · ${r.coins} coin · ${String(r.createdAt || '').slice(0, 10)}`);
            return interaction.editReply({ content: `📋 **Lịch sử rút tiền**\n${rows.join('\n') || 'Chưa có yêu cầu.'}`.slice(0, 1900) });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /donate - tạo/xem/huỷ/donate qua handler web.
    if (interaction.commandName === 'donate') {
        const action = interaction.options.getString('hanhdong');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            const id = String(interaction.options.getString('id') || '').trim();
            const amount = interaction.options.getInteger('sotien');
            if (action === 'tao') {
                const row = await web.invokeApi('post', '/api/donate', {
                    webUser, body: { amount, message: interaction.options.getString('noidung') || '' },
                });
                return interaction.editReply({ content: `✅ Đã tạo yêu cầu donate \`${row.request.id}\` · ${row.request.amount} coin.` });
            }
            if (action === 'xem') {
                const result = await web.invokeApi('get', '/api/donate', { webUser });
                const rows = (result.requests || []).slice(0, 10).map(r =>
                    `• \`${r.id}\` · ${r.username} · ${r.donated}/${r.amount} coin${r.message ? ` · ${r.message}` : ''}`);
                return interaction.editReply({ content: `🎁 **Yêu cầu donate đang mở**\n${rows.join('\n') || 'Chưa có yêu cầu.'}`.slice(0, 1900) });
            }
            if (!id) return interaction.editReply({ content: '❌ Cần `id` yêu cầu.' });
            if (action === 'huy') {
                // invokeApi khớp route theo path mẫu, không phải path đã resolve.
                await web.invokeApi('post', '/api/donate/:id/cancel', { webUser, params: { id } });
                return interaction.editReply({ content: '✅ Đã huỷ yêu cầu donate.' });
            }
            const result = await web.invokeApi('post', '/api/donate/:id/pay', { webUser, params: { id }, body: { amount } });
            return interaction.editReply({ content: `✅ Đã donate ${result.total - result.fee} coin (phí ${result.fee}). Số dư: ${result.newBalance}.` });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /devapi - xem token / đặt IP whitelist.
    if (interaction.commandName === 'devapi') {
        const action = interaction.options.getString('hanhdong');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            if (action === 'ip') {
                const ips = String(interaction.options.getString('ips') || '').trim();
                if (!ips) return interaction.editReply({ content: '❌ Nhập danh sách IP/CIDR (cách nhau dấu phẩy).' });
                const saved = await web.invokeApi('post', '/api/devapi/ips', { webUser, body: { ips } });
                return interaction.editReply({ content: `✅ Đã lưu IP: ${(saved.ips || []).join(', ') || '(mọi IP)'}` });
            }
            const config = await web.invokeApi('get', '/api/devapi/config', { webUser });
            return interaction.editReply({ content: `🔑 **Developer API token**\n\`${config.token}\`\n🌐 IP: ${(config.ips || []).join(', ') || 'mọi IP'}\nGiới hạn: ${config.rateLimitPerMinute || 120} request/phút.` });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /hub — Admin Hub trên Discord: mọi thao tác đi qua handler web tương ứng.
    if (interaction.commandName === 'hub') {
        if (!(await isAdmin(userId))) {
            return interaction.reply({ content: '❌ Lệnh này chỉ dành cho admin.', flags: MessageFlags.Ephemeral });
        }
        const group = interaction.options.getString('nhom');
        const action = interaction.options.getString('hanhdong');
        const id = String(interaction.options.getString('id') || '').trim();
        const name = String(interaction.options.getString('ten') || '').trim();
        const message = String(interaction.options.getString('noidung') || '').trim();
        const value = interaction.options.getString('giatri');
        const description = String(interaction.options.getString('mota') || '').trim();
        const url = String(interaction.options.getString('url') || '').trim();
        const type = String(interaction.options.getString('loai') || '').trim();
        const amount = interaction.options.getInteger('soluong');
        const enabled = interaction.options.getBoolean('bat');
        const confirmed = interaction.options.getBoolean('xacnhan') === true;
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            const opts = { webUser, body: {}, query: {}, params: {} };
            let method = 'get';
            let routePath = '';
            let extra = null;

            if (group === 'tongquan') routePath = '/api/admin/overview';
            else if (group === 'kinhte') {
                if (action === 'xem') routePath = '/api/admin/economy';
                else if (action === 'dat') {
                    method = 'post'; routePath = '/api/admin/economy';
                    const parsed = parseJsonArg(value, {});
                    opts.body = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
                } else if (action === 'reset') { method = 'post'; routePath = '/api/admin/economy/reset'; }
                else if (action === 'migrate') {
                    if (!confirmed) return interaction.editReply({ content: '❌ Cần `xacnhan:true` để chạy migration x10.' });
                    method = 'post'; routePath = '/api/admin/economy/migrate-x10'; opts.body = { confirm: true }; extra = { migrate: true };
                }
            } else if (group === 'gmail') {
                if (action === 'xem') routePath = '/api/admin/gmail';
                else {
                    if (!id) return interaction.editReply({ content: '❌ Cần `id` của bản ghi Gmail.' });
                    method = 'post';
                    if (action === 'duyet') routePath = '/api/admin/gmail/:id/approve';
                    else if (action === 'tu') { routePath = '/api/admin/gmail/:id/reject'; opts.body = { reason: message }; }
                    else if (action === 'ghim') { routePath = '/api/admin/gmail/:id/pin'; opts.body = { pinned: enabled === true }; }
                    opts.params = { id };
                }
            } else if (group === 'thongbao') {
                if (action === 'gui') { method = 'post'; routePath = '/api/admin/notification'; opts.body = { message }; }
                else if (action === 'xoa') { method = 'delete'; routePath = '/api/admin/notification'; }
                else routePath = '/api/notification';
            } else if (group === 'shop') {
                if (action === 'xem') routePath = '/api/admin/items';
                else if (action === 'them') {
                    method = 'post'; routePath = '/api/admin/items';
                    opts.body = { name, description, price: value, logoUrl: url, category: type, accounts: message };
                } else if (action === 'themnhap') {
                    if (!id) return interaction.editReply({ content: '❌ Cần `id` sản phẩm để thêm kho.' });
                    method = 'post'; routePath = '/api/admin/items/:id/stock'; opts.params = { id }; opts.body = { accounts: message };
                } else if (action === 'xoa') {
                    if (!id) return interaction.editReply({ content: '❌ Cần `id` sản phẩm để xoá.' });
                    method = 'delete'; routePath = '/api/admin/items/:id'; opts.params = { id };
                }
            } else if (group === 'plugin') {
                if (action === 'xem') routePath = '/api/admin/plugins';
                else if (action === 'them') { method = 'post'; routePath = '/api/admin/plugins'; opts.body = { name, url }; }
                else {
                    if (!id) return interaction.editReply({ content: '❌ Cần `id` plugin.' });
                    opts.params = { id };
                    if (action === 'naplai') { method = 'post'; routePath = '/api/admin/plugins/:id/reload'; }
                    else if (action === 'nguon') { method = 'post'; routePath = '/api/admin/plugins/:id/source'; opts.body = { url }; }
                    else if (action === 'dat') { method = 'patch'; routePath = '/api/admin/plugins/:id'; opts.body = { enabled: enabled !== false }; }
                    else if (action === 'xoa') { method = 'delete'; routePath = '/api/admin/plugins/:id'; }
                }
            } else if (group === 'napcoin') {
                if (action === 'xem') routePath = '/api/admin/topup/orders';
                else if (action === 'duyet') {
                    if (!id || !(amount > 0)) return interaction.editReply({ content: '❌ Cần `id` đơn và `soluong` xu > 0.' });
                    method = 'post'; routePath = '/api/admin/topup/orders/:id/credit'; opts.params = { id }; opts.body = { coins: amount };
                }
            } else if (group === 'tuan') {
                if (action === 'xem') routePath = '/api/admin/weekly-rewards';
                else if (action === 'payout') { method = 'post'; routePath = '/api/admin/payout'; }
                else if (action === 'dat') {
                    method = 'post'; routePath = '/api/admin/weekly-rewards'; opts.body = { rewards: parseJsonArg(value, []) };
                } else if (action === 'reset' || action === 'xoa') { method = 'delete'; routePath = '/api/admin/weekly-rewards'; }
            } else if (group === 'nen') {
                if (action === 'xem') routePath = '/api/admin/background';
                else if (action === 'xoa') { method = 'delete'; routePath = '/api/admin/background'; }
                else { method = 'post'; routePath = '/api/admin/background'; opts.body = { url }; }
            } else if (group === 'mangxa') {
                if (action === 'xem') routePath = '/api/admin/social-links';
                else if (action === 'xoa') { method = 'delete'; routePath = '/api/admin/social-links'; }
                else {
                    method = 'post'; routePath = '/api/admin/social-links';
                    const youtube = String(interaction.options.getString('url') || '').trim();
                    opts.body = { youtubeUrl: youtube, discordUrl: message };
                }
            } else if (group === 'cookie') {
                if (action === 'xem') routePath = '/api/admin/meows/cookie';
                else if (action === 'xoa') { method = 'delete'; routePath = '/api/admin/meows/cookie'; }
                else { method = 'post'; routePath = '/api/admin/meows/cookie'; opts.body = { cookie: message }; }
            } else if (group === 'proxy') {
                if (action === 'xem') routePath = '/api/admin/status-proxy';
                else if (action === 'xoa') { method = 'delete'; routePath = '/api/admin/status-proxy'; }
                else { method = 'post'; routePath = '/api/admin/status-proxy'; opts.body = { proxy: url || message }; }
            }
            if (!routePath) return interaction.editReply({ content: `❌ Tổ hợp \`${group}/${action}\` chưa được hỗ trợ.` });

            const result = await web.invokeApi(method, routePath, opts);
            hook('bot:hub:sync', { userId, group, action, routePath, method });
            return interaction.editReply({ content: formatHubResult(group, action, { ...(result || {}), ...(extra || {}) }).slice(0, 1900) });
        } catch (error) {
            console.error('[hub] lỗi:', error);
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /plugin <ten>:<lenh> — gọi lệnh do plugin đăng ký
    if (interaction.commandName === 'plugin') {
        const raw = String(interaction.options.getString('lenh') || '').trim();
        const idx = raw.indexOf(':');
        const pluginName = idx === -1 ? raw : raw.slice(0, idx).trim();
        const commandName = idx === -1 ? raw : raw.slice(idx + 1).trim();
        if (!pluginName || !commandName) {
            return interaction.reply({ content: '❌ Dùng định dạng `/plugin tên:lệnh`, ví dụ `/plugin hello:ping`.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const cmd = pluginEngine.getCommand(commandName, pluginName);
            if (!cmd) {
                const available = pluginEngine.list()
                    .map(p => `${p.name}: ${p.commands.map(c => c.name).join(', ') || '(không có lệnh)'}`)
                    .join('\n') || '(chưa có plugin nào)';
                return interaction.editReply({ content: `❌ Không tìm thấy lệnh \`${commandName}\` trong plugin \`${pluginName}\`.\n\nLệnh có sẵn:\n${available}`.slice(0, 1900) });
            }
            hook('bot:plugin:command', {
                pluginId: cmd.pluginId, pluginName, commandName, userId,
            });
            await cmd.execute({ interaction, db, api: pluginEngine.apiFor(cmd.pluginId) });
            hook('bot:plugin:executed', {
                pluginId: cmd.pluginId, pluginName, commandName, userId,
            });
        } catch (error) {
            console.error(`[plugin:${commandName}] lỗi:`, error);
            const msg = `❌ Lỗi plugin: ${error.message}`.slice(0, 1900);
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content: msg }).catch(() => {});
            else await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return;
    }

    // LỆNH /getlink
    if (interaction.commandName === 'publisher') {
        const sub = interaction.options.getSubcommand();
        const userId = interaction.user.id;
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const base = (process.env.RENDER_DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
            if (sub === 'tao') {
                const rawUrl = String(interaction.options.getString('url') || '').trim();
                const title = String(interaction.options.getString('ten') || '').trim();
                let link;
                try {
                    link = await publisher.createLink({ userKey: userId, targetUrl: rawUrl, title, base });
                } catch (e) {
                    return interaction.editReply({ content: `❌ ${e.message}` });
                }
                const lines = [
                    '✅ **Đã tạo link rút gọn!**',
                    `🔗 ${link.url}`,
                    `➡️ Chuyển hướng tới: ${link.targetUrl}`,
                ];
                if (link.title) lines.push(`🏷️ ${link.title}`);
                hook('bot:publisher:create', { userId, code: link.code, targetUrl: link.targetUrl });
                return interaction.editReply({ content: lines.join('\n') });
            }
            if (sub === 'danhsach') {
                const { links, counts } = await publisher.listLinks({ userKey: userId, base, limit: 10 });
                if (!links.length) {
                    return interaction.editReply({ content: '📭 Bạn chưa có link rút gọn nào. Dùng `/publisher tao url:...` để tạo.' });
                }
                const rows = links.map((l, i) =>
                    `${i + 1}. ${l.url} → ${l.targetUrl} · ${l.clicks} lượt${l.title ? ` · ${l.title}` : ''}`);
                return interaction.editReply({
                    content: `🔗 **Link rút gọn của bạn** (${counts.total} link · ${counts.clicksTotal} lượt)\n${rows.join('\n')}`.slice(0, 1900),
                });
            }
            if (sub === 'thongke') {
                const { counts } = await publisher.listLinks({ userKey: userId, base, limit: 500 });
                return interaction.editReply({ content: `📊 **Thống kê Publisher**\n• Tổng link: **${counts.total}**\n• Tổng lượt vượt: **${counts.clicksTotal}**` });
            }
            if (sub === 'kiemtra') {
                const raw = String(interaction.options.getString('ma') || '').trim();
                const data = await publisher.check(raw, base);
                if (!data.found) return interaction.editReply({ content: '❌ Không tìm thấy link này.' });
                return interaction.editReply({ content: `🔗 ${data.url}\n➡️ ${data.targetUrl}\n👁️ ${data.clicks} lượt vượt` });
            }
            if (sub === 'xoa') {
                const code = publisher.extractCode(interaction.options.getString('ma'));
                const row = await db.getPublisherLinkByCode(code);
                if (!row || String(row.user_key) !== String(userId)) {
                    return interaction.editReply({ content: '❌ Không tìm thấy link của bạn với mã đó.' });
                }
                await db.deletePublisherLink(row.id);
                hook('bot:publisher:delete', { userId, code: row.code });
                return interaction.editReply({ content: `🗑️ Đã xoá link /p/${row.code}.` });
            }
            return interaction.editReply({ content: '❌ Lệnh con không hợp lệ.' });
        } catch (e) {
            console.error('[publisher] lỗi Discord:', e);
            return interaction.editReply({ content: `❌ Lỗi: ${e.message}` });
        }
    }

    if (interaction.commandName === 'getlink') {
        const provider = linkProviders.get(interaction.options.getString('provider') || 'link4m');
        if (!provider) {
            return interaction.reply({ content: '❌ Dịch vụ không hợp lệ.', flags: MessageFlags.Ephemeral });
        }
        const today = getTodayString();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            const currentCount = await db.checkDailyLimit(userId, provider.id, today);
            if (currentCount >= provider.dailyMax) {
                return await interaction.editReply({ content: `❌ Bạn đã đạt giới hạn **${provider.dailyMax} lần/ngày** cho dịch vụ này.` });
            }

            const sessionId = crypto.randomBytes(16).toString('hex');
            await db.createSession(sessionId, userId, provider.id);
            const base = (process.env.RENDER_DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
            const targetUrl = `${base}/redeem?sid=${sessionId}`;

            // Link từ Discord chưa có trình duyệt gốc: lưu theme setting, để trang redeem gán trình duyệt lần đầu mở.
            let botTheme = 'bubble';
            try {
                const webUser = await db.getWebUserByDiscordId(userId);
                if (webUser && (await db.getKv(`theme:${webUser.id}`)) === 'classic') botTheme = 'classic';
            } catch (e) { /* giữ bubble mặc định */ }
            await db.setKv(`redeem_meta:${sessionId}`, JSON.stringify({ browserId: null, theme: botTheme, webUrl: base }));

            let finalUrl;
            try {
                finalUrl = await linkProviders.shorten(provider.id, targetUrl);
            } catch (e) {
                await db.getAndDeleteSession(sessionId).catch(() => {});
                await db.setKv(`redeem_meta:${sessionId}`, '').catch(() => {});
                throw e;
            }

            await db.increaseDailyLimit(userId, provider.id, today);
            const linkReward = await invites.linkRewardFor(userId, provider.reward);
            try {
                await db.createLinkHistory({
                    id: randomId(),
                    sid: sessionId,
                    user_id: userId,
                    user_key: userId,
                    provider: provider.id,
                    provider_name: provider.name,
                    url: finalUrl,
                    reward: linkReward.reward,
                    expires_at: nextVnMidnightIso(),
                });
            } catch (e) {
                console.error('[link-history] không lưu lịch sử link Discord:', e.message);
            }
            hook('bot:link:start', {
                userId, provider: provider.id, providerName: provider.name,
                reward: linkReward.reward, dailyMax: provider.dailyMax,
                sid: sessionId, targetUrl, finalUrl,
            });

            const embed = new EmbedBuilder()
                .setColor(provider.color)
                .setTitle(`🔗 LINK NHẬN XU (${provider.name})`)
                .setDescription(`Bấm vào link để vượt nhiệm vụ và nhận **${linkReward.reward} xu**.\nBạn còn **${provider.dailyMax - currentCount - 1}** lượt cho hôm nay.`)
                .addFields({ name: 'Link nhiệm vụ', value: finalUrl });
            await interaction.editReply({ embeds: [embed] });
        } catch (e) {
            await interaction.editReply({ content: `❌ ${e.message}` });
        }
    }

    // LỆNH /tasks — tiến độ từng provider (đồng bộ GET /api/tasks)
    if (interaction.commandName === 'tasks') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const today = getTodayString();
            const providers = Object.values(linkProviders.PROVIDERS);
            const counts = await Promise.all(providers.map(p => db.checkDailyLimit(userId, p.id, today)));
            const lines = providers.map((p, i) => {
                const used = Number(counts[i]) || 0;
                return `${p.name}: **${used}/${p.dailyMax}** · +${p.reward} xu/lần · còn ${Math.max(0, p.dailyMax - used)} lượt`;
            });
            const embed = new EmbedBuilder()
                .setColor(0x39f58a)
                .setTitle('📊 Nhiệm vụ vượt link hôm nay')
                .setDescription(`Ngày ${today}\n${lines.join('\n')}`)
                .setFooter({ text: 'Dùng /getlink để lấy link nhiệm vụ.' });
            return interaction.editReply({ embeds: [embed] });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi tải tiến độ: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /vmosfree — đồng bộ POST /api/device/vmos-free
    if (interaction.commandName === 'vmosfree') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId)) {
            return interaction.editReply({ content: '⏳ Bạn đang có thao tác khác, thử lại sau giây lát.' });
        }
        busyUsers.add(userId);
        try {
            return await claimVmosFreeForUser(interaction, userId);
        } catch (e) {
            console.error('[vmosfree] lỗi:', e);
            return interaction.editReply({ content: `❌ ${e.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(userId);
        }
    }

    // LỆNH /cloudstatus & /cloudphone_status — đồng bộ GET /api/status/cloud
    if (interaction.commandName === 'cloudstatus' || interaction.commandName === 'cloudphone_status') {
        await interaction.deferReply();
        try {
            const force = interaction.commandName === 'cloudphone_status'
                && interaction.options.getBoolean('lam_moi') === true;
            const data = await services.getCloudStatus({ force });
            const embed = new EmbedBuilder()
                .setColor(0x39f58a)
                .setTitle('📡 Cloud Status')
                .setDescription([
                    deviceStatusLine('VMOS Cloud', data.vmos),
                    deviceStatusLine('VSPhone', data.vsphone),
                    deviceStatusLine('UGPhone', data.ugphone),
                ].join('\n'))
                .setFooter({ text: `Nguồn: ${data.source || 'cache'} · ${new Date(data.checkedAt).toLocaleTimeString('vi-VN')}` });
            if (data.errors && data.errors.length) embed.addFields({ name: '⚠️ Lỗi', value: data.errors.join('\n').slice(0, 900) });
            return interaction.editReply({ embeds: [embed] });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi kiểm tra Cloud Status: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /theme — đồng bộ POST /api/profile/theme
    if (interaction.commandName === 'theme') {
        const theme = String(interaction.options.getString('kieu') || '').toLowerCase();
        if (!['bubble', 'classic'].includes(theme)) {
            return interaction.reply({ content: '❌ Theme không hợp lệ.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            await db.setKv(`theme:${webUser.id}`, theme);
            hook('bot:profile:theme', { userId, webUserId: webUser.id, theme });
            return interaction.editReply({ content: theme === 'bubble' ? '🫧 Đã dùng **Bubble Interface** trên web.' : '🪟 Đã dùng giao diện **Classic** trên web.' });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi đổi giao diện: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /username — đồng bộ POST /api/profile/username (tốn 10.000 coin)
    if (interaction.commandName === 'username') {
        const name = String(interaction.options.getString('ten_moi') || '').trim();
        if (!/^[a-zA-Z0-9_]{3,24}$/.test(name) || !/[A-Za-z]/.test(name)) {
            return interaction.reply({ content: '❌ Tên mới phải 3-24 ký tự, chỉ dùng chữ cái, số, gạch dưới và có ít nhất 1 chữ cái.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            const data = await web.invokeApi('post', '/api/profile/username', {
                webUser,
                internal: true,
                body: { username: name },
            });
            hook('bot:profile:username', { userId, webUserId: webUser.id, username: data.username, cost: data.cost });
            return interaction.editReply({ content: `✅ Đã đổi tên tài khoản web thành **${data.username}** (-${data.cost} coin, còn ${data.newBalance}).` });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi đổi tên: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /history — đồng bộ GET /api/purchases + GET /api/transfers
    if (interaction.commandName === 'history') {
        const type = interaction.options.getString('loai');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const webUser = await ensureWebUserForDiscord(userId, interaction.user);
            if (type === 'chuyen') {
                const list = await db.getTransfersByUser(webUser.id, 10);
                if (!list.length) return interaction.editReply({ content: '📭 Chưa có lịch sử chuyển xu nào.' });
                const lines = list.map(t => `• ${Number(t.amount) || 0} xu → ${t.to_label || '?'} (phí ${Number(t.fee) || 0}) · ${String(t.created_at || '').slice(0, 10)}`);
                return interaction.editReply({ content: `💸 **Lịch sử chuyển xu**\n${lines.join('\n')}`.slice(0, 1900) });
            }
            if (type === 'topup') {
                const data = await web.invokeApi('get', '/api/topup/history', { webUser });
                const orders = (data.orders || []).slice(0, 10).map(o => `• \`${o.id}\` · ${o.amount || 0}đ · ${o.status}${o.coins ? ` · +${o.coins} xu` : ''}`);
                const deposits = (data.deposits || []).slice(0, 5).map(d => `• ${d.code} · ${d.status} · ${d.coins || 0} xu`);
                return interaction.editReply({ content: `💳 **Lịch sử nạp coin**\n${orders.join('\n') || '(chưa có thẻ)'}\n${deposits.join('\n') || ''}`.slice(0, 1900) });
            }
            if (type === 'gmail') {
                const summary = await gmailTasks.summary(webUser.id);
                const lines = (summary.submissions || []).slice(0, 10).map(t => `• ${t.email} · ${t.status}${t.rejectReason ? ` (${t.rejectReason})` : ''}`);
                return interaction.editReply({ content: `📨 **Lịch sử Gmail** — chờ ${summary.pending || 0} · duyệt ${summary.approved || 0} · từ chối ${summary.rejected || 0}\n${lines.join('\n') || '(trống)'}`.slice(0, 1900) });
            }
            let list = await db.getPurchasesByUser(webUser.id, 100);
            const pendingApi = list
                .filter(p => meowsShop.isApiPurchase(p) && !String(p.accounts || '').trim())
                .slice(0, 3);
            if (pendingApi.length) {
                await Promise.all(pendingApi.map(p => meowsShop.refreshPurchase(p).catch(() => null)));
                list = await db.getPurchasesByUser(webUser.id, 100);
            }
            list = list.slice(0, 10);
            const orderRows = await db.listOrders({ buyer_id: webUser.id }, 20).catch(() => []);
            const orderLines = (orderRows || []).slice(0, 10).map(o =>
                `• [Shop] ${o.item_name || '?'} ×${Number(o.quantity) || 1} — ${Number(o.total) || 0} ${o.currency === 'acoin' ? 'ACOIN' : 'xu'} · ${String(o.created_at || '').slice(0, 10)} · ${o.status || ''}`);
            if (!list.length && !orderLines.length) return interaction.editReply({ content: '📭 Chưa có lịch sử mua hàng nào.' });
            const lines = [
                ...list.map(p => {
                    const pending = !String(p.accounts || '').trim() && !!String(p.api_order_id || '').trim();
                    return `• ${p.item_name || '?'} ×${Number(p.quantity) || 1} — ${Number(p.total_price) || 0} xu · ${String(p.created_at || '').slice(0, 10)}${pending ? ' · đang xử lý' : ''}`;
                }),
                ...orderLines,
            ];
            return interaction.editReply({ content: `🛒 **Lịch sử mua hàng**\n${lines.join('\n')}`.slice(0, 1900) });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi tải lịch sử: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /buy — đồng bộ POST /api/shop/buy
    if (interaction.commandName === 'buy') {
        const itemId = String(interaction.options.getString('item_id') || '');
        const quantity = interaction.options.getInteger('soluong') || 1;
        const requestedSubType = String(interaction.options.getString('loai') || '').trim();
        if (quantity < 1 || quantity > 10) {
            return interaction.reply({ content: '❌ Số lượng từ 1-10.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId)) {
            return interaction.editReply({ content: '⏳ Bạn đang có thao tác khác, thử lại sau giây lát.' });
        }
        busyUsers.add(userId);
        try {
            let item = await db.getShopItem(itemId);
            if (!item || item.active === false) return interaction.editReply({ content: '❌ Sản phẩm không tồn tại.' });
            item = await shop.reconcileStock(item);
            // Hàng của seller phải mua qua User Shop để có order + trả tiền cho seller.
            if (item.shop_id) return interaction.editReply({ content: '❌ Sản phẩm của seller chỉ mua ở User Shop trên web.' });

            // Hàng API Meows: tồn kho trực tiếp + mua bằng cookie, chờ history trả mail|pass.
            if (meowsShop.isApiItem(item)) {
                let info;
                try {
                    info = await meowsShop.getProductInfo(true);
                } catch (e) {
                    return interaction.editReply({ content: `❌ Không đọc được tồn kho sản phẩm: ${e.message}`.slice(0, 1900) });
                }
                let choice;
                try {
                    choice = meowsShop.resolveSubType(info, requestedSubType, { itemName: item.name });
                } catch (e) {
                    return interaction.editReply({ content: `❌ ${e.message}`.slice(0, 1900) });
                }
                if (choice.stock < quantity) {
                    return interaction.editReply({ content: `❌ Loại "${choice.serviceName}" chỉ còn ${choice.stock} sản phẩm.` });
                }

                const total = Number(item.price) * quantity;
                // Trừ Vcoin trước rồi coin; hoàn đúng ví nếu mua thất bại.
                const debit = await db.tryDebitSpendable(userId, total);
                if (!debit.ok) {
                    return interaction.editReply({ content: `❌ Bạn không đủ xu (cần **${total}**). Số dư: **${debit.spendable} xu**.` });
                }

                const webUser = await ensureWebUserForDiscord(userId, interaction.user);
                const newBalance = debit.spendable;
                let result;
                try {
                    result = await meowsShop.startPurchase({
                        item, quantity, user: webUser, total,
                        unitPrice: Number(item.price), serviceName: choice.serviceName,
                        subTypes: info.subTypes, itemName: item.name,
                        timeoutMs: 5000, intervalMs: 1500,
                    });
                } catch (e) {
                    await db.creditSpent(userId, debit).catch(() => {});
                    return interaction.editReply({ content: `❌ Mua hàng thất bại: ${e.message}`.slice(0, 1900) });
                }

                let record = result.record;
                const deadline = Date.now() + 20000;
                while (result.pending && record && record.status !== 'done' && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    record = await meowsShop.refreshOrder(result.orderId).catch(() => null);
                    if (record && record.status === 'done') {
                        result = { ...result, pending: false, accounts: record.accounts, record };
                    }
                }
                meowsShop.getStock(true).catch(() => null);

                const remaining = Math.max(0, info.stock - quantity);
                if (result.pending) {
                    hook('bot:shop:purchase', {
                        userId, itemId: item.id, itemName: item.name,
                        quantity, total, remaining, newBalance, pending: true,
                    });
                    const webBase = (process.env.RENDER_DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
                    return interaction.editReply({
                        content: `⏳ Đã thanh toán **${total} xu**. API chưa trả tài khoản ngay.\n🧾 OrderId: \`${result.orderId}\`\nTài khoản sẽ tự lưu vào **Lịch sử đơn hàng** trên web: ${webBase}/#orders`.slice(0, 1900),
                    });
                }

                hook('bot:shop:purchase', {
                    userId, itemId: item.id, itemName: item.name,
                    quantity, total, remaining, newBalance,
                });
                return await sendAccountWithCopy(interaction, {
                    header: `Mua ${item.name} thành công!`,
                    copyText: (result.accounts || []).join('\n'),
                    lines: [
                        `📦 Số lượng: **${quantity}** · Kho còn: **${remaining}**`,
                        `💰 Đã trừ: **${total} xu** · Số dư: **${newBalance} xu**`,
                    ],
                });
            }

            if (Number(item.stock) < quantity) return interaction.editReply({ content: `❌ Kho chỉ còn ${item.stock} sản phẩm.` });

            const total = Number(item.price) * quantity;
            let taken;
            try {
                taken = await shop.takeStock(item, quantity);
            } catch (e) {
                return interaction.editReply({ content: `❌ ${e.message}`.slice(0, 1900) });
            }
            // Trừ Vcoin trước rồi coin; hoàn đúng ví và trả kho nếu lưu đơn thất bại.
            const debit = await db.tryDebitSpendable(userId, total);
            if (!debit.ok) {
                const restored = await shop.restoreStock(item, taken.accounts).catch(() => null);
                if (restored) await shop.persistStock(item, restored).catch(() => {});
                return interaction.editReply({ content: `❌ Bạn không đủ xu (cần **${total}**). Số dư: **${debit.spendable} xu**.` });
            }
            const newBalance = debit.spendable;
            try {
                await shop.persistStock(item, taken.stockFields);
                const webUser = await ensureWebUserForDiscord(userId, interaction.user);
                await db.createPurchase({
                    id: randomId(),
                    web_user_id: webUser.id,
                    item_id: item.id,
                    item_name: item.name,
                    quantity,
                    unit_price: Number(item.price),
                    total_price: total,
                    accounts: taken.accounts.join('\n'),
                });
            } catch (e) {
                await db.creditSpent(userId, debit).catch(() => {});
                const restored = await shop.restoreStock(item, taken.accounts);
                if (restored) await shop.persistStock(item, restored).catch(() => {});
                throw e;
            }
            hook('bot:shop:purchase', {
                userId, itemId: item.id, itemName: item.name,
                quantity, total, remaining: taken.remaining, newBalance,
            });
            return await sendAccountWithCopy(interaction, {
                header: `Mua ${item.name} thành công!`,
                copyText: taken.accounts.join('\n'),
                lines: [
                    `📦 Số lượng: **${quantity}** · Kho còn: **${taken.remaining}**`,
                    `💰 Đã trừ: **${total} xu** · Số dư: **${newBalance} xu**`,
                ],
            });
        } catch (e) {
            console.error('[buy] lỗi:', e);
            return interaction.editReply({ content: `❌ Lỗi khi mua: ${e.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(userId);
        }
    }

    // LỆNH /leaderboard — đồng bộ 4 API bảng xếp hạng của web
    if (interaction.commandName === 'leaderboard') {
        const type = interaction.options.getString('loai');
        await interaction.deferReply();
        try {
            let rows = [];
            let title = '🏆 Bảng xếp hạng';
            const isTopup = type === 'topup_bank' || type === 'topup_card';
            if (type === 'invite') {
                rows = await invites.leaderboard(10);
                title = '🤝 Giới thiệu bạn bè';
            } else if (type === 'week' || type === 'all') {
                const period = type === 'week' ? await weekly.getLinkPeriod() : null;
                rows = type === 'week'
                    ? await db.getLinkLeaderboard(period, 10)
                    : await db.getAllTimeLinkLeaderboard(10);
                title = type === 'week' ? `🔗 Vượt link 7 ngày — ${period}` : '🏅 Vượt link tổng';
            } else if (isTopup) {
                const isBank = type === 'topup_bank';
                rows = await db.getTopTopups(isBank ? 'bank' : 'card', 10);
                title = isBank ? '🏦 Top nạp ngân hàng' : '💳 Top nạp thẻ';
            } else {
                rows = await db.getTopCoins(10);
                title = '💰 Bảng xếp hạng xu';
            }
            const lines = [];
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                const key = String(row.user_key || row.user_id || row.user || '');
                const valueKey = type === 'coins' ? 'balance' : (isTopup || type === 'invite') ? 'value' : 'count';
                let name = key.startsWith('web_') ? key : `<@${key}>`;
                if (key.startsWith('web_')) {
                    const u = await db.getWebUserById(key.slice(4));
                    if (u && u.username) name = u.username;
                }
                const value = Number(row[valueKey]) || Number(row.balance) || Number(row.count) || Number(row.value) || 0;
                const unit = isTopup ? 'đ' : type === 'coins' ? ' xu' : type === 'invite' ? ' invite' : ' link';
                lines.push(`${i + 1}. **${name}** — ${value.toLocaleString('en-US')}${unit}`);
            }
            return interaction.editReply({
                embeds: [new EmbedBuilder().setColor(0x39f58a).setTitle(title).setDescription(lines.join('\n') || 'Chưa có dữ liệu.')],
            });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi tải bảng xếp hạng: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH ADMIN /wallpaper, /proxy, /cookie — đồng bộ phần cài đặt web
    if (['wallpaper', 'proxy', 'cookie'].includes(interaction.commandName)) {
        if (!(await isAdmin(userId))) {
            return interaction.reply({ content: '❌ Không có quyền.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            if (interaction.commandName === 'wallpaper') {
                const reset = interaction.options.getBoolean('xoa') === true;
                const url = reset ? '' : String(interaction.options.getString('url') || '').trim();
                if (!reset && url && !/^https?:\/\//i.test(url)) {
                    return interaction.editReply({ content: '❌ URL ảnh phải bắt đầu bằng http:// hoặc https://' });
                }
                if (interaction.options.getString('url') === null && !reset) {
                    const current = await db.getKv('admin_background_url');
                    return interaction.editReply({ content: `🖼️ Ảnh nền hiện tại: ${current || '(mặc định)'}` });
                }
                await db.setKv('admin_background_url', url);
                hook('bot:admin:background', { url, by: userId });
                return interaction.editReply({ content: url ? `✅ Đổi ảnh nền web thành \`${url}\`.` : '✅ Đặt lại ảnh nền mặc định.' });
            }

            if (interaction.commandName === 'proxy') {
                const reset = interaction.options.getBoolean('xoa') === true;
                const value = reset ? '' : interaction.options.getString('proxy');
                if (value === null && !reset) {
                    const current = await db.getKv('meows_status_proxy');
                    return interaction.editReply({ content: `🌐 Proxy đang dùng: ${maskProxy(current)}` });
                }
                const proxy = services.normalizeStatusProxy(value || '');
                await db.setKv('meows_status_proxy', proxy);
                hook('bot:admin:proxy', { proxy: maskProxy(proxy), by: userId });
                return interaction.editReply({ content: proxy ? `✅ Đổi proxy thành \`${maskProxy(proxy)}\`.` : '✅ Đã xoá proxy.' });
            }

            const reset = interaction.options.getBoolean('xoa') === true;
            const raw = reset ? '' : interaction.options.getString('cookie');
            if (raw === null && !reset) {
                const configured = !!(await services.getMeowsCookie());
                return interaction.editReply({ content: `🍪 Cookie mua nhanh ASYNCTAS: ${configured ? 'đã cấu hình' : 'chưa cấu hình'}.` });
            }
            const cookie = reset ? '' : services.normalizeMeowsCookie(raw || '');
            await db.setKv(services.MEOWS_COOKIE_KEY, cookie);
            await db.setKv('meows_cookie_updated_at', new Date().toISOString());
            hook('bot:admin:cookie', { by: userId, configured: !!cookie });
            return interaction.editReply({ content: cookie ? '✅ Đã cập nhật cookie ASYNCTAS.' : '✅ Đã xoá cookie ASYNCTAS.' });
        } catch (e) {
            return interaction.editReply({ content: `❌ Lỗi cài đặt: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /vi
    if (interaction.commandName === 'vi') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const coins = await db.getCoins(userId);
            await interaction.editReply({ content: `💰 Số dư của bạn: **${coins} xu**` });
        } catch (error) {
            await interaction.editReply({ content: `❌ Lỗi khi lấy số dư.` });
        }
    }

    // LỆNH /gift - user tự tạo giftcode trích ví (USER-XXXXX), phí 3%
    if (interaction.commandName === 'gift') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const amount = interaction.options.getInteger('xutat');
            const fee = Math.ceil(amount * 0.03);
            const total = amount + fee;
            const balance = await db.getCoins(userId);
            if (balance < total) return interaction.editReply({ content: `❌ Không đủ xu (cần ${total}: ${amount} + phí ${fee}). Số dư: ${balance} xu.` });
            const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
            const code = 'USER-' + Array.from(crypto.randomBytes(5), b => chars[b % chars.length]).join('');
            const newBalance = await db.updateCoins(userId, -total);
            try {
                await db.createGiftCode(code, amount);
            } catch (e) {
                await db.updateCoins(userId, total).catch(() => {});
                throw e;
            }
            hook('bot:giftcode:create', { userId, code, amount, fee });
            return interaction.editReply({ content: `🎁 Đã tạo mã \`${code}\` trị giá **${amount} xu** (phí ${fee} xu).\n💰 Số dư: **${newBalance} xu**` });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /code
    if (interaction.commandName === 'code') {
        const giftCode = interaction.options.getString('gift_code').trim();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            let redeemed;
            try {
                redeemed = await giftcodes.redeem(userId, giftCode);
            } catch (error) {
                return await interaction.editReply({ content: `❌ ${error.message}` });
            }
            if (!redeemed) return await interaction.editReply({ content: `❌ Gift Code không hợp lệ hoặc đã được sử dụng.` });

            const amount = redeemed.amount;
            let newBalance;
            try {
                newBalance = await db.updateCoins(userId, amount);
            } catch (e) {
                // Cộng xu lỗi: trả code lại để user thử lại, không mất mã.
                await giftcodes.restore(redeemed).catch(() => {});
                throw e;
            }
            hook('bot:giftcode', { userId, code: redeemed.code, amount, kind: redeemed.kind, newBalance });
            await interaction.editReply({ content: `✅ Nhập code thành công! Bạn nhận được **${amount} xu**.\n💰 Số dư mới: **${newBalance} xu**` });
        } catch (error) {
            await interaction.editReply({ content: `❌ Lỗi khi nhập code.` });
        }
    }

    // LỆNH /bypass - vượt link qua api.bypass.lat, chỉ trừ xu khi thành công.
    if (interaction.commandName === 'bypass') {
        const provider = String(interaction.options.getString('provider') || '').trim().toLowerCase();
        const targetUrl = String(interaction.options.getString('url') || '').trim();
        const entry = bypassApi.findProvider(provider);
        if (!entry) return interaction.reply({ content: '❌ Provider bypass không hợp lệ.', flags: MessageFlags.Ephemeral });
        const last = bypassCooldown.get(userId) || 0;
        if (Date.now() - last < 5000) {
            return interaction.reply({ content: '⏳ Chờ vài giây rồi thử lại.', flags: MessageFlags.Ephemeral });
        }
        bypassCooldown.set(userId, Date.now());
        // Chặn Map phình mãi: dọn entry cũ khi vượt ngưỡng.
        if (bypassCooldown.size > 500) {
            const cutoff = Date.now() - 60 * 60 * 1000;
            for (const [cooldownUser, at] of bypassCooldown) if (at < cutoff) bypassCooldown.delete(cooldownUser);
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const cost = economy.snapshot().deviceCosts.BYPASS || 10;
        const result = await bypassApi.bypassAndCharge({ provider, url: targetUrl, userKey: userId, cost });
        if (!result.ok) {
            return interaction.editReply({ content: `❌ ${result.error || 'Bypass thất bại.'} (Chưa trừ xu.)`.slice(0, 1900) });
        }
        const lines = [String(result.text || '').slice(0, 1500)];
        if (result.url) lines.push(`🔗 ${result.url}`);
        lines.push(`💰 Đã trừ ${result.cost} xu · còn ${result.newBalance} xu.`);
        return interaction.editReply({ content: lines.filter(Boolean).join('\n').slice(0, 1900) });
    }

    // LỆNH /asynctas (giữ handler alias cũ /meows) — mua UGPhone / UmoCloud.
    if (interaction.commandName === 'asynctas' || interaction.commandName === 'meows') {
        const provider = String(interaction.options.getString('provider') || '').toUpperCase();
        const cost = economy.snapshot().deviceCosts[provider];
        if (!cost) return interaction.reply({ content: '❌ Dịch vụ không hợp lệ.', flags: MessageFlags.Ephemeral });

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId)) {
            return interaction.editReply({ content: '⏳ Bạn đang có thao tác khác, thử lại sau giây lát.' });
        }
        busyUsers.add(userId);
        try {
            return await buyMeowsForUser(interaction, userId, provider);
        } catch (error) {
            console.error(`[asynctas:${provider}] lỗi:`, error);
            return interaction.editReply({ content: `❌ ${error.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(userId);
        }
    }

    // LỆNH /reg - mở panel chọn dịch vụ
    if (interaction.commandName === 'reg') {
        hook('bot:device:reg:panel', { userId });
        return interaction.reply({ ...buildRegPanel(userId), flags: MessageFlags.Ephemeral });
    }

    // LỆNH /buycloud (mở bảng nhập dữ liệu)
    if (interaction.commandName === 'buycloud') {
        const cloudId = interaction.options.getString('provider');
        // Buy Device: hỗ trợ nhiều backend cho từng provider
        const validProviders = ['VM_HANAMI', 'VM_CTVM', 'VS_HANAMI', 'UG_HANAMI', 'UG'];
        if (!validProviders.includes(cloudId)) {
            return interaction.reply({ content: '❌ Provider không hợp lệ.', flags: MessageFlags.Ephemeral });
        }
        const provider = cloudId === 'UG' || cloudId === 'UG_HANAMI' ? 'UG' : cloudId.startsWith('VM') ? 'VM' : 'VS';
        const backend = cloudId.includes('CTVM') ? 'ctvm' : cloudId.includes('HANAMI') ? 'hanami' : 'ug';
        const server = interaction.options.getString('server');
        if (provider === 'UG' && !services.cloudServerFor('UG', server)) {
            return interaction.reply({ content: '❌ UGPhone cần chọn thêm **server** (khu vực).', flags: MessageFlags.Ephemeral });
        }
        const cost = autobuy.cloudBuyCost(economy.snapshot().deviceCosts);
        const usesLocalStorage = provider === 'UG' && backend === 'ug';
        const isCtvm = provider === 'VM' && backend === 'ctvm';
        const wantShare = !usesLocalStorage && !isCtvm && interaction.options.getBoolean('lay_link_share') === true;
        const inputLabel = isCtvm ? `Tài khoản VMOS (${cost} xu)` : 
                         usesLocalStorage ? `Local Storage UGPhone (${cost} xu)` : 
                         `Tài khoản|Mật khẩu (${cost} xu)`;
        const inputPlaceholder = isCtvm ? 'email|password' : 
                                usesLocalStorage ? 'Dán chuỗi Local Storage vào đây' : 
                                'mail|matkhau';
        const input = new TextInputBuilder()
            .setCustomId('input_data')
            .setLabel(inputLabel)
            .setStyle(isCtvm || usesLocalStorage ? TextInputStyle.Paragraph : TextInputStyle.Short)
            .setPlaceholder(inputPlaceholder)
            .setRequired(true)
            .setMaxLength(4000);
        const modal = new ModalBuilder()
            .setCustomId(`buycloud:${cloudId}:${usesLocalStorage ? (server || '-') : '-'}:${wantShare ? '1' : '0'}`)
            .setTitle(`Mua ${CLOUD_NAMES[provider]}${backend === 'ctvm' ? ' (CTVM)' : backend === 'ug' ? ' (UG)' : ''}${usesLocalStorage && server ? ' - ' + server : ''} · ${cost} xu`)
            .addComponents(new ActionRowBuilder().addComponents(input));
        return interaction.showModal(modal);
    }

    // LỆNH /daily
    if (interaction.commandName === 'daily') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId)) return interaction.editReply({ content: '⏳ Bạn đang có thao tác khác, thử lại sau giây lát.' });
        busyUsers.add(userId);
        try {
            const today = getTodayString();
            const claimed = await db.checkDailyLimit(userId, 'daily', today);
            if (claimed > 0) {
                return await interaction.editReply({ content: '⏰ Hôm nay bạn đã nhận quà rồi. Quay lại vào ngày mai (sau 0h giờ VN) nhé!' });
            }
            const baseReward = crypto.randomInt(10, 101); // 10-100 xu
            await db.increaseDailyLimit(userId, 'daily', today); // đánh dấu đã nhận trước để chống nhận 2 lần
            let newBalance;
            try {
                newBalance = await db.updateCoins(userId, baseReward);
            } catch (e) {
                // Cộng thưởng lỗi: trả lại lượt daily để user nhận lại được.
                await db.decreaseDailyLimit(userId, 'daily', today).catch(() => {});
                throw e;
            }
            hook('bot:daily:claim', { userId, reward: baseReward, newBalance, date: today });
            await interaction.editReply({ content: `🎁 Quà hàng ngày: bạn nhận được **${baseReward} xu**!\n💰 Số dư: **${newBalance} xu**` });
        } catch (error) {
            console.error('[daily] lỗi:', error);
            await interaction.editReply({ content: '❌ Lỗi khi nhận quà hàng ngày.' });
        } finally {
            busyUsers.delete(userId);
        }
    }

    // LỆNH /pay (phí 5%, người gửi bị trừ đủ số xu, người nhận được số xu sau khi trừ phí)
    if (interaction.commandName === 'pay') {
        const target = interaction.options.getUser('nguoinhan');
        const amount = interaction.options.getInteger('sotien');
        if (target.bot) return interaction.reply({ content: '❌ Không thể chuyển xu cho bot.', flags: MessageFlags.Ephemeral });
        if (target.id === userId) return interaction.reply({ content: '❌ Bạn không thể tự chuyển xu cho chính mình.', flags: MessageFlags.Ephemeral });
        if (amount < PAY_MIN) return interaction.reply({ content: `❌ Số xu tối thiểu mỗi lần chuyển là **${PAY_MIN}**.`, flags: MessageFlags.Ephemeral });
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId) || busyUsers.has(target.id)) {
            return interaction.editReply({ content: '⏳ Một trong hai người đang có giao dịch khác, thử lại sau giây lát.' });
        }
        busyUsers.add(userId); busyUsers.add(target.id);
        try {
            const balance = await db.getCoins(userId);
            if (balance < amount) {
                return await interaction.editReply({ content: `❌ Bạn không đủ xu. Số dư: **${balance} xu**.` });
            }
            const fee = Math.ceil(amount * PAY_FEE_RATE);
            const received = amount - fee;
            const newBalance = await db.updateCoins(userId, -amount);
            try {
                await db.updateCoins(target.id, received);
            } catch (e) {
                await db.updateCoins(userId, amount).catch(() => {}); // hoàn xu nếu cộng cho người nhận thất bại
                throw e;
            }
            // Lưu lịch sử để /history và web /api/transfers cùng thấy (best-effort).
            try {
                const senderWeb = await ensureWebUserForDiscord(userId, interaction.user);
                await db.createTransfer({
                    id: randomId(),
                    from_user_id: senderWeb.id,
                    from_label: interaction.user.username || userId,
                    to_label: target.username || target.id,
                    to_balance_key: target.id,
                    amount,
                    fee,
                });
            } catch (e) {
                console.error('[pay] không lưu được lịch sử chuyển xu:', e.message);
            }
            hook('bot:transfer', { from: userId, to: target.id, amount, fee, received, newBalance });
            await interaction.editReply({ content: `✅ Đã chuyển **${amount} xu** (phí ${fee} xu).\n💰 Số dư còn lại: **${newBalance} xu**` });
            await interaction.followUp({ content: `💸 <@${userId}> đã chuyển cho <@${target.id}> **${received} xu** (phí 5%: ${fee} xu).` }).catch(() => {});
        } catch (error) {
            console.error('[pay] lỗi:', error);
            await interaction.editReply({ content: '❌ Lỗi khi chuyển xu, giao dịch đã được hủy.' });
        } finally {
            busyUsers.delete(userId); busyUsers.delete(target.id);
        }
    }

    // LỆNH /op và /unop (chỉ Owner trong ADMIN_DISCORD_ID)
    if (interaction.commandName === 'op' || interaction.commandName === 'unop') {
        if (!adminIds.includes(userId)) {
            return interaction.reply({ content: '❌ Chỉ Owner mới dùng được lệnh này.', flags: MessageFlags.Ephemeral });
        }
        const pickedUser = interaction.options.getUser('user');
        const targetId = pickedUser ? pickedUser.id : (interaction.options.getString('id') || '').trim();
        if (!/^\d{15,25}$/.test(targetId)) {
            return interaction.reply({ content: '❌ Hãy chọn user hoặc nhập ID Discord hợp lệ (chỉ gồm số).', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            if (adminIds.includes(targetId)) {
                return await interaction.editReply({ content: `❗ <@${targetId}> là Owner (cấu hình ở ADMIN_DISCORD_ID), không đổi được bằng lệnh này.` });
            }
            const already = await db.isAdmin(targetId);
            if (interaction.commandName === 'op') {
                if (already) return await interaction.editReply({ content: `❗ <@${targetId}> đã là admin rồi.` });
                await db.addAdmin(targetId, userId);
                await interaction.editReply({ content: `✅ Đã cấp quyền admin cho <@${targetId}>.` });
            } else {
                if (!already) return await interaction.editReply({ content: `❗ <@${targetId}> không phải admin.` });
                await db.removeAdmin(targetId);
                await interaction.editReply({ content: `✅ Đã thu hồi quyền admin của <@${targetId}>.` });
            }
        } catch (error) {
            console.error('[op/unop] lỗi:', error);
            await interaction.editReply({ content: `❌ Lỗi: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /star - nhận nhiệm vụ đăng ký kênh YouTube
    if (interaction.commandName === 'star') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const today = getTodayString();
            const done = await db.checkDailyLimit(userId, 'star', today);
            if (done >= STAR_DAILY_MAX) {
                return await interaction.editReply({ content: `⏰ Hôm nay bạn đã hoàn thành tối đa **${STAR_DAILY_MAX} nhiệm vụ** rồi. Quay lại vào ngày mai nhé!` });
            }
            if (pendingStarUsers.has(userId)) {
                return await interaction.editReply({ content: '⏳ Bạn đang có nhiệm vụ chờ duyệt. Hãy đợi admin xác nhận trước khi nhận thêm.' });
            }
            const ytbUrl = process.env.YTB_CHANNEL_URL || 'https://youtube.com';
            if (pendingStarUsers.size > 1000) pendingStarUsers.clear(); // chặn Set phình
            pendingStarUsers.add(userId);
            await interaction.editReply({
                content: [
                    `📋 **NHIỆM VỤ: Đăng ký kênh YouTube**`,
                    ``,
                    `**Bước 1:** Truy cập kênh YouTube: ${ytbUrl}`,
                    `**Bước 2:** Bấm nút **Đăng ký** (Subscribe) 🔔`,
                    `**Bước 3:** Chụp màn hình xác nhận đã đăng ký`,
                    `**Bước 4:** Gửi ảnh chụp vào kênh **#${process.env.STAR_CHANNEL_NAME || 'star'}** để admin duyệt`,
                    ``,
                    `💰 Phần thưởng: **${STAR_REWARD} xu** sau khi admin xác nhận`,
                    `📆 Hạn mức: **${STAR_DAILY_MAX - done} lần** còn lại hôm nay`,
                    ``,
                    `⚠️ **Cảnh báo:** Gian lận (ảnh fake/chỉnh sửa) sẽ bị **trừ 20 xu** và hủy nhiệm vụ.`,
                ].join('\n')
            });
        } catch (error) {
            console.error('[star] lỗi:', error);
            pendingStarUsers.delete(userId);
            await interaction.editReply({ content: '❌ Lỗi khi nhận nhiệm vụ.' });
        }
    }

    // LỆNH /sdone - admin xác nhận hoàn thành nhiệm vụ /star
    if (interaction.commandName === 'sdone') {
        if (!(await isAdmin(userId))) {
            return interaction.reply({ content: '❌ Không có quyền.', flags: MessageFlags.Ephemeral });
        }
        const pickedUser = interaction.options.getUser('user');
        const targetId = pickedUser ? pickedUser.id : (interaction.options.getString('id') || '').trim();
        if (!/^\d{15,25}$/.test(targetId)) {
            return interaction.reply({ content: '❌ Hãy chọn user hoặc nhập ID Discord hợp lệ.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(targetId)) {
            return interaction.editReply({ content: '⏳ Người này đang có giao dịch khác, thử lại sau giây lát.' });
        }
        busyUsers.add(targetId);
        try {
            if (!pendingStarUsers.has(targetId)) {
                return await interaction.editReply({ content: `❗ <@${targetId}> không có nhiệm vụ nào đang chờ duyệt.` });
            }
            const today = getTodayString();
            const done = await db.checkDailyLimit(targetId, 'star', today);
            if (done >= STAR_DAILY_MAX) {
                pendingStarUsers.delete(targetId);
                return await interaction.editReply({ content: `❗ <@${targetId}> đã đạt giới hạn **${STAR_DAILY_MAX} nhiệm vụ** hôm nay.` });
            }
            await db.increaseDailyLimit(targetId, 'star', today);
            const newBalance = await db.updateCoins(targetId, STAR_REWARD);
            pendingStarUsers.delete(targetId);
            console.log(`[sdone] ${userId} duyệt ${targetId} (+${STAR_REWARD} xu, hôm nay: ${done + 1}/${STAR_DAILY_MAX})`);
            await interaction.editReply({ content: `✅ Đã xác nhận nhiệm vụ cho <@${targetId}>. Cộng **${STAR_REWARD} xu**. (Hôm nay: ${done + 1}/${STAR_DAILY_MAX})` });
            await interaction.followUp({
                content: `🎉 <@${targetId}> đã hoàn thành nhiệm vụ đăng ký kênh YouTube! Nhận **${STAR_REWARD} xu**. 💰 Số dư: **${newBalance} xu**`
            }).catch(() => {});
        } catch (error) {
            console.error('[sdone] lỗi:', error);
            await interaction.editReply({ content: `❌ Lỗi: ${error.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(targetId);
        }
    }

    // LỆNH /adcoin <set|cong|tru> <số> (Admin)
    if (interaction.commandName === 'adcoin') {
        if (!(await isAdmin(userId))) {
            return interaction.reply({ content: '❌ Không có quyền.', flags: MessageFlags.Ephemeral });
        }
        const action = interaction.options.getString('hanhdong');
        const amount = interaction.options.getInteger('sotien');
        const currency = interaction.options.getString('loai') || 'coin';
        if (!['coin', 'acoin'].includes(currency)) {
            return interaction.reply({ content: '❌ Loại tiền không hợp lệ.', flags: MessageFlags.Ephemeral });
        }
        const unit = currency === 'acoin' ? 'ACOIN' : 'xu';
        const pickedUser = interaction.options.getUser('user');
        const targetId = pickedUser ? pickedUser.id : (interaction.options.getString('id') || '').trim();
        if (!/^\d{15,25}$/.test(targetId)) {
            return interaction.reply({ content: '❌ Hãy chọn user hoặc nhập ID Discord hợp lệ (chỉ gồm số).', flags: MessageFlags.Ephemeral });
        }
        if (action !== 'set' && amount < 1) {
            return interaction.reply({ content: `❌ Số ${unit} phải lớn hơn 0.`, flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(targetId)) {
            return interaction.editReply({ content: '⏳ Người này đang có giao dịch khác, thử lại sau giây lát.' });
        }
        busyUsers.add(targetId);
        try {
            const current = currency === 'acoin' ? await readAcoinSafe(targetId) : await db.getCoins(targetId);
            let delta;
            if (action === 'set') delta = amount - current;
            else if (action === 'cong') delta = amount;
            else delta = -Math.min(amount, current); // trừ không xuống dưới 0
            if (delta !== 0) {
                if (currency === 'acoin') await adjustAcoin(targetId, delta);
                else await db.updateCoins(targetId, delta);
            }
            // Đọc lại sau khi ghi để số báo ra luôn khớp số dư thực tế.
            const newBalance = currency === 'acoin' ? await readAcoinSafe(targetId) : await db.getCoins(targetId);
            console.log(`[ADMIN] ${userId} ${action} ${amount} ${unit} -> ${targetId} (${current} => ${newBalance})`);
            const verb = action === 'set' ? 'Đặt' : (action === 'cong' ? 'Cộng' : 'Trừ');
            await interaction.editReply({ content: `✅ ${verb} **${action === 'set' ? amount : Math.abs(delta)} ${unit}** cho <@${targetId}>.\n💰 Số dư: **${current} → ${newBalance} ${unit}**` });
        } catch (error) {
            console.error('[adcoin] lỗi:', error);
            await interaction.editReply({ content: `❌ Lỗi: ${error.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(targetId);
        }
    }

    // LỆNH /gen
    if (interaction.commandName === 'gen') {
        if (!(await hasDiscordAdminRole(userId, 'giftcode_manager'))) {
            return interaction.reply({ content: '❌ Không có quyền.', flags: MessageFlags.Ephemeral });
        }
        const count = interaction.options.getInteger('soluong');
        const coinAmount = interaction.options.getInteger('xuthuong');

        if (count <= 0 || count > 50 || coinAmount <= 0) {
            return interaction.reply({ content: '❌ Số lượng từ 1-50, số xu > 0.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        // Admin thật không cap; quản lý bị trừ vào hạn mức coin gift mỗi ngày.
        const isRealAdmin = await isAdmin(userId);
        let webUser = null;
        try { webUser = await ensureWebUserForDiscord(userId, interaction.user); } catch (e) { webUser = null; }
        // Không xác định được web user thì không được fail-open cap cho người không phải admin.
        if (!webUser && !isRealAdmin) {
            return interaction.editReply({ content: '❌ Không xác định được tài khoản để trừ hạn mức giftcode.' });
        }
        const reserved = webUser
            ? await giftcodeLimits.reserve({ userId: webUser.id, amount: coinAmount * count, isAdmin: isRealAdmin })
            : { ok: true, remaining: null };
        if (!reserved.ok) {
            return interaction.editReply({
                content: `❌ Đã hết hạn mức giftcode hôm nay: cap ${reserved.cap}, đã dùng ${reserved.used}, cần thêm ${reserved.need}.`,
            });
        }
        let created = 0;
        try {
            const giftCodes = [];
            for (let i = 0; i < count; i++) {
                const code = generateGiftCode();
                giftCodes.push(`${code} (${coinAmount} xu)`);
                await db.createGiftCode(code, coinAmount);
                created++;
            }
            const capLine = !isRealAdmin && reserved.remaining != null
                ? `\n📊 Hạn mức hôm nay còn: **${reserved.remaining} coin**.`
                : '';
            await interaction.editReply({
                content: `✅ Đã tạo **${count}** Gift Code (Mỗi code ${coinAmount} xu):${capLine}`,
                files: [{ attachment: Buffer.from(giftCodes.join('\n')), name: `giftcodes_${count}.txt` }]
            });
        } catch (error) {
            // Hoàn phần chưa tạo được vào cap.
            if (webUser) {
                await giftcodeLimits.release({
                    userId: webUser.id, amount: coinAmount * (count - created), isAdmin: isRealAdmin,
                }).catch(() => {});
            }
            console.error('[gen] lỗi:', error, error.cause);
            await interaction.editReply({ content: `❌ Lỗi tạo code: ${error.message}${error.cause ? ' - ' + (error.cause.code || error.cause.message) : ''}`.slice(0, 1800) });
        }
    }

    // LỆNH /clear
    if (interaction.commandName === 'clear') {
        if (!(await isAdmin(userId))) {
            return interaction.reply({ content: '❌ Không có quyền.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const channel = interaction.channel;
            const twoHoursAgo = Date.now() - (2 * 60 * 60 * 1000);
            const messages = await channel.messages.fetch({ limit: 100 });
            const messagesToDelete = messages.filter(msg => msg.author.id === client.user.id && msg.createdTimestamp < twoHoursAgo);

            if (messagesToDelete.size === 0) {
                return await interaction.editReply({ content: 'ℹ️ Không có tin nhắn nào của Bot cũ hơn 2 giờ.' });
            }
            await channel.bulkDelete(messagesToDelete, true);
            await interaction.editReply({ content: `✅ Đã xóa **${messagesToDelete.size}** tin nhắn.` });
        } catch (error) {
            await interaction.editReply({ content: `❌ Lỗi: ${error.message}` });
        }
    }

    // LỆNH /ban /tban /uban (Admin)
    if (['ban', 'tban', 'uban'].includes(interaction.commandName)) {
        // Defer trước để không bị "The application did not respond" khi DB chậm.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!(await isAdmin(userId))) return interaction.editReply({ content: '❌ Không có quyền.' });
        if (!interaction.guild) return interaction.editReply({ content: '❌ Chỉ dùng trong server.' });

        const picked = interaction.options.getUser('user');
        const targetId = picked ? picked.id : String(interaction.options.getString('id') || '').trim();
        if (!/^\d{15,25}$/.test(targetId)) return interaction.editReply({ content: '❌ Chọn user hoặc nhập ID Discord hợp lệ.' });
        const reason = String(interaction.options.getString('lydo') || '').trim() || 'Không có lý do';
        const actor = `${interaction.user.tag} (${interaction.user.id})`;

        try {
            if (interaction.commandName === 'uban') {
                await interaction.guild.members.unban(targetId, `${reason} · bởi ${actor}`.slice(0, 500));
                const left = (await readTempBans()).filter(x => !(x.guildId === interaction.guild.id && x.userId === targetId));
                await writeTempBans(left);
                await accountBans.unlockIdentity(targetId);
                return interaction.editReply({ content: `✅ Đã bỏ ban <@${targetId}>.\n📝 Lý do: ${reason}\n🔓 Tài khoản: đã mở khoá.` });
            }

            if (interaction.commandName === 'tban') {
                const duration = parseBanDuration(interaction.options.getString('thoihan'));
                if (!duration) return interaction.editReply({ content: '❌ Thời hạn không hợp lệ. Ví dụ: `10m`, `2h`, `3d` (tối đa 30d).' });
                await interaction.guild.members.ban(targetId, { reason: `${reason} · tban ${duration.label} · bởi ${actor}`.slice(0, 500) });
                const until = Date.now() + duration.ms;
                await addTempBan(interaction.guild.id, targetId, until, reason, interaction.user.id);
                await accountBans.lockIdentity(targetId, until, reason, actor);
                return interaction.editReply({ content: `✅ Đã ban tạm <@${targetId}> trong **${duration.label}**.\n📝 Lý do: ${reason}\n⏰ Hết hạn: <t:${Math.floor(until / 1000)}:f>\n🔒 Tài khoản: khoá đến hết thời hạn.` });
            }

            const days = interaction.options.getInteger('xoa_tin_nhan') || 0;
            await interaction.guild.members.ban(targetId, {
                reason: `${reason} · bởi ${actor}`.slice(0, 500),
                deleteMessageSeconds: days * 24 * 60 * 60,
            });
            await accountBans.lockIdentity(targetId, null, reason, actor);
            return interaction.editReply({ content: `✅ Đã ban <@${targetId}>${days ? ` và xoá tin nhắn ${days} ngày` : ''}.\n📝 Lý do: ${reason}\n🔒 Tài khoản: khoá vĩnh viễn.` });
        } catch (error) {
            return interaction.editReply({ content: `❌ Không thực hiện được: ${error.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /seller — gửi yêu cầu / admin duyệt / danh sách seller
    if (interaction.commandName === 'seller') {
        const action = String(interaction.options.getString('hanhdong') || '').toLowerCase();
        if (!['request', 'trust', 'list'].includes(action)) {
            return interaction.reply({ content: '[FAIL] Hanh dong khong hop le.', flags: MessageFlags.Ephemeral });
        }
        if (action !== 'request' && !(await hasDiscordAdminRole(userId, 'seller_manager'))) {
            return interaction.reply({ content: '[FAIL] Chi admin hoac seller_manager duoc dung hanh dong nay.', flags: MessageFlags.Ephemeral });
        }
        let targetId = null;
        if (action === 'trust') {
            const picked = interaction.options.getUser('user');
            targetId = picked ? picked.id : String(interaction.options.getString('id') || '').trim();
            if (!/^\d{15,25}$/.test(targetId)) {
                return interaction.reply({ content: '[FAIL] Chon user hoac nhap ID Discord hop le.', flags: MessageFlags.Ephemeral });
            }
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId) || (targetId && busyUsers.has(targetId))) {
            return interaction.editReply({ content: '[WAIT] Dang co thao tac khac, thu lai sau giay lat.' });
        }
        busyUsers.add(userId);
        if (targetId) busyUsers.add(targetId);
        try {
            if (action === 'request') {
                const res = await requestSellerSafe(userId);
                const ok = !res || res.ok !== false;
                const status = (res && (res.status || (res.seller && res.seller.status))) || 'pending';
                hook('bot:seller:request', { userId, ok, status });
                return interaction.editReply({ content: ok
                    ? `[OK] Da gui yeu cau lam seller. Trang thai: ${status}.`
                    : `[FAIL] ${String((res && (res.message || res.error)) || 'Khong gui duoc yeu cau.').slice(0, 300)}` });
            }
            if (action === 'trust') {
                const res = await approveSellerSafe(targetId, userId);
                const status = (res && (res.status || (res.seller && res.seller.status))) || 'active';
                hook('bot:seller:trust', { adminId: userId, targetId, ok: true, status, seller: (res && res.seller) || null });
                return interaction.editReply({ content: `[OK] Da duyet seller <@${targetId}>. Trang thai: ${status}.` });
            }
            const rows = await listSellersSafe();
            const lines = rows.slice(0, 20).map((row, i) => {
                const rawId = String(row.user_id || row.discord_id || row.discordId || row.id || '?');
                const label = /^\d{15,25}$/.test(rawId) ? `<@${rawId}>` : rawId;
                const status = String(row.status || 'pending');
                const name = row.name || row.shop_name || row.username;
                return `${i + 1}. [${status}] ${label}${name ? ' | ' + String(name).slice(0, 40) : ''}`;
            });
            const pending = rows.filter(r => String(r.status) === 'pending').length;
            const active = rows.filter(r => String(r.status) === 'active').length;
            const embed = new EmbedBuilder()
                .setColor(0x39f58a)
                .setTitle('[SELLER] Danh sach')
                .setDescription(lines.join('\n') || 'Chua co seller nao.')
                .addFields({ name: 'Tong hop', value: `pending: ${pending} | active: ${active} | tong: ${rows.length}` });
            return interaction.editReply({ embeds: [embed] });
        } catch (e) {
            console.error('[seller] lỗi:', e);
            return interaction.editReply({ content: `[FAIL] Loi xu ly seller: ${e.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(userId);
            if (targetId) busyUsers.delete(targetId);
        }
    }

    // LỆNH /exchange — đổi coin <-> ACOIN (không cho số dư âm)
    if (interaction.commandName === 'exchange') {
        const loai = String(interaction.options.getString('loai') || '');
        const amount = interaction.options.getInteger('soluong');
        if (!['coin', 'acoin'].includes(loai) || !Number.isInteger(amount) || amount <= 0) {
            return interaction.reply({ content: '[FAIL] Chon loai va so luong > 0.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (busyUsers.has(userId)) {
            return interaction.editReply({ content: '[WAIT] Ban dang co thao tac khac, thu lai sau.' });
        }
        busyUsers.add(userId);
        try {
            const rate = await getExchangeRateSafe();
            if (loai === 'coin') {
                // Theo hợp đồng: đổi coin -> ACOIN nhận floor(amount / rate).
                const acoinGain = Math.floor(amount / rate);
                if (acoinGain < 1) {
                    return interaction.editReply({ content: `[FAIL] Can it nhat **${rate} coin** de doi 1 ACOIN (ty le hien tai: ${rate}:1).` });
                }
                const coinBefore = await db.getCoins(userId);
                if (coinBefore < amount) {
                    return interaction.editReply({ content: `[FAIL] Khong du coin. Can **${amount} coin** de doi ${acoinGain} ACOIN (ty le ${rate}:1). Hien co: **${coinBefore} coin**.` });
                }
                const newCoin = await db.updateCoins(userId, -amount);
                let newAcoin;
                try {
                    newAcoin = await adjustAcoin(userId, acoinGain);
                } catch (e) {
                    await db.updateCoins(userId, amount).catch(() => {}); // hoàn coin nếu cộng ACOIN thất bại
                    throw e;
                }
                hook('bot:exchange', { userId, from: 'coin', to: 'acoin', amount, rate, acoinGain, coinDelta: -amount, newCoin, newAcoin });
                return interaction.editReply({ content: `[OK] Da doi **${amount} coin** -> **${acoinGain} ACOIN**. Ty le: ${rate} coin = 1 ACOIN.\n> Coin: ${newCoin} | ACOIN: ${newAcoin}` });
            }
            const acoinBefore = await readAcoinSafe(userId);
            if (acoinBefore < amount) {
                return interaction.editReply({ content: `[FAIL] Khong du ACOIN. Can **${amount}**, hien co **${acoinBefore}**.` });
            }
            const coinGain = amount * rate;
            const newAcoin = await adjustAcoin(userId, -amount);
            let newCoin;
            try {
                newCoin = await db.updateCoins(userId, coinGain);
            } catch (e) {
                await adjustAcoin(userId, amount).catch(() => {}); // hoàn ACOIN nếu cộng coin thất bại
                throw e;
            }
            hook('bot:exchange', { userId, from: 'acoin', to: 'coin', amount, rate, coinGain, acoinDelta: -amount, coinDelta: coinGain, newCoin, newAcoin });
            return interaction.editReply({ content: `[OK] Da doi **${amount} ACOIN** -> **${coinGain} coin**. Ty le: ${rate} coin = 1 ACOIN.\n> Coin: ${newCoin} | ACOIN: ${newAcoin}` });
        } catch (e) {
            console.error('[exchange] lỗi:', e);
            return interaction.editReply({ content: `[FAIL] Loi doi: ${e.message}`.slice(0, 1900) });
        } finally {
            busyUsers.delete(userId);
        }
    }

    // LỆNH /acoin — số dư + tỷ giá
    if (interaction.commandName === 'acoin') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const [balance, rate] = await Promise.all([readAcoinSafe(userId), getExchangeRateSafe()]);
            return interaction.editReply({ content: [
                `[ACOIN] So du: **${balance} ACOIN**`,
                `> Ty le: **${rate} coin = 1 ACOIN** (10 coin = 2 ACOIN)`,
                `> Doi coin: /exchange coin ${rate} (nhan 1 ACOIN) | Doi ACOIN: /exchange acoin 1 (nhan ${rate} coin)`,
                '> Gia $100 = 100 ACOIN',
            ].join('\n') });
        } catch (e) {
            console.error('[acoin] lỗi:', e);
            return interaction.editReply({ content: `[FAIL] Loi doc so du: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /shops — tìm shop marketplace (tối đa 10)
    if (interaction.commandName === 'shops') {
        const q = String(interaction.options.getString('q') || '').replace(/[<>\n@`]/g, ' ').trim().slice(0, 80);
        const filter = String(interaction.options.getString('filter') || 'all');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            let shops = [];
            let page = 1, totalPages = 1, total = 0, source = 'marketplace';
            if (typeof marketplace.searchShops === 'function') {
                const res = await marketplace.searchShops({ q, filter, page: 1 });
                shops = (res && Array.isArray(res.shops)) ? res.shops : [];
                page = Number(res && res.page) || 1;
                totalPages = Number(res && res.totalPages) || Math.max(1, Math.ceil(shops.length / 10));
                total = Number(res && res.total) || shops.length;
            } else if (typeof db.getShopItems === 'function') {
                const items = await db.getShopItems(true);
                shops = (items || [])
                    .filter(i => !q || String(i.name || '').toLowerCase().includes(q.toLowerCase()))
                    .map(i => ({ id: i.id, name: i.name, rating: null, sales: null, price: i.price }));
                source = 'shop_items';
                total = shops.length;
                totalPages = Math.max(1, Math.ceil(total / 10));
            }
            const top = shops.slice(0, 10);
            if (!top.length) {
                return interaction.editReply({ content: `[SHOP] Khong tim thay shop${q ? ' cho "' + q + '"' : ''}.` });
            }
            const lines = top.map((s, i) => {
                const name = String(s.name || s.shop_name || s.id || '?').replace(/[<>\n@`]/g, ' ').slice(0, 60);
                const id = String(s.id || s.shop_id || '-').slice(0, 40);
                const rating = (s.rating === null || s.rating === undefined) ? '-' : Number(s.rating).toFixed(1);
                const sales = Number(s.sales || s.total_sales || 0);
                const price = (s.price === null || s.price === undefined) ? '' : ` | gia: ${s.price}`;
                return `${i + 1}. **${name}** | id: \`${id}\` | danh gia: ${rating} | ban: ${sales}${price}`;
            });
            const embed = new EmbedBuilder()
                .setColor(0x39f58a)
                .setTitle('[SHOP] Marketplace')
                .setDescription(lines.join('\n').slice(0, 4000))
                .setFooter({ text: `filter: ${filter} | Trang ${page}/${totalPages} | Tong: ${total} | nguon: ${source}` });
            return interaction.editReply({ embeds: [embed] });
        } catch (e) {
            console.error('[shops] lỗi:', e);
            return interaction.editReply({ content: `[FAIL] Loi tim shop: ${e.message}`.slice(0, 1900) });
        }
    }

    // LỆNH /appeal — admin override review/complaint
    if (interaction.commandName === 'appeal') {
        if (!(await hasDiscordAdminRole(userId, 'appeal_manager'))) {
            return interaction.reply({ content: '[FAIL] Chi admin hoac appeal_manager duoc dung lenh nay.', flags: MessageFlags.Ephemeral });
        }
        const type = String(interaction.options.getString('loai') || '');
        const id = String(interaction.options.getString('id') || '').trim();
        const approve = interaction.options.getBoolean('approve');
        const note = String(interaction.options.getString('note') || '').replace(/[<>\n@]/g, ' ').trim().slice(0, 500);
        if (!['review', 'complaint'].includes(type) || !id || typeof approve !== 'boolean') {
            return interaction.reply({ content: '[FAIL] Thieu loai, id hoac approve.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const decision = {
                status: approve ? 'approved' : 'rejected',
                approved: approve,
                note,
                decided_by: userId,
                decided_at: new Date().toISOString(),
            };
            const mpMethod = type === 'review' ? 'decideReview' : 'decideComplaint';
            const dbMethod = type === 'review' ? 'updateReview' : 'updateComplaint';
            let decidedVia = null;
            // Ưu tiên hàm dùng chung của marketplace (cùng luật với web).
            if (typeof marketplace[mpMethod] === 'function') {
                try {
                    const res = await marketplace[mpMethod](id, approve, note);
                    if (!res || res.ok !== false) decidedVia = 'marketplace';
                } catch (e) {
                    console.error(`[appeal] marketplace.${mpMethod} lỗi:`, e.message);
                }
            }
            if (!decidedVia && typeof db[dbMethod] === 'function') {
                try {
                    await db[dbMethod](id, decision);
                    decidedVia = 'db';
                } catch (e) {
                    console.error(`[appeal] ${dbMethod} lỗi:`, e.message);
                }
            }
            if (!decidedVia) {
                await db.setKv(`bot_appeal:${type}:${id}`, JSON.stringify(decision));
                decidedVia = 'kv';
            }
            hook('bot:appeal:decision', { adminId: userId, type, id, approve, note, decidedVia, updatedInDb: decidedVia === 'db' });
            return interaction.editReply({ content: `[OK] Da ${approve ? 'chap nhan' : 'tu choi'} ${type} \`${id}\`. Ghi chu: ${note || '-'}.${decidedVia === 'kv' ? ' (Da luu KV vi cac helper chua san sang)' : ''}` });
        } catch (e) {
            console.error('[appeal] lỗi:', e);
            return interaction.editReply({ content: `[FAIL] Loi xu ly appeal: ${e.message}`.slice(0, 1900) });
        }
    }
}

// Bọc toàn bộ handler: lỗi ở bất kỳ lệnh/nút/modal nào cũng được phản hồi cho Discord.
client.on('interactionCreate', interaction => handleInteraction(interaction)
    .catch(error => {
        // Interaction đã hết hạn/đã ack (10062): bỏ qua, không cố reply nữa (tránh spam lỗi).
        const code = Number(error && (error.code || (error.rawError && error.rawError.code)));
        if (code === 10062 || /Unknown interaction/i.test(String(error && error.message))) {
            console.warn('[bot] interaction hết hạn (10062), bỏ qua:', interaction.commandName || interaction.customId || '?');
            return null;
        }
        return replyInteractionError(interaction, error);
    }));

// Ban tạm: quét mỗi phút; chạy lại ngay khi bot ready để xử lý mục quá hạn lúc offline.
setInterval(() => processTempBans().catch(e => console.error('[tban]', e.message)), 60 * 1000).unref?.();
client.once('clientReady', () => processTempBans().catch(e => console.error('[tban]', e.message)));

// Cloud Status: fetch API chính chủ VMOS + VSPhone mỗi 5s, gist vẫn ghi mỗi 5p để fallback.
// Web và bot lệnh /cloudstatus không gọi Hanami lúc user xem.
if (process.env.DISABLE_CLOUD_STATUS_PROBE !== '1') {
    services.startVmosCloudStatusScheduler();
}

if (process.env.DISABLE_BOT === '1') {
    console.log('[BOT] DISABLE_BOT=1 — bỏ qua đăng nhập Discord (chỉ chạy web).');
} else if (!process.env.DISCORD_TOKEN) {
    console.error('[BOT] Thiếu DISCORD_TOKEN — bot không thể đăng nhập. Kiểm tra biến môi trường trên Render.');
} else {
    // Promise.resolve().then() bắt cả lỗi sync lẫn reject từ client.login().
    Promise.resolve().then(() => client.login(process.env.DISCORD_TOKEN)).catch(err => {
        console.error('[BOT] Đăng nhập thất bại:', (err && err.message) || err);
        // Watchdog sẽ restart process nếu 2 phút vẫn không ready.
    });
}


// ==========================================
// AUTO REJOIN — tự reconnect khi bị disconnect
// ==========================================
client.on('disconnect', () => {
    botDiag.disconnects += 1;
    botDiag.lastDisconnectAt = new Date().toISOString();
    botDiag.lastDisconnectCode = null;
    botDiag.lastDisconnectReason = 'disconnect event';
    console.warn('[BOT] Bị disconnect. Đang thử reconnect...');
});

client.on('shardDisconnect', (event, shardId) => {
    botDiag.disconnects += 1;
    botDiag.lastDisconnectAt = new Date().toISOString();
    botDiag.lastDisconnectCode = event && event.code != null ? event.code : null;
    botDiag.lastDisconnectReason = String((event && event.reason) || `shard ${shardId}`);
    console.warn(`[BOT] Shard ${shardId} disconnect (code ${event.code}). Đang thử reconnect...`);
});

client.on('shardReconnecting', (shardId) => {
    console.log(`[BOT] Shard ${shardId} đang reconnect...`);
});

client.on('shardResume', (shardId, replayedEvents) => {
    console.log(`[BOT] Shard ${shardId} resume OK (${replayedEvents} events replayed).`);
});

client.on('error', (err) => {
    botDiag.errors += 1;
    botDiag.lastError = String((err && err.message) || err).slice(0, 300);
    console.error('[BOT] Lỗi client:', err.message);
});

// KHÔNG destroy + login lại: client.destroy() là vĩnh viễn (ws.destroyed = true,
// isReady() luôn false). Discord.js tự reconnect/identify; nếu 2 phút vẫn không
// ready thì restart cả process (khi có supervisor).
client.ws.on('INVALIDATED', () => {
    botDiag.lastError = 'Gateway session invalidated';
    console.error('[BOT] Session bị invalidate - discord.js sẽ tự identify lại. Nếu 2 phút vẫn không ready, watchdog sẽ restart process.');
});

let notReadySince = 0;
let lastWatchdogLog = 0;
setInterval(() => {
    if (process.env.DISABLE_BOT === '1' || !process.env.DISCORD_TOKEN) return;
    if (client.isReady()) {
        notReadySince = 0;
        lastWatchdogLog = 0;
        return;
    }
    if (!notReadySince) notReadySince = Date.now();
    const downMs = Date.now() - notReadySince;
    if (downMs < 2 * 60 * 1000) return;
    if (Date.now() - lastWatchdogLog < 5 * 60 * 1000) return;
    lastWatchdogLog = Date.now();
    const reason = `Watchdog: bot không ready ${Math.round(downMs / 1000)}s (ws status=${client.ws?.status}, destroyed=${!!client.ws?.destroyed})`;
    console.warn(`[BOT] ${reason}`);
    if (supervised) scheduleProcessRestart(reason);
}, 60 * 1000).unref?.();
} // end RUN_AS_MAIN (Discord bot)

// bắt unhandledRejection để bot không crash
process.on('unhandledRejection', (err) => {
    console.error('[BOT] unhandledRejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
    console.error('[BOT] uncaughtException:', err?.message || err);
});

// Test cần app HTTP và server (null khi chỉ import) mà không bật bot/listen.
module.exports = { app, server, RUN_AS_MAIN };
