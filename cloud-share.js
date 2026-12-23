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
 * @returns {Promise<object>} { requested, ok, skipped, provider, link, status, message, saved, saveWarning }
 */
async function shareAfterPurchase({ provider, account, shareHours = SHARE_HOURS_DEFAULT, share, save } = {}) {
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
        result = await share({ provider: p.toLowerCase(), account: acc, shareHours: hours });
    } catch (error) {
        result = { ok: false, message: `Không lấy được link share: ${error.message}` };
    }
    result = result && typeof result === 'object' ? result : {};
    out.status = result.status == null ? null : result.status;
    out.data = result.data || null;

    if (!result.ok || !result.link) {
        out.message = result.message || 'Không lấy được link share.';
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
    normalizeShareProvider,
    isShareableProvider,
    parseShareFlag,
    normalizeShareHours,
    buildShareAccount,
    shareAfterPurchase,
    shareWarning,
};
