/**
 * Bộ đếm cửa sổ cố định theo thời gian, in-memory.
 * Dùng cho giới hạn theo GIÂY của Developer API (ngoài hạn mức 120 req/phút).
 * Hàm thuần (nhận `now` để test), không đụng DB/mạng.
 */
'use strict';

const DEFAULT_WINDOW_MS = 1000;
const DEFAULT_PRUNE_CAP = 5000;

/**
 * @param {{windowMs?: number, now?: () => number, pruneCap?: number}} options
 */
function createWindowLimiter({ windowMs = DEFAULT_WINDOW_MS, now = Date.now, pruneCap = DEFAULT_PRUNE_CAP } = {}) {
    const span = Math.max(1, Number(windowMs) || DEFAULT_WINDOW_MS);
    const clock = typeof now === 'function' ? now : Date.now;
    const cap = Math.max(10, Number(pruneCap) || DEFAULT_PRUNE_CAP);
    const buckets = new Map();

    /** Dọn bucket đã hết hạn để Map không phình theo key (token/IP). */
    function prune(at = clock()) {
        for (const [key, bucket] of buckets) if (at >= bucket.reset) buckets.delete(key);
    }

    /** true nếu còn lượt; false khi đã chạm ngưỡng trong cửa sổ hiện tại. */
    function hit(key, max) {
        if (buckets.size > cap) prune();
        const id = String(key);
        const limit = Math.max(1, Number(max) || 1);
        const at = clock();
        const bucket = buckets.get(id);
        if (!bucket || at >= bucket.reset) {
            buckets.set(id, { count: 1, reset: at + span });
            return true;
        }
        if (bucket.count >= limit) return false;
        bucket.count += 1;
        return true;
    }

    /** Số ms còn lại tới khi cửa sổ của key reset (0 nếu không có). */
    function retryAfterMs(key, at = clock()) {
        const bucket = buckets.get(String(key));
        return bucket ? Math.max(0, bucket.reset - at) : 0;
    }

    function size() { return buckets.size; }

    return { hit, prune, retryAfterMs, size };
}

module.exports = { DEFAULT_WINDOW_MS, createWindowLimiter };
