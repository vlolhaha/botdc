/**
 * Cấu hình chung cho các dịch vụ rút gọn link ở cả web và Discord bot.
 * Mỗi provider có reward + số lượt/ngày riêng. /redeem đọc reward từ đây
 * nên web và bot luồng đồng nhất.
 */
const db = require('./database');

const KTRAFFIC_KEY_KV = '2ktraffic_api_key';
let adminKeyCache = '';

async function loadAdminKeys() {
    try {
        adminKeyCache = String((await db.getKv(KTRAFFIC_KEY_KV)) || '');
    } catch (e) {
        adminKeyCache = '';
    }
    return adminKeyCache;
}
function setAdminKey(key) {
    adminKeyCache = String(key || '');
}

const PROVIDERS = {
    link4m: {
        id: 'link4m',
        name: 'Link4M',
        reward: 409,
        dailyMax: 2,
        color: 0xffc107,
        logo: 'https://www.google.com/s2/favicons?domain=link4m.com&sz=128',
    },
    layma: {
        id: 'layma',
        name: 'LayMa',
        reward: 450,
        dailyMax: 2,
        color: 0x8b5cf6,
        logo: 'https://layma.net/assets/favicon.ico',
    },
    bbmkts: {
        id: 'bbmkts',
        name: 'bbmkts',
        reward: 259,
        dailyMax: 1,
        color: 0x22c55e,
        logo: 'https://bbmkts.com/images/iconbb.png',
    },
    ouo: {
        id: 'ouo',
        name: 'ouo',
        reward: 250,
        dailyMax: 2,
        color: 0xf59e0b,
        logo: 'https://ouo.io/favicon.ico',
    },
    '2ktraffic': {
        id: '2ktraffic',
        name: '2ktraffic',
        reward: 250,
        dailyMax: 4,
        color: 0x38bdf8,
        logo: 'https://www.google.com/s2/favicons?domain=2ktraffic.com&sz=128',
    },
    publisher: {
        id: 'publisher',
        name: 'Publisher',
        reward: 50,
        dailyMax: 5,
        color: 0x00d4ff,
        logo: 'https://www.google.com/s2/favicons?domain=publisher.asynctas.com&sz=128',
    },
    advertisers: {
        id: 'advertisers',
        name: 'Advertisers',
        reward: 0,
        dailyMax: 10,
        color: 0xff0066,
        logo: 'https://www.google.com/s2/favicons?domain=advertisers.asynctas.com&sz=128',
    },
};

function get(id) {
    return PROVIDERS[String(id || '').toLowerCase()] || null;
}

function rewardFor(id) {
    const p = get(id);
    return p ? p.reward : 50;
}

function dailyMaxFor(id) {
    const p = get(id);
    return p ? p.dailyMax : 2;
}

function tokenFor(id) {
    switch (String(id)) {
        case 'bbmkts':
            return process.env.BBMKTS_API_TOKEN || process.env.VUOTNHANH_API_TOKEN || '';
        case 'link4m':
            return process.env.LINK4M_API_KEY || '';
        case 'layma':
            return process.env.LAYMA_TOKEN || '';
        case 'ouo':
            return process.env.OUO_API_KEY || '';
        case '2ktraffic':
            return adminKeyCache
                || process.env['2K_KEY']
                || process.env.KTRAFFIC_API_KEY
                || process.env.TWOKTRAFFIC_API_KEY
                || process.env['2KTRAFFIC_API_KEY']
                || '';
        case 'publisher':
            return process.env.PUBLISHER_API_KEY || '';
        case 'advertisers':
            return process.env.ADVERTISERS_API_KEY || '';
        default:
            return '';
    }
}

function ready(id) {
    return !!tokenFor(id);
}

/** Đọc message lỗi từ response provider (nếu có) để FE biết lý do thật. */
function reasonOf(raw, data) {
    if (data && (data.message || data.error || data.status)) {
        return String(data.message || data.error || data.status);
    }
    return String(raw || '').slice(0, 120);
}

