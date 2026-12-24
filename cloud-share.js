'use strict';

/**
 * Luồng "mua máy Hanami/AutoBuy -> lấy link share" (VM/VS/CirroPlay).
 *
 * Tách khỏi web.js/server.js để test được bằng provider giả (share/save inject).
 * Nguyên tắc: lấy link share là TUỲ CHỌN sau khi mua. Mọi lỗi share chỉ trả
 * warning, KHÔNG làm hỏng giao dịch mua máy đã thành công.
 */

const SHARE_HOURS_DEFAULT = 12;
const SHARE_HOURS_MAX = 168;

// Máy cloud cần thời gian khởi tạo sau claim; gọi share ngay có thể lỗi
// ("chưa có container", "chưa có token"). Thử ngay lần đầu, lỗi thì chờ rồi
// thử lại tối đa `attempts` lần (mặc định 3 lần, cách nhau 8s).
const SHARE_WAIT_DEFAULT_MS = 0;
const SHARE_RETRY_DEFAULT_MS = 8000;
const SHARE_ATTEMPTS_DEFAULT = 3;

/** Đọc số từ env, không hợp lệ thì dùng fallback. */
function envNum(name, fallback) {
    const raw = process.env[name];
    if (raw == null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Timing share: env SHARE_WAIT_MS / SHARE_RETRY_MS / SHARE_ATTEMPTS; test chạy không chờ. */
function shareTiming() {
    const isTest = process.env.NODE_ENV === 'test';
    return {
        waitMs: envNum('SHARE_WAIT_MS', isTest ? 0 : SHARE_WAIT_DEFAULT_MS),
        retryDelayMs: envNum('SHARE_RETRY_MS', isTest ? 0 : SHARE_RETRY_DEFAULT_MS),
        attempts: Math.max(1, Math.round(envNum('SHARE_ATTEMPTS', SHARE_ATTEMPTS_DEFAULT))),
    };
}

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Gọi share, chờ máy khởi tạo rồi thử lại khi lỗi (chưa có container/token...).
 * @param {object} options
 * @param {string} options.provider    Đã normalize ('vm'|'vs'|'cp').
 * @param {string} options.account     `tài khoản|mật khẩu`.
 * @param {number} [options.shareHours]
 * @param {Function} options.share     async (payload) => { ok, link, ... }
 * @param {number} [options.waitMs]    Chờ trước lần gọi đầu (mặc định từ env/timing).
 * @param {number} [options.attempts]  Số lần gọi tối đa (>=1).
 * @param {number} [options.retryDelayMs] Chờ giữa các lần.
 * @param {Function} [options.sleep]   Inject cho test.
 * @returns {Promise<object>} kết quả lần gọi cuối cùng + { attempts, waitedMs }
 */
async function attemptShare({
    provider,
    account,
    shareHours = SHARE_HOURS_DEFAULT,
    share,
    waitMs,
    attempts,
    retryDelayMs,
    sleep,
} = {}) {
    const timing = shareTiming();
    const wait = waitMs == null ? timing.waitMs : Math.max(0, Number(waitMs) || 0);
    const delay = retryDelayMs == null ? timing.retryDelayMs : Math.max(0, Number(retryDelayMs) || 0);
    const max = Math.max(1, attempts == null ? timing.attempts : Math.round(Number(attempts) || 1));
    const nap = typeof sleep === 'function' ? sleep : defaultSleep;

    if (wait > 0) await nap(wait);

    let result = null;
    for (let i = 1; i <= max; i += 1) {
        try {
            result = await share({ provider, account, shareHours });
        } catch (error) {
            result = { ok: false, message: `Không lấy được link share: ${error.message}` };
        }
        result = result && typeof result === 'object' ? result : { ok: false, message: 'Không lấy được link share.' };
        if (result.ok && result.link) {
            result.attempts = i;
            result.waitedMs = wait + delay * (i - 1);
            return result;
        }
        if (i < max && delay > 0) await nap(delay);
    }
    result = result || { ok: false, message: 'Không lấy được link share.' };
    result.attempts = max;
    result.waitedMs = wait + delay * Math.max(0, max - 1);
    return result;
}

/** 'VM'/'VS'/'CP' (hoặc tên cũ) -> 'VM' | 'VS' | 'CP' | ''. */
function normalizeShareProvider(provider) {
    const raw = String(provider == null ? '' : provider).trim().toUpperCase();
    if (raw === 'VM' || raw === 'VMOS' || raw === 'VMOS CLOUD') return 'VM';
    if (raw === 'VS' || raw === 'VSPHONE' || raw === 'VS PHONE') return 'VS';
    if (raw === 'CP' || raw === 'CIRROPLAY' || raw === 'CIRRO' || raw === 'CIRRO PLAY') return 'CP';
    return '';
}

function isShareableProvider(provider) {
    return normalizeShareProvider(provider) !== '';
}

/** Checkbox/boolean/string từ form hay Discord -> true/false. */
function parseShareFlag(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value === 1;
    const raw = String(value == null ? '' : value).trim().toLowerCase();
    return ['1', 'true', 'on', 'yes', 'co', 'có'].includes(raw);
}

/** shareHours hợp lệ: số nguyên 1..168, mặc định 12. */
function normalizeShareHours(value, fallback = SHARE_HOURS_DEFAULT) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(SHARE_HOURS_MAX, Math.max(1, Math.round(n)));
}

/**
 * Tài khoản để share: giữ đúng `tài khoản|mật khẩu` người dùng đã nhập.
 * Mật khẩu có thể chứa `|` nên chỉ cắt ở dấu | đầu tiên.
 */
function buildShareAccount(inputData) {
    const raw = String(inputData == null ? '' : inputData).trim();
    if (!raw) return '';
    const index = raw.indexOf('|');
    if (index <= 0) return '';
    const account = raw.slice(0, index).trim();
    const password = raw.slice(index + 1).trim();
    if (!account || !password) return '';
    return `${account}|${password}`;
}

/**
 * Chạy share sau khi mua máy thành công.
 * @param {object} options
 * @param {string} options.provider   Provider đã mua (VM/VS).
 * @param {string} options.account    Chuỗi `tài khoản|mật khẩu` đã dùng để mua.
 * @param {number} [options.shareHours=12]
 * @param {Function} options.share    async ({ provider, account, shareHours }) => { ok, status, link, message, data }
 * @param {Function} [options.save]   async (entry) => true | { warning }
 * @param {number} [options.waitMs]   Chờ máy khởi tạo trước khi share (mặc định env/timing).
 * @param {number} [options.attempts] Số lần thử share tối đa (mặc định 3).
 * @returns {Promise<object>} { requested, ok, skipped, provider, link, status, message, saved, saveWarning, attempts }
 */
async function shareAfterPurchase({ provider, account, shareHours = SHARE_HOURS_DEFAULT, share, save, waitMs, attempts, retryDelayMs, sleep } = {}) {
    const p = normalizeShareProvider(provider);
    const hours = normalizeShareHours(shareHours);
    const out = {
        requested: true,
        ok: false,
        skipped: false,
        provider: p,
        link: '',
        status: null,
        message: '',
        saved: false,
        saveWarning: '',
    };

    if (!p) {
        out.skipped = true;
        out.message = 'Provider này không hỗ trợ lấy link share (chỉ VM/VS/CirroPlay).';
        return out;
    }
    const acc = buildShareAccount(account);
    if (!acc) {
        out.message = 'Không lấy được link share: dữ liệu mua không đúng dạng tài khoản|mật khẩu.';
        return out;
    }
    if (typeof share !== 'function') {
        out.message = 'Không lấy được link share: thiếu provider share.';
        return out;
    }

    let result;
    try {
        result = await attemptShare({
            provider: p.toLowerCase(),
            account: acc,
            shareHours: hours,
            share,
            waitMs,
            attempts,
            retryDelayMs,
            sleep,
        });
    } catch (error) {
        result = { ok: false, message: `Không lấy được link share: ${error.message}` };
    }
    result = result && typeof result === 'object' ? result : {};
    out.status = result.status == null ? null : result.status;
    out.data = result.data || null;
    out.attempts = result.attempts == null ? 1 : result.attempts;
    out.waitedMs = result.waitedMs == null ? 0 : result.waitedMs;

    if (!result.ok || !result.link) {
        out.message = result.message || 'Không lấy được link share.';
        if (out.attempts > 1) {
            out.message += ` (đã thử ${out.attempts} lần, máy có thể chưa khởi tạo xong — bấm thử lại sau.)`;
        }
        return out;
    }

    out.ok = true;
    out.link = String(result.link);
    out.message = result.message || 'Đã lấy link share.';

    if (typeof save === 'function') {
        try {
            const saved = await save({
                provider: p,
                account: acc,
                url: out.link,
                shareHours: hours,
            });
            out.saved = saved !== false;
            if (saved && typeof saved === 'object' && saved.warning) out.saveWarning = String(saved.warning);
        } catch (error) {
            out.saved = false;
            out.saveWarning = `Không lưu được link share vào Cloud Manager: ${error.message}`;
        }
    }
    return out;
}

/** Câu cảnh báo hiển thị khi share lỗi (mua máy vẫn thành công). */
function shareWarning(result) {
    if (!result || result.ok || result.skipped) return '';
    return `Máy đã mua thành công nhưng chưa lấy được link share: ${result.message || 'lỗi không rõ'}`;
}

module.exports = {
    SHARE_HOURS_DEFAULT,
    SHARE_HOURS_MAX,
    SHARE_WAIT_DEFAULT_MS,
    SHARE_RETRY_DEFAULT_MS,
    SHARE_ATTEMPTS_DEFAULT,
    shareTiming,
    attemptShare,
    normalizeShareProvider,
    isShareableProvider,
    parseShareFlag,
    normalizeShareHours,
    buildShareAccount,
    shareAfterPurchase,
    shareWarning,
};
