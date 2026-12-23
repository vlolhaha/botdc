/**
 * Chặn mua khi provider cloud đang hết máy + map trạng thái cho chấm xanh/đỏ.
 *
 * Dùng dữ liệu Cloud Status (services.getCloudStatus) mà web/bot đã có:
 * - vmos     -> VMOS
 * - vsphone  -> VSPhone (6h / 8-11h / account)
 * - ugphone  -> UGPhone (UG / UGPhone 2)
 * - umocloud -> UmoCloud
 * - cirroplay -> CirroPlay (chưa có nguồn Cloud Status -> chấm trung tính)
 *
 * Chỉ chặn khi trạng thái CHẮC CHẮN hết máy (hasMachine === false và không phải
 * lỗi tạm thời/chưa cấu hình). Trạng thái lỗi không được làm hỏng việc mua.
 *
 * Dùng chung server (require) và web (window.CloudStock) nhờ UMD.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.CloudStock = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const PROVIDERS = {
        vm: { statusKey: 'vmos', label: 'VMOS' },
        vmos: { statusKey: 'vmos', label: 'VMOS' },
        vs: { statusKey: 'vsphone', label: 'VSPhone' },
        vsvip: { statusKey: 'vsphone', label: 'VSPhone' },
        vs11h: { statusKey: 'vsphone', label: 'VSPhone' },
        ug: { statusKey: 'ugphone', label: 'UGPhone' },
        ug2: { statusKey: 'ugphone', label: 'UGPhone' },
        umo: { statusKey: 'umocloud', label: 'UmoCloud' },
        // CirroPlay chưa có nguồn trạng thái trong Cloud Status: không có dữ liệu
        // thì chấm ở trạng thái trung tính (unknown), không chặn mua.
        cp: { statusKey: 'cirroplay', label: 'CirroPlay' },
    };

    function providerInfo(provider) {
        return PROVIDERS[String(provider || '').toLowerCase()] || null;
    }

    /** Trạng thái Cloud Status của provider: { hasMachine, retryable, unconfigured, ... } hoặc null. */
    function stockState(cloudStatus, provider) {
        const info = providerInfo(provider);
        if (!info || !cloudStatus || typeof cloudStatus !== 'object') return null;
        const item = cloudStatus[info.statusKey];
        return item && typeof item === 'object' ? item : null;
    }

    /**
     * Chấm trạng thái: 'on' (xanh, có máy), 'off' (đỏ, hết máy), 'unknown' (chưa biết).
     * Provider không map được hoặc chưa có dữ liệu -> 'unknown'.
     */
    function dotState(cloudStatus, provider) {
        const item = stockState(cloudStatus, provider);
        if (!item) return 'unknown';
        if (item.hasMachine === true) return 'on';
        if (item.hasMachine === false && !item.retryable && !item.unconfigured) return 'off';
        return 'unknown';
    }

    /** Chắc chắn hết máy mới trả true (lỗi tạm thời/chưa cấu hình thì không chặn). */
    function isOutOfStock(cloudStatus, provider) {
        return dotState(cloudStatus, provider) === 'off';
    }

    /** Thông điệp chính xác khi provider hết máy. */
    function outOfStockMessage(provider) {
        const info = providerInfo(provider);
        const label = info ? info.label : String(provider || 'Cloud');
        return `${label} hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status`;
    }

    return { PROVIDERS, providerInfo, stockState, dotState, isOutOfStock, outOfStockMessage };
});
