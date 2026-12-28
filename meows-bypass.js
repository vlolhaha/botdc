/**
 * Meows API Bypass - Tránh bị phát hiện là bot
 * 
 * Sử dụng proxy rotation và user-agent rotation để bypass bot detection
 */

const services = require('./services');
const db = require('./database');

// List user-agents để rotation
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (iPad; CPU OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
];

// List proxies để rotation
const PROXIES = [
    'http://proxy1.example.com:8080',
    'http://proxy2.example.com:8080',
    'http://proxy3.example.com:8080',
    'socks5://proxy1.example.com:1080',
    'socks5://proxy2.example.com:1080',
];

let userAgentIndex = 0;
let proxyIndex = 0;

/**
 * Lấy user-agent tiếp theo để rotation
 */
function getNextUserAgent() {
    const userAgent = USER_AGENTS[userAgentIndex];
    userAgentIndex = (userAgentIndex + 1) % USER_AGENTS.length;
    return userAgent;
}

/**
 * Lấy proxy tiếp theo để rotation
 */
function getNextProxy() {
    const proxy = PROXIES[proxyIndex];
    proxyIndex = (proxyIndex + 1) % PROXIES.length;
    return proxy;
}

/**
 * Gọi API Meows với bypass bot detection
 */
async function callMeowsApi(pathname, options = {}) {
    const {
        method = 'GET',
        body = null,
        auth = true,
        referer,
        timeout = 30000,
        includeReader = false,
        cooldownRetries = 2,
        sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    } = options;

    // Rotation user-agent
    const userAgent = getNextUserAgent();
    
    // Rotation proxy
    const proxy = getNextProxy();
    
    const headers = {
        Accept: 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Sec-Ch-Ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        'Upgrade-Insecure-Requests': '1',
        Origin: 'https://meows.vn',
        Referer: referer || 'https://meows.vn/client/account',
        'User-Agent': userAgent,
    };
    
    if (body) {
        headers['Content-Type'] = 'application/json';
    }
    
    if (auth !== false) {
        const cookie = await services.getMeowsCookie();
        if (cookie) {
            headers.Cookie = cookie;
        } else if (auth !== 'optional') {
            throw new Error('Admin chưa lưu cookie dịch vụ (Quản trị → Cookie).');
        }
    }
    
    // Thêm proxy nếu có
    const fetchOptions = {
        method,
        headers,
        signal: AbortSignal.timeout(timeout),
        timeout,
    };
    
    if (proxy) {
        fetchOptions.agent = new require('https-proxy-agent')(proxy);
    }
    
    if (body) {
        fetchOptions.body = JSON.stringify(body);
    }
    
    let result;
    let data = null;
    
    for (let attempt = 0; ; attempt += 1) {
        try {
            result = await services.requestWithFallback(
                `https://meows.vn${pathname}`,
                fetchOptions,
                { includeReader, includeWww: true }
            );
            
            data = null;
            try {
                data = JSON.parse(result.raw);
            } catch (e) {
                // Giữ raw để báo lỗi
            }
            
            // 429 cooldown = Meows CHƯA xử lý đơn: chờ waitSeconds rồi gửi lại
            const cooldown = result.status === 429 && data && data.cooldown !== false;
            if (cooldown && attempt < cooldownRetries) {
                const waitSeconds = Math.max(1, parseInt(data && data.waitSeconds, 10) || 3);
                console.log(`[Meows] Cooldown detected, waiting ${waitSeconds} seconds...`);
                await sleep(waitSeconds * 1000);
                continue;
            }
            
            break;
        } catch (error) {
            if (attempt < cooldownRetries) {
                console.log(`[Meows] Attempt ${attempt + 1} failed, retrying...`);
                await sleep(1000);
                continue;
            }
            throw error;
        }
    }
    
    if (!result.ok) {
        // 401/403 gần như luôn là cookie hết hạn/chặn -> báo rõ để admin đổi cookie
        if (result.status === 401 || result.status === 403) {
            throw new Error(`Cookie Meows hết hạn hoặc bị chặn (HTTP ${result.status}). Vui lòng đổi cookie trong admin panel.`);
        }
        
        // 429 = quá tải, chờ rồi retry (đã xử lý ở trên)
        if (result.status === 429) {
            throw new Error(`Meows đang quá tải (HTTP 429). Vui lòng thử lại sau.`);
        }
        
        // Lỗi khác
        const raw = String(result.raw || '').slice(0, 500);
        throw new Error(`Lỗi Meows API (HTTP ${result.status}): ${raw}`);
    }
    
    return {
        ok: true,
        data,
        raw: result.raw,
        status: result.status,
        userAgent,
        proxy,
    };
}

