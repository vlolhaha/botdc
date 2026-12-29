/**
 * Meows Buy Batcher — gộp nhiều yêu cầu mua cùng 1 lúc thành 1 request API
 * Tránh rate-limit/antibot khi nhiều user bấm mua cùng lúc (0-2s cách nhau).
 *
 * Luồng:
 * 1. User bấm mua → enqueueBuyMeows({ groupId, subType, quantity, userId }) → promise
 * 2. Nếu đang cooldown, yêu cầu được gom vào hàng đợi và chờ (KHÔNG báo lỗi ngay)
 * 3. Đợi batch window (4s) để gom thêm yêu cầu từ các user khác
 * 4. Gọi Meows 1 lần với tổng quantity (POST /api/buy/{groupId})
 * 5. Poll history-order-accounts để lấy danh sách tài khoản
 * 6. Phân phối tài khoản cho từng user theo thứ tự, resolve promise
 */

const services = require('./services');

const BATCH_WINDOW_MS = 4000;    // đợi gom req trong 4 giây trước khi gọi API
const COOLDOWN_MS = 6000;        // cooldown 6 giây giữa các lần gọi mua
const POLL_INTERVAL_MS = 15000;  // poll history mỗi 15 giây
const POLL_MAX_ATTEMPTS = 8;     // tối đa 8 lần (~2 phút)

let queue = [];
let processing = false;
let cooldownUntil = 0;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Đăng ký yêu cầu mua Meows. Trả promise sẽ resolve khi nhận được tài khoản.
 * Nếu đang cooldown, yêu cầu sẽ được gom vào batch và chờ (không báo lỗi ngay).
 */
function enqueueBuyMeows({ groupId, subType, quantity = 1, userId }) {
    return new Promise((resolve, reject) => {
        queue.push({
            groupId,
            subType,
            quantity: Math.max(1, Math.floor(quantity)),
            userId,
            resolve,
            reject,
        });
        processQueue();
    });
}

async function processQueue() {
    if (processing) return;
    processing = true;

    try {
        while (queue.length > 0) {
            // Chờ cooldown hết (user ấn trong cooldown sẽ được gom vào batch này)
            const now = Date.now();
            if (now < cooldownUntil) {
                await sleep(cooldownUntil - now);
            }

            // Đợi batch window để gom thêm yêu cầu từ các user khác
            await sleep(BATCH_WINDOW_MS);

            // Lấy toàn bộ request hiện có trong hàng đợi
            const batch = [...queue];
            queue.length = 0;

            // Gom theo (groupId, subType) — mỗi nhóm gọi 1 API
            const groups = new Map();
            for (const item of batch) {
                const key = `${item.groupId}|${item.subType}`;
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(item);
            }

            for (const [key, items] of groups) {
                const [groupId, subType] = key.split('|');
                const totalQuantity = items.reduce((sum, it) => sum + it.quantity, 0);

                try {
                    // Bước 1: Gửi đơn mua 1 lần với tổng quantity
                    const orderResult = await placeOrder(groupId, totalQuantity, subType);
                    const orderId = orderResult.data?.orderId;
                    if (!orderId) throw new Error('Không nhận được orderId từ Meows');

                    // Bước 2: Poll lấy tài khoản
                    const accounts = await pollOrderHistory(orderId, totalQuantity);

                    // Bước 3: Phân phối tài khoản cho từng user theo thứ tự
                    let idx = 0;
                    for (const item of items) {
                        const userAccounts = accounts.slice(idx, idx + item.quantity);
                        idx += item.quantity;
                        item.resolve({
                            ok: true,
                            orderId,
                            accounts: userAccounts,
                            message: `Mua thành công ${userAccounts.length} tài khoản`,
                        });
                    }
                } catch (err) {
                    for (const item of items) {
                        item.reject(err);
                    }
                }

                // Đặt cooldown sau mỗi lần gọi API (thành công hoặc thất bại)
                cooldownUntil = Date.now() + COOLDOWN_MS;
            }
        }
    } finally {
        processing = false;
    }
}

async function meowsCookie() {
    return services.normalizeMeowsCookie(await services.getMeowsCookie());
}

async function placeOrder(groupId, quantity, subType) {
    const cookie = await meowsCookie();
    if (!cookie) throw new Error('Admin chưa lưu cookie dịch vụ (Quản trị → Cookie).');

    return await services.requestWithFallback(
        `https://meows.vn/api/buy/${groupId}`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                Origin: 'https://meows.vn',
                Referer: 'https://meows.vn/client/account',
                'User-Agent': services.rotateMeowsUa(),
                Cookie: cookie,
            },
            body: JSON.stringify({ quantity, subType }),
            signal: AbortSignal.timeout(60000),
            timeout: 60000,
        },
        { includeWww: false }
    );
}

async function pollOrderHistory(orderId, expectedQuantity) {
    let attempts = 0;
    while (attempts < POLL_MAX_ATTEMPTS) {
        await sleep(POLL_INTERVAL_MS);
        attempts++;

        try {
            const cookie = await meowsCookie();
            const historyResult = await services.requestWithFallback(
                `https://meows.vn/api/history-order-accounts/${orderId}`,
                {
                    method: 'GET',
                    headers: {
                        Accept: 'application/json',
                        Origin: 'https://meows.vn',
                        Referer: 'https://meows.vn/client/account',
                        'User-Agent': services.rotateMeowsUa(),
                        Cookie: cookie,
                    },
                    signal: AbortSignal.timeout(30000),
                    timeout: 30000,
                },
                { includeWww: false }
            );

            if (historyResult.ok) {
                let data = historyResult.parsed || historyResult.data;
                if (!data && historyResult.raw) {
                    try { data = JSON.parse(historyResult.raw); } catch (e) { /* ignore */ }
                }
                let accounts = [];
                const rows = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : null);
                if (rows) {
                    for (const row of rows) {
                        const info = row && (row.account_info || row.account || row);
                        if (Array.isArray(info)) accounts.push(...info);
                        else if (info && typeof info === 'object') accounts.push(info.email || info.account || info);
                        else if (info) accounts.push(info);
                    }
                } else if (data && Array.isArray(data.accounts)) {
                    accounts = data.accounts;
                }
                accounts = accounts.map(a => (a && typeof a === 'object' ? (a.email || a.account || JSON.stringify(a)) : a)).filter(Boolean);

                if (accounts.length >= expectedQuantity) {
                    return accounts.slice(0, expectedQuantity);
                }
                // Chưa đủ, tiếp tục poll
            }
        } catch (e) {
            // Lỗi tạm thời, tiếp tục poll
        }
    }
    throw new Error(`Timeout đợi tài khoản từ Meows sau ${POLL_MAX_ATTEMPTS} lần kiểm tra`);
}

module.exports = { enqueueBuyMeows };
