/**
 * Identicon kiểu GitHub: avatar mặc định sinh từ hash của username/id.
 *
 * - Lưới 5x5 đối xứng qua trục dọc: chỉ sinh cột 0-2 rồi lật sang cột 3-4.
 * - Màu lấy từ hash nên cùng user luôn ra cùng hình/màu, user khác ra hình khác.
 * - Xuất SVG inline hoặc data URI, không gọi mạng.
 *
 * Hàm thuần, dùng chung server (require) và web (window.Identicon) nhờ UMD.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.Identicon = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const GRID_SIZE = 5;

    /** FNV-1a 32-bit: hash chuỗi thành số không dấu, ổn định giữa các lần chạy. */
    function hashString(value) {
        const text = String(value == null ? '' : value);
        let hash = 2166136261 >>> 0;
        for (let i = 0; i < text.length; i += 1) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 16777619) >>> 0;
        }
        return hash >>> 0;
    }

    /** PRNG nhỏ (mulberry32) để tách hash thành dãy bit ổn định. */
    function makeRandom(seed) {
        let state = seed >>> 0;
        return function random() {
            state = (state + 0x6D2B79F5) >>> 0;
            let t = state;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    /** Lưới 5x5 boolean, đối xứng trục dọc; luôn có ít nhất 1 ô bật. */
    function gridFor(value) {
        const random = makeRandom(hashString(value));
        const grid = [];
        let anyOn = false;
        for (let y = 0; y < GRID_SIZE; y += 1) {
            const row = new Array(GRID_SIZE).fill(false);
            for (let x = 0; x < 3; x += 1) {
                const on = random() >= 0.5;
                row[x] = on;
                row[GRID_SIZE - 1 - x] = on;
                if (on) anyOn = true;
            }
            grid.push(row);
        }
        // Seed hiếm khi ra toàn ô tắt: bật 2 ô đối xứng để avatar không trống.
        if (!anyOn) {
            grid[0][0] = true;
            grid[0][GRID_SIZE - 1] = true;
        }
        return grid;
    }

    /** Màu ổn định theo hash: HSL đủ đậm để nhìn rõ trên nền sáng. */
    function colorFor(value) {
        const hue = hashString(value) % 360;
        return `hsl(${hue} 65% 45%)`;
    }

    function escapeAttr(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /**
     * SVG inline cho avatar mặc định.
     * @param {string} value username/id làm seed.
     * @param {{size?: number, className?: string, background?: string}} options
     */
    function identiconSvg(value, options = {}) {
        const size = Math.max(8, Math.min(128, Math.round(Number(options.size) || 32)));
        const className = String(options.className || 'identicon');
        const background = String(options.background || '#eef1f5');
        const color = colorFor(value);
        const cells = [];
        gridFor(value).forEach((row, y) => row.forEach((on, x) => {
            if (on) cells.push(`<rect x="${x}" y="${y}" width="1" height="1"/>`);
        }));
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID_SIZE} ${GRID_SIZE}" width="${size}" height="${size}" class="${escapeAttr(className)}" aria-hidden="true" focusable="false" shape-rendering="crispEdges">`
            + `<rect width="${GRID_SIZE}" height="${GRID_SIZE}" fill="${escapeAttr(background)}"/>`
            + `<g fill="${escapeAttr(color)}">${cells.join('')}</g></svg>`;
    }

    /** Data URI để dùng làm background-image hoặc src khi cần. */
    function identiconDataUri(value, options = {}) {
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(identiconSvg(value, options))}`;
    }

    return { GRID_SIZE, hashString, gridFor, colorFor, identiconSvg, identiconDataUri };
});