/**
 * Lấy danh sách accounts từ Meows
 */
async function getMeowsAccounts() {
    console.log('[Meows] Getting accounts list...');
    return await callMeowsApi('/api/accounts', {
        method: 'GET',
        auth: false, // API accounts có thể gọi công khai
    });
}

/**
 * Mua account từ Meows
 */
async function buyMeowsAccount(groupId, quantity, subType) {
    console.log(`[Meows] Buying account: groupId=${groupId}, quantity=${quantity}, subType=${subType}`);
    
    return await callMeowsApi('/api/buy/' + groupId, {
        method: 'POST',
        body: {
            quantity,
            subType,
        },
        auth: true,
    });
}

/**
 * Lấy lịch sử đơn hàng
 */
async function getMeowsOrderHistory(orderId) {
    console.log(`[Meows] Getting order history for orderId: ${orderId}`);
    
    return await callMeowsApi('/api/history-order-accounts/' + orderId, {
        method: 'GET',
        auth: true,
    });
}

/**
 * Mua account khi có user mua (bypass bot detection)
 */
async function buyMeowsAccountWhenUserBuys(groupId, quantity, subType, userId) {
    console.log(`[Meows] User ${userId} is buying account...`);
    
    try {
        // Bước 1: Gửi đơn hàng
        console.log(`[Meows] User ${userId} submitting order...`);
        const orderResult = await buyMeowsAccount(groupId, quantity, subType);
        
        if (!orderResult.ok) {
            throw new Error(orderResult.message || 'Failed to submit order');
        }
        
        const orderId = orderResult.data?.orderId;
        if (!orderId) {
            throw new Error('No orderId returned from Meows API');
        }
        
        console.log(`[Meows] User ${userId} order submitted: ${orderId}`);
        
        // Bước 2: Chờ và lấy thông tin account
        console.log(`[Meows] User ${userId} waiting for account...`);
        
        let attempts = 0;
        const maxAttempts = 30; // Tối đa 30 lần kiểm tra (5 phút)
        
        while (attempts < maxAttempts) {
            await new Promise(resolve => setTimeout(resolve, 10000)); // Chờ 10 giây giữa các lần kiểm tra
            
            attempts++;
            console.log(`[Meows] User ${userId} checking account status (attempt ${attempts}/${maxAttempts})...`);
            
            try {
                const historyResult = await getMeowsOrderHistory(orderId);
                
                if (historyResult.ok && historyResult.data?.accounts?.length > 0) {
                    const accounts = historyResult.data.accounts;
                    console.log(`[Meows] User ${userId} received accounts: ${accounts.length}`);
                    
                    return {
                        ok: true,
                        orderId,
                        accounts,
                        message: `Mua account thành công cho user ${userId}`,
                    };
                }
                
                if (historyResult.data?.error) {
                    throw new Error(historyResult.data.error);
                }
                
            } catch (error) {
                console.log(`[Meows] User ${userId} check failed:`, error.message);
                
                if (attempts >= maxAttempts) {
                    throw new Error(`Timeout waiting for accounts after ${maxAttempts} attempts`);
                }
            }
        }
        
    } catch (error) {
        console.error(`[Meows] Error buying account for user ${userId}:`, error);
        throw error;
    }
}

module.exports = {
    getMeowsAccounts,
    buyMeowsAccount,
    getMeowsOrderHistory,
    buyMeowsAccountWhenUserBuys,
    callMeowsApi,
    getNextUserAgent,
    getNextProxy,
};