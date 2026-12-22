/**
 * QR code encoder nhỏ, thuần JS, không gọi mạng.
 *
 * - Byte mode (UTF-8), mức sửa lỗi M, version 1-10 (đủ cho otpauth URL và text ngắn).
 * - Xuất ma trận module (true = đen) hoặc SVG inline.
 * - Hàm thuần, dùng chung server (require) và web (window.QrCode) nhờ UMD.
 *
 * Thuật toán theo chuẩn QR: encode byte, chia block + Reed-Solomon, đặt module,
 * thử 8 mask và chọn mask ít điểm phạt nhất.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.QrCode = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Mức sửa lỗi M: [data codewords, ec/block, block nhóm 1, data/block nhóm 1, block nhóm 2, data/block nhóm 2]
    const RS_BLOCKS_M = {
        1: [16, 10, 1, 16, 0, 0],
        2: [28, 16, 1, 28, 0, 0],
        3: [44, 26, 1, 44, 0, 0],
        4: [64, 18, 2, 32, 0, 0],
        5: [86, 24, 2, 43, 0, 0],
        6: [108, 16, 4, 27, 0, 0],
        7: [124, 18, 4, 31, 0, 0],
        8: [154, 22, 2, 38, 2, 39],
        9: [182, 22, 3, 36, 2, 37],
        10: [216, 26, 4, 43, 1, 44],
    };
    const ALIGN = {
        1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
        6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
    };
    const MAX_VERSION = 10;

    // Bảng log/exp GF(256) với đa thức nguyên thuỷ 0x11D.
    const GF_EXP = new Array(512);
    const GF_LOG = new Array(256);
    (function initGf() {
        let x = 1;
        for (let i = 0; i < 255; i += 1) {
            GF_EXP[i] = x;
            GF_LOG[x] = i;
            x <<= 1;
            if (x & 0x100) x ^= 0x11D;
        }
        for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
    })();

    function gfMul(a, b) {
        if (!a || !b) return 0;
        return GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }

    /** Đa thức sinh bậc `degree` cho Reed-Solomon. */
    function rsGenerator(degree) {
        let poly = [1];
        for (let i = 0; i < degree; i += 1) {
            const next = new Array(poly.length + 1).fill(0);
            for (let j = 0; j < poly.length; j += 1) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
            }
            poly = next;
        }
        return poly;
    }

    /** Mã sửa lỗi Reed-Solomon cho 1 block dữ liệu. */
    function rsEcc(data, degree) {
        const gen = rsGenerator(degree);
        const result = data.concat(new Array(degree).fill(0));
        for (let i = 0; i < data.length; i += 1) {
            const factor = result[i];
            if (!factor) continue;
            for (let j = 0; j < gen.length; j += 1) result[i + j] ^= gfMul(gen[j], factor);
        }
        return result.slice(data.length);
    }

    /** Chuỗi -> mảng byte UTF-8. */
    function utf8Bytes(text) {
        const value = String(text == null ? '' : text);
        if (typeof TextEncoder !== 'undefined') return [...new TextEncoder().encode(value)];
        const bytes = [];
        for (const ch of unescape(encodeURIComponent(value))) bytes.push(ch.charCodeAt(0));
        return bytes;
    }

    function pickVersion(byteLength) {
        for (let version = 1; version <= MAX_VERSION; version += 1) {
            const countBits = version < 10 ? 8 : 16;
            const capacity = RS_BLOCKS_M[version][0] * 8;
            if (4 + countBits + byteLength * 8 <= capacity) return version;
        }
        throw new Error('Nội dung quá dài để tạo QR (tối đa version 10).');
    }

    /** Byte mode -> data codewords đã pad. */
    function encodeData(bytes, version) {
        const bits = [];
        const push = (value, length) => {
            for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
        };
        push(4, 4); // byte mode
        push(bytes.length, version < 10 ? 8 : 16);
        for (const byte of bytes) push(byte, 8);
        const capacity = RS_BLOCKS_M[version][0] * 8;
        for (let i = 0; i < 4 && bits.length < capacity; i += 1) bits.push(0);
        while (bits.length % 8 !== 0) bits.push(0);
        const codewords = [];
        for (let i = 0; i < bits.length; i += 8) {
            let value = 0;
            for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j];
            codewords.push(value);
        }
        const pads = [0xEC, 0x11];
        let padIndex = 0;
        while (codewords.length < RS_BLOCKS_M[version][0]) {
            codewords.push(pads[padIndex % 2]);
            padIndex += 1;
        }
        return codewords;
    }

    /** Chia block, tính ECC rồi xen kẽ theo chuẩn. */
    function makeCodewords(dataCodewords, version) {
        const [, ecLength, blocks1, data1, blocks2, data2] = RS_BLOCKS_M[version];
        const blocks = [];
        let offset = 0;
        for (let i = 0; i < blocks1; i += 1) { blocks.push(dataCodewords.slice(offset, offset + data1)); offset += data1; }
        for (let i = 0; i < blocks2; i += 1) { blocks.push(dataCodewords.slice(offset, offset + data2)); offset += data2; }
        const eccBlocks = blocks.map(block => rsEcc(block, ecLength));
        const out = [];
        const maxData = Math.max(...blocks.map(block => block.length));
        for (let i = 0; i < maxData; i += 1) {
            for (const block of blocks) if (i < block.length) out.push(block[i]);
        }
        for (let i = 0; i < ecLength; i += 1) {
            for (const block of eccBlocks) out.push(block[i]);
        }
        return out;
    }

    function placeFinder(matrix, row, col) {
        const size = matrix.length;
        for (let r = -1; r <= 7; r += 1) {
            for (let c = -1; c <= 7; c += 1) {
                const y = row + r;
                const x = col + c;
                if (y < 0 || y >= size || x < 0 || x >= size) continue;
                const dark = (r >= 0 && r <= 6 && (c === 0 || c === 6))
                    || (c >= 0 && c <= 6 && (r === 0 || r === 6))
                    || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
                matrix[y][x] = dark;
            }
        }
    }

    function versionBits(version) {
        let rem = version;
        for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
        return (version << 12) | rem;
    }

    function placeVersion(matrix, version) {
        if (version < 7) return;
        const bits = versionBits(version);
        const size = matrix.length;
        for (let i = 0; i < 18; i += 1) {
            const bit = ((bits >>> i) & 1) === 1;
            const a = size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            matrix[b][a] = bit;
            matrix[a][b] = bit;
        }
    }

    function reserveFormat(matrix) {
        const size = matrix.length;
        for (let i = 0; i < 9; i += 1) {
            if (matrix[8][i] === null) matrix[8][i] = false;
            if (matrix[i][8] === null) matrix[i][8] = false;
        }
        for (let i = 0; i < 8; i += 1) {
            if (matrix[8][size - 1 - i] === null) matrix[8][size - 1 - i] = false;
            if (matrix[size - 1 - i][8] === null) matrix[size - 1 - i][8] = false;
        }
        matrix[size - 8][8] = true; // dark module
    }

    function formatBits(mask) {
        let data = (0 << 3) | mask; // mức M = 00
        let rem = data;
        for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
        return ((data << 10) | rem) ^ 0x5412;
    }

    function placeFormat(matrix, mask) {
        const bits = formatBits(mask);
        const bit = i => ((bits >>> i) & 1) === 1;
        const size = matrix.length;
        for (let i = 0; i <= 5; i += 1) matrix[i][8] = bit(i);
        matrix[7][8] = bit(6);
        matrix[8][8] = bit(7);
        matrix[8][7] = bit(8);
        for (let i = 9; i < 15; i += 1) matrix[8][14 - i] = bit(i);
        for (let i = 0; i < 8; i += 1) matrix[8][size - 1 - i] = bit(i);
        for (let i = 8; i < 15; i += 1) matrix[size - 15 + i][8] = bit(i);
        matrix[size - 8][8] = true;
    }

    function maskBit(mask, x, y) {
        switch (mask) {
            case 0: return (x + y) % 2 === 0;
            case 1: return y % 2 === 0;
            case 2: return x % 3 === 0;
            case 3: return (x + y) % 3 === 0;
            case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
            case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
            case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        }
    }

    /** Điểm phạt theo 4 quy tắc của chuẩn để chọn mask. */
    function penalty(matrix) {
        const size = matrix.length;
        let score = 0;
        const lines = [];
        for (let y = 0; y < size; y += 1) lines.push(matrix[y]);
        for (let x = 0; x < size; x += 1) lines.push(matrix.map(row => row[x]));
        for (const line of lines) {
            let run = 1;
            for (let i = 1; i <= size; i += 1) {
                if (i < size && line[i] === line[i - 1]) run += 1;
                else { if (run >= 5) score += 3 + (run - 5); run = 1; }
            }
            for (let i = 0; i + 6 < size; i += 1) {
                if (!(line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4] && !line[i + 5] && line[i + 6])) continue;
                const before = i >= 4 && line.slice(i - 4, i).every(value => !value);
                const after = i + 11 <= size && line.slice(i + 7, i + 11).every(value => !value);
                if (before) score += 40;
                if (after) score += 40;
            }
        }
        for (let y = 0; y < size - 1; y += 1) {
            for (let x = 0; x < size - 1; x += 1) {
                const value = matrix[y][x];
                if (value === matrix[y][x + 1] && value === matrix[y + 1][x] && value === matrix[y + 1][x + 1]) score += 3;
            }
        }
        const dark = matrix.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
        const percent = (dark * 100) / (size * size);
        score += Math.floor(Math.abs(percent - 50) / 5) * 10;
        return score;
    }

    /**
     * Ma trận module QR: mảng 2 chiều boolean (true = đen).
     * @param {string} text
     */
    function matrix(text) {
        const bytes = utf8Bytes(text);
        const version = pickVersion(bytes.length);
        const size = version * 4 + 17;
        const modules = Array.from({ length: size }, () => new Array(size).fill(null));

        placeFinder(modules, 0, 0);
        placeFinder(modules, 0, size - 7);
        placeFinder(modules, size - 7, 0);
        for (let i = 8; i < size - 8; i += 1) {
            if (modules[6][i] === null) modules[6][i] = i % 2 === 0;
            if (modules[i][6] === null) modules[i][6] = i % 2 === 0;
        }
        const align = ALIGN[version] || [];
        for (const row of align) {
            for (const col of align) {
                if ((row === 6 && col === 6) || (row === 6 && col === size - 7) || (row === size - 7 && col === 6)) continue;
                for (let dy = -2; dy <= 2; dy += 1) {
                    for (let dx = -2; dx <= 2; dx += 1) {
                        modules[row + dy][col + dx] = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
                    }
                }
            }
        }
        reserveFormat(modules);
        placeVersion(modules, version);

        // Ô chức năng không được mask/đặt dữ liệu.
        const isFunction = modules.map(row => row.map(value => value !== null));
        const codewords = makeCodewords(encodeData(bytes, version), version);
        const bits = [];
        for (const codeword of codewords) {
            for (let i = 7; i >= 0; i -= 1) bits.push(((codeword >>> i) & 1) === 1);
        }

        // Đặt dữ liệu theo đường zigzag từ phải sang trái, bỏ cột timing 6.
        let bitIndex = 0;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let vert = 0; vert < size; vert += 1) {
                for (let j = 0; j < 2; j += 1) {
                    const x = right - j;
                    const upward = ((right + 1) & 2) === 0;
                    const y = upward ? size - 1 - vert : vert;
                    if (!isFunction[y][x] && bitIndex < bits.length) {
                        modules[y][x] = bits[bitIndex];
                        bitIndex += 1;
                    }
                }
            }
        }

        let best = null;
        let bestScore = Infinity;
        for (let mask = 0; mask < 8; mask += 1) {
            const candidate = modules.map(row => row.slice());
            for (let y = 0; y < size; y += 1) {
                for (let x = 0; x < size; x += 1) {
                    if (isFunction[y][x]) continue;
                    // Bit dư (remainder) coi như trắng, không bị mask biến thành đen.
                    const value = candidate[y][x] === true;
                    candidate[y][x] = maskBit(mask, x, y) ? !value : value;
                }
            }
            placeFormat(candidate, mask);
            const score = penalty(candidate);
            if (score < bestScore) { bestScore = score; best = candidate; }
        }
        return best;
    }

    /**
     * SVG inline của QR.
     * @param {string} text
     * @param {{size?: number, margin?: number, dark?: string, light?: string, className?: string}} options
     */
    function toSvg(text, options = {}) {
        const modules = matrix(text);
        const marginRaw = Number(options.margin);
        const margin = Number.isFinite(marginRaw) ? Math.max(0, Math.min(10, Math.round(marginRaw))) : 4;
        const size = Math.max(40, Math.min(1024, Math.round(Number(options.size) || 200)));
        const dark = String(options.dark || '#111');
        const light = String(options.light || '#fff');
        const className = String(options.className || 'qr-code');
        const dim = modules.length + margin * 2;
        let pathData = '';
        modules.forEach((row, y) => row.forEach((value, x) => {
            if (value) pathData += `M${x + margin},${y + margin}h1v1h-1z`;
        }));
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${size}" height="${size}" class="${className.replace(/[^\w-]/g, '')}" role="img" aria-label="QR code" shape-rendering="crispEdges">`
            + `<rect width="${dim}" height="${dim}" fill="${light.replace(/[^\w#(),.% -]/g, '')}"/>`
            + `<path d="${pathData}" fill="${dark.replace(/[^\w#(),.% -]/g, '')}"/></svg>`;
    }

    return { matrix, toSvg, MAX_VERSION };
});