/** Rút gọn targetUrl. Ném lỗi nếu provider chưa cấu hình hoặc API trả về rỗng. */
async function shorten(id, longUrl) {
    const provider = get(id);
    if (!provider) throw new Error('Dịch vụ không hợp lệ.');
    const target = String(longUrl || '');
    if (!target) throw new Error('Thiếu URL cần rút gọn.');

    if (provider.id === 'bbmkts') {
        const token = tokenFor('bbmkts');
        if (!token) throw new Error('bbmkts chưa được cấu hình (BBMKTS_API_TOKEN).');
        const apiUrl = `https://bbmkts.com/dapi?token=${encodeURIComponent(token)}&longurl=${encodeURIComponent(target)}&format=text`;
        const res = await fetch(apiUrl, {
            headers: { 'User-Agent': 'ASYNCTAS-link', Accept: 'text/plain, application/json' },
            signal: AbortSignal.timeout(15000),
        });
        const raw = (await res.text()).trim();
        if (!res.ok || !raw) throw new Error(`Lỗi từ bbmkts (${res.status}): ${reasonOf(raw)}`);

        // API có thể trả TEXT hoặc JSON tuỳ bản; hỗ trợ cả hai.
        try {
            const data = JSON.parse(raw);
            if (data.status === 'success' && data.bbmktsUrl && /^https?:\/\//i.test(String(data.bbmktsUrl))) {
                return String(data.bbmktsUrl);
            }
            throw new Error(`Lỗi từ bbmkts: ${reasonOf(raw, data)}`);
        } catch (e) {
            if (/^Lỗi từ bbmkts:/.test(e.message)) throw e;
        }
        if (/^https?:\/\//i.test(raw)) return raw;
        throw new Error(`Lỗi từ bbmkts: ${reasonOf(raw)}`);
    }

    if (provider.id === 'link4m') {
        const token = tokenFor('link4m');
        if (!token) throw new Error('Link4M chưa được cấu hình (LINK4M_API_KEY).');
        const apiUrl = `https://link4m.co/api-shorten/v2?api=${encodeURIComponent(token)}&url=${encodeURIComponent(target)}`;
        const res = await fetch(apiUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
        });
        const raw = await res.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (e) { /* xử lý bên dưới */ }
        if (!res.ok) throw new Error(`Lỗi từ Link4M (${res.status}): ${reasonOf(raw, data)}`);
        if (data && data.status === 'success' && data.shortenedUrl) return data.shortenedUrl;
        throw new Error(`Lỗi từ Link4M: ${reasonOf(raw, data)}`);
    }

    // ouo.io: GET /api/<key>?s=<encoded target> -> plain text URL (có bản trả JSON).
    if (provider.id === 'ouo') {
        const token = tokenFor('ouo');
        if (!token) throw new Error('ouo chưa được cấu hình (OUO_API_KEY).');
        const apiUrl = `https://ouo.io/api/${encodeURIComponent(token)}?s=${encodeURIComponent(target)}`;
        const res = await fetch(apiUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/plain, application/json' },
            redirect: 'manual',
            signal: AbortSignal.timeout(15000),
        });
        // API trả 302 về trang chủ khi key sai — không đi theo redirect để báo lỗi thật.
        if (res.status >= 300 && res.status < 400) {
            throw new Error('Lỗi từ ouo: key ouo.io không hợp lệ hoặc API chuyển hướng.');
        }
        const raw = (await res.text()).trim();
        if (!res.ok || !raw) throw new Error(`Lỗi từ ouo (${res.status}): ${reasonOf(raw)}`);

        let data = null;
        try { data = JSON.parse(raw); } catch (e) { /* response dạng text */ }
        if (data && typeof data === 'object') {
            const shortUrl = data.shortenedUrl || data.short_url || data.shortLink || data.url || data.link
                || (data.data && (data.data.shortenedUrl || data.data.url || data.data.link));
            if (typeof shortUrl === 'string' && /^https?:\/\//i.test(shortUrl)) return shortUrl;
            throw new Error(`Lỗi từ ouo: ${reasonOf(raw, data)}`);
        }
        const text = typeof data === 'string' ? data : raw;
        if (/^https?:\/\//i.test(text)) return text;
        if (/^ouo\.io\//i.test(text)) return `https://${text}`;
        throw new Error(`Lỗi từ ouo: ${reasonOf(raw)}`);
    }

    // 2ktraffic: GET /api/quicklink/api?api=KEY&url=... -> JSON hoặc text URL.
    if (provider.id === '2ktraffic') {
        await loadAdminKeys();
        const token = tokenFor('2ktraffic');
        if (!token) throw new Error('2ktraffic chưa được cấu hình (KTRAFFIC_API_KEY).');
        const apiUrl = `https://2ktraffic.com/api/quicklink/api?api=${encodeURIComponent(token)}&url=${encodeURIComponent(target)}`;
        const res = await fetch(apiUrl, {
            headers: { 'User-Agent': 'ASYNCTAS-link', Accept: 'application/json, text/plain' },
            signal: AbortSignal.timeout(15000),
        });
        const raw = (await res.text()).trim();
        if (!res.ok || !raw) throw new Error(`Lỗi từ 2ktraffic (${res.status}): ${reasonOf(raw) || 'API trả về rỗng'}`);

        let data = null;
        try { data = JSON.parse(raw); } catch (e) { /* response dạng text */ }
        if (data && typeof data === 'object') {
            const shortUrl = data.shortenedUrl || data.short_url || data.shortLink || data.url || data.link;
            if (data.status === 'success' && typeof shortUrl === 'string' && /^https?:\/\//i.test(shortUrl)) {
                return shortUrl;
            }
            throw new Error(`Lỗi từ 2ktraffic: ${reasonOf(raw, data)}`);
        }
        const text = typeof data === 'string' ? data : raw;
        if (/^https?:\/\//i.test(text)) return text;
        throw new Error(`Lỗi từ 2ktraffic: ${reasonOf(raw)}`);
    }

    // LayMa: GET quicklink?tokenUser=...&format=json -> { success, html }
    const token = tokenFor('layma');
    if (!token) throw new Error('LayMa chưa được cấu hình (LAYMA_TOKEN).');
    const apiUrl = `https://api.layma.net/api/admin/shortlink/quicklink?tokenUser=${encodeURIComponent(token)}&format=json&url=${encodeURIComponent(target)}`;
    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(15000) });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { /* xử lý bên dưới */ }
    if (!res.ok) throw new Error(`Lỗi từ LayMa (${res.status}): ${reasonOf(raw, data)}`);
    if (data && data.success === true && data.html) return data.html;
    throw new Error(`Lỗi từ LayMa: ${reasonOf(raw, data)}`);
}

module.exports = {
    PROVIDERS,
    get,
    rewardFor,
    dailyMaxFor,
    tokenFor,
    ready,
    shorten,
    loadAdminKeys,
    setAdminKey,
    KTRAFFIC_KEY_KV,
};
