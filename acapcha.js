/**
 * Acapcha: captcha tự làm, không gọi API ngoài, không dependency ngoài crypto + zlib + database.
 * Server tự vẽ 3 điểm mục tiêu vào ảnh PNG 300x120 và chỉ trả ảnh + token.
 * Toạ độ 3 điểm không bao giờ rời khỏi server; client chỉ gửi lại đường vẽ.
 */
'use strict';
const crypto = require('crypto');
const zlib = require('zlib');
const db = require('./database');

const KV_PREFIX = 'acapcha:';
/** Thử thách chỉ sống 90 giây: đủ để kéo, quá ngắn để dò/brute-force. */
const TTL_MS = 90 * 1000;
/** Khoá công khai ECDSA của thiết bị, lưu theo hash deviceId. */
const KEY_PREFIX = 'acapcha:key:';
/** Hash đường vẽ đã dùng, giữ 24h để chặn replay. */
const REPLAY_PREFIX = 'acapcha:replay:';
/** Mode pick chỉ có 246 tập ô đúng: giữ replay ngắn để người làm nhiều link/ngày
 *  không bị chặn oan do trùng lựa chọn (challenge vẫn chỉ dùng 1 lần). */
const PICK_REPLAY_TTL_MS = 5 * 60 * 1000;
/** Khoá HMAC ký proof; ưu tiên env CAPTCHA_HMAC_KEY, không có thì sinh 1 lần trong KV. */
const HMAC_KEY_KV = 'captcha_hmac_key';
/** jti của proof đã dùng, để proof chỉ dùng 1 lần. */
const PROOF_JTI_PREFIX = 'acapcha:proof:jti:';
/** Chữ ký chỉ hợp lệ trong 60 giây quanh thời điểm server nhận. */
const SIGNATURE_WINDOW_MS = 60 * 1000;
const REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
/** Proof HMAC sống 120 giây, đủ để auth dùng lại sau khi captcha xong. */
const PROOF_TTL_MS = 120 * 1000;
/** Tỉ lệ trường fingerprint tối thiểu phải khớp khi xác minh (3/6: chịu xoay màn hình,
 *  trình duyệt chống fingerprint/randomize vài trường, nhưng vẫn chặn đổi trình duyệt). */
const FP_MATCH_MIN = 0.5;
const FP_FIELDS = ['screen', 'timezone', 'language', 'cores', 'memory', 'platform'];

const BOARD_WIDTH = 300;
const BOARD_HEIGHT = 120;
const TARGET_COUNT = 3;

// Mode 'pick': lưới 3x3 chọn hình, board cao hơn để ô đủ lớn.
const PICK_WIDTH = 300;
const PICK_HEIGHT = 240;
const PICK_COLS = 3;
const PICK_ROWS = 3;
const PICK_CELLS = PICK_COLS * PICK_ROWS;
const PICK_SHAPES = { circle: 'tròn', square: 'vuông', triangle: 'tam giác', star: 'sao' };
const PICK_SHAPE_KEYS = Object.keys(PICK_SHAPES);
/** Dung sai 11/300 đơn vị: vẫn trúng vòng tròn vẽ nhưng đòi độ chính xác cao hơn. */
const HIT_RADIUS = 11;
const MIN_TRACE_POINTS = 14;
/** Mode kéo-mảnh-vào-lỗ: sai số cho phép khi thả (rộng hơn bán kính vòng tròn vẽ). */
const DRAG_TOLERANCE = 18;
const MIN_TRACE_LENGTH = 250;
const MAX_STEP = 250;

function sha256(value) {
    return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex');
}

/** Sinh 3 mục tiêu ngẫu nhiên toàn bàn, x tăng dần và cách nhau đủ xa để thứ tự rõ ràng. */
function makeTargets() {
    const minX = 20;
    const maxX = BOARD_WIDTH - 20;
    const minY = 20;
    const maxY = BOARD_HEIGHT - 20;
    for (let attempt = 0; attempt < 100; attempt++) {
        const xs = [
            crypto.randomInt(minX, maxX + 1),
            crypto.randomInt(minX, maxX + 1),
            crypto.randomInt(minX, maxX + 1),
        ].sort((a, b) => a - b);
        if (xs[1] - xs[0] < 55 || xs[2] - xs[1] < 55) continue;
        return xs.map(x => ({ x, y: crypto.randomInt(minY, maxY + 1) }));
    }
    // Dự phòng cực hiếm: 3 dải cố định, vẫn không trả toạ độ ra ngoài.
    return [35, 150, 265].map(x => ({ x, y: crypto.randomInt(minY, maxY + 1) }));
}

// ==================== PNG tối giản (không dependency) ====================

const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const name = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
    return Buffer.concat([length, name, data, crc]);
}

function encodePng(width, height, rgba) {
    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0; // filter: none
        rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 6;  // RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

const DIGITS = {
    '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
    '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
    '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
};

/** Bộ vẽ pixel đơn giản trên buffer RGBA. */
function makeCanvas(width, height, scale) {
    const rgba = Buffer.alloc(width * height * 4);
    const px = (x, y, r, g, b, a) => {
        const ix = Math.round(x);
        const iy = Math.round(y);
        if (ix < 0 || iy < 0 || ix >= width || iy >= height) return;
        const off = (iy * width + ix) * 4;
        const alpha = Math.max(0, Math.min(255, a)) / 255;
        const inv = 1 - alpha;
        rgba[off] = Math.round(r * alpha + rgba[off] * inv);
        rgba[off + 1] = Math.round(g * alpha + rgba[off + 1] * inv);
        rgba[off + 2] = Math.round(b * alpha + rgba[off + 2] * inv);
        rgba[off + 3] = Math.min(255, Math.round(255 * alpha + rgba[off + 3] * inv));
    };
    const disc = (cx, cy, radius, r, g, b, a) => {
        const rad = Math.max(0.5, radius);
        const x0 = Math.floor(cx - rad);
        const x1 = Math.ceil(cx + rad);
        const y0 = Math.floor(cy - rad);
        const y1 = Math.ceil(cy + rad);
        const rad2 = rad * rad;
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const dx = x - cx;
                const dy = y - cy;
                if (dx * dx + dy * dy <= rad2) px(x, y, r, g, b, a);
            }
        }
    };
    const ring = (cx, cy, radius, thickness, r, g, b, a) => {
        const outer = Math.max(0.5, radius);
        const inner = Math.max(0, radius - Math.max(0.5, thickness));
        const x0 = Math.floor(cx - outer);
        const x1 = Math.ceil(cx + outer);
        const y0 = Math.floor(cy - outer);
        const y1 = Math.ceil(cy + outer);
        const outer2 = outer * outer;
        const inner2 = inner * inner;
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const dx = x - cx;
                const dy = y - cy;
                const d = dx * dx + dy * dy;
                if (d <= outer2 && d >= inner2) px(x, y, r, g, b, a);
            }
        }
    };
    const line = (x0, y0, x1, y1, r, g, b, a) => {
        x0 = Math.round(x0); y0 = Math.round(y0);
        x1 = Math.round(x1); y1 = Math.round(y1);
        const dx = Math.abs(x1 - x0);
        const dy = -Math.abs(y1 - y0);
        const sx = x0 < x1 ? 1 : -1;
        const sy = y0 < y1 ? 1 : -1;
        let err = dx + dy;
        for (;;) {
            px(x0, y0, r, g, b, a);
            if (x0 === x1 && y0 === y1) break;
            const e2 = 2 * err;
            if (e2 >= dy) { err += dy; x0 += sx; }
            if (e2 <= dx) { err += dx; y0 += sy; }
        }
    };
    const digit = (cx, cy, value, size, r, g, b, a) => {
        const rows = DIGITS[String(value)];
        if (!rows) return;
        const totalW = rows[0].length * size;
        const totalH = rows.length * size;
        const left = cx - totalW / 2;
        const top = cy - totalH / 2;
        rows.forEach((row, ry) => {
            for (let rx = 0; rx < row.length; rx++) {
                if (row[rx] !== '1') continue;
                for (let oy = 0; oy < size; oy++) {
                    for (let ox = 0; ox < size; ox++) {
                        px(left + rx * size + ox, top + ry * size + oy, r, g, b, a);
                    }
                }
            }
        });
    };
    return { rgba, width, height, scale, px, disc, ring, line, digit };
}

/** Vẽ bàn 300x120 (nhân scale để nét không bị nhoè khi phóng to). */
function renderBoard(targets) {
    const scale = 2;
    const width = BOARD_WIDTH * scale;
    const height = BOARD_HEIGHT * scale;
    const c = makeCanvas(width, height, scale);
    const S = scale;

    // Nền tối mờ để hoà với theme, vẫn đủ tương phản cho vòng xanh.
    c.px(0, 0, 0, 0, 0, 0);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) c.px(x, y, 8, 13, 18, 220);
    }

    // Lưới mờ.
    for (let i = 1; i < 6; i++) {
        const x = (width * i) / 6;
        c.line(x, 0, x, height, 255, 255, 255, 18);
    }
    for (let i = 1; i < 3; i++) {
        const y = (height * i) / 3;
        c.line(0, y, width, y, 255, 255, 255, 18);
    }

    // Nhiễu nhẹ: chấm trắng rải rác, không ảnh hưởng người nhìn.
    for (let i = 0; i < 90; i++) {
        c.px(crypto.randomInt(width), crypto.randomInt(height), 255, 255, 255, 10 + crypto.randomInt(14));
    }

    // Vòng giả mờ (cùng màu nhưng alpha thấp, không số) để phá threshold pixel đơn giản.
    const decoys = 4;
    let guard = 0;
    let placed = 0;
    while (placed < decoys && guard++ < 80) {
        const x = crypto.randomInt(16, width - 16);
        const y = crypto.randomInt(12, height - 12);
        const logicalX = x / S;
        const logicalY = y / S;
        if (targets.some(t => Math.hypot(t.x - logicalX, t.y - logicalY) < 42)) continue;
        c.ring(x, y, crypto.randomInt(5, 8) * S, 1.5 * S, 57, 245, 138, 38);
        c.disc(x, y, 1.5 * S, 57, 245, 138, 30);
        placed++;
    }

    // 3 mục tiêu thật: vòng sáng + số thứ tự.
    targets.forEach((target, index) => {
        const x = target.x * S;
        const y = target.y * S;
        c.disc(x, y, 11 * S, 57, 245, 138, 40);
        c.ring(x, y, 11 * S, 2 * S, 57, 245, 138, 255);
        c.disc(x, y, 1.8 * S, 57, 245, 138, 255);
        c.digit(x, y, index + 1, 3 * S / 2, 3, 17, 10, 235);
    });

    return encodePng(width, height, c.rgba);
}

function challengeImage(targets) {
    return 'data:image/png;base64,' + renderBoard(targets).toString('base64');
}

// ==================== MODE 'PICK': CHỌN HÌNH ====================

/** HSL -> RGB (0-255) để tô hình màu ngẫu nhiên dễ phân biệt. */
function hslToRgb(h, s, l) {
    const hue = ((Number(h) % 360) + 360) % 360 / 360;
    const sat = Math.max(0, Math.min(100, s)) / 100;
    const light = Math.max(0, Math.min(100, l)) / 100;
    if (sat === 0) {
        const v = Math.round(light * 255);
        return [v, v, v];
    }
    const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
    const p = 2 * light - q;
    const channel = offset => {
        let tVal = hue + offset;
        if (tVal < 0) tVal += 1;
        if (tVal > 1) tVal -= 1;
        if (tVal < 1 / 6) return p + (q - p) * 6 * tVal;
        if (tVal < 1 / 2) return q;
        if (tVal < 2 / 3) return p + (q - p) * (2 / 3 - tVal) * 6;
        return p;
    };
    return [channel(1 / 3), channel(0), channel(-1 / 3)].map(v => Math.round(v * 255));
}

/** Point-in-polygon (ray casting) cho ngôi sao. */
function insideStar(dx, dy, r) {
    const points = [];
    for (let i = 0; i < 10; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const radius = i % 2 === 0 ? r : r * 0.45;
        points.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
    }
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const [xi, yi] = points[i];
        const [xj, yj] = points[j];
        if (((yi > dy) !== (yj > dy)) && dx < ((xj - xi) * (dy - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

/** Hình có chứa điểm (dx,dy) so với tâm, bán kính r không. */
function insideShape(shape, dx, dy, r) {
    if (shape === 'circle') return dx * dx + dy * dy <= r * r;
    if (shape === 'square') return Math.abs(dx) <= r * 0.82 && Math.abs(dy) <= r * 0.82;
    if (shape === 'triangle') return dy >= -r && dy <= r * 0.85 && Math.abs(dx) <= (dy + r) * 0.55;
    if (shape === 'star') return insideStar(dx, dy, r);
    return false;
}

/** Vẽ lưới 3x3: mỗi ô 1 hình; đúng `pick.cells` ô vẽ hình mục tiêu. */
function renderPickBoard(pick) {
    const scale = 2;
    const width = PICK_WIDTH * scale;
    const height = PICK_HEIGHT * scale;
    const c = makeCanvas(width, height, scale);
    const S = scale;
    const cellW = PICK_WIDTH / PICK_COLS;
    const cellH = PICK_HEIGHT / PICK_ROWS;
    const answers = new Set((pick.cells || []).map(Number));
    const targetIndex = PICK_SHAPE_KEYS.indexOf(pick.shape);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) c.px(x, y, 8, 13, 18, 255);
    }

    for (let index = 0; index < PICK_CELLS; index++) {
        const col = index % PICK_COLS;
        const row = Math.floor(index / PICK_COLS);
        // Ô đúng vẽ hình mục tiêu; ô nhiễu chọn 1 trong 3 hình còn lại.
        const shape = answers.has(index)
            ? pick.shape
            : PICK_SHAPE_KEYS[(targetIndex + crypto.randomInt(1, 4)) % PICK_SHAPE_KEYS.length];
        const cx = (col + 0.5) * cellW + crypto.randomInt(-6, 7);
        const cy = (row + 0.5) * cellH + crypto.randomInt(-5, 6);
        const radius = 20 + crypto.randomInt(0, 7);
        const [r, g, b] = hslToRgb(crypto.randomInt(0, 360), 72 + crypto.randomInt(0, 25), 55 + crypto.randomInt(0, 12));

        // Viền nhẹ từng ô cho dễ chọn.
        for (let x = Math.round(col * cellW * S); x < Math.round((col + 1) * cellW * S); x++) {
            c.px(x, Math.round(row * cellH * S), 255, 255, 255, 26);
            c.px(x, Math.round((row + 1) * cellH * S) - 1, 255, 255, 255, 26);
        }
        for (let y = Math.round(row * cellH * S); y < Math.round((row + 1) * cellH * S); y++) {
            c.px(Math.round(col * cellW * S), y, 255, 255, 255, 26);
            c.px(Math.round((col + 1) * cellW * S) - 1, y, 255, 255, 255, 26);
        }

        for (let y = Math.floor((cy - radius) * S); y <= Math.ceil((cy + radius) * S); y++) {
            for (let x = Math.floor((cx - radius) * S); x <= Math.ceil((cx + radius) * S); x++) {
                if (x < 0 || y < 0 || x >= width || y >= height) continue;
                if (insideShape(shape, x / S - cx, y / S - cy, radius)) c.px(x, y, r, g, b, 235);
            }
        }
    }
    return encodePng(width, height, c.rgba);
}

/**
 * Sinh puzzle: 1 hình mục tiêu, 2-4 ô đúng (ngẫu nhiên), prompt tiếng Việt.
 * Đáp án chỉ nằm trong record phía server.
 */
function makePick() {
    const shape = PICK_SHAPE_KEYS[crypto.randomInt(0, PICK_SHAPE_KEYS.length)];
    const count = crypto.randomInt(2, 5); // 2..4
    const order = Array.from({ length: PICK_CELLS }, (_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [order[i], order[j]] = [order[j], order[i]];
    }
    const cells = order.slice(0, count).sort((a, b) => a - b);
    return {
        shape,
        cells,
        count,
        prompt: `Chọn tất cả hình ${PICK_SHAPES[shape]}`,
    };
}

/**
 * So khớp tập ô đã chọn với đáp án: đúng khi bằng nhau (không thiếu, không thừa).
 * Trả null nếu đúng, ngược lại là message lỗi tiếng Việt.
 */
function pickReason(selection, pick) {
    if (!Array.isArray(selection) || selection.length > PICK_CELLS) return 'Dữ liệu lựa chọn không hợp lệ';
    const chosen = [];
    for (const value of selection) {
        const index = Number(value);
        if (!Number.isInteger(index) || index < 0 || index >= PICK_CELLS) return 'Dữ liệu lựa chọn không hợp lệ';
        if (chosen.includes(index)) return 'Dữ liệu lựa chọn không hợp lệ';
        chosen.push(index);
    }
    if (chosen.length === 0) return 'Bạn chưa chọn ô nào';
    if (!pick || !Array.isArray(pick.cells)) return 'Captcha không hợp lệ';
    const answer = pick.cells.map(Number);
    const missing = answer.filter(index => !chosen.includes(index));
    const extra = chosen.filter(index => !answer.includes(index));
    if (missing.length) return `Còn thiếu ${missing.length} ô đúng`;
    if (extra.length) return `Có ${extra.length} ô không đúng`;
    return null;
}

/**
 * Hash tập lựa chọn đã chuẩn hoá để chống replay.
 * `scope` (device hash, hoặc token khi không có device) giữ khoá theo từng
 * danh tính/challenge. Chỉ có 246 tập đáp án nên khoá toàn cục sẽ chặn oan
 * người khác khi mọi tập đã từng được giải trong 24h.
 */
function selectionHash(selection, scope = '') {
    if (!Array.isArray(selection) || !selection.length) return '';
    const list = [...new Set(selection.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
    if (!list.length) return '';
    const prefix = scope ? `pick:${String(scope)}:` : 'pick:';
    return sha256(prefix + list.join(','));
}

// ==================== KHOÁ THIẾT BỊ / CHỮ KÝ / REPLAY / PROOF / TRUST ====================

function base64url(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Chỉ nhận JWK EC P-256 công khai; mọi field lạ (ext, key_ops...) bị bỏ để canonical ổn định. */
function normalizePublicJwk(jwk) {
    if (!jwk || typeof jwk !== 'object') return null;
    const kty = String(jwk.kty || '');
    // Chấp nhận cả tên curve của JWK (P-256) và của OpenSSL (prime256v1).
    const crvRaw = String(jwk.crv || '');
    const crv = crvRaw === 'prime256v1' ? 'P-256' : crvRaw;
    const x = String(jwk.x || '');
    const y = String(jwk.y || '');
    if (kty !== 'EC' || crv !== 'P-256' || !x || !y) return null;
    if (!/^[A-Za-z0-9_-]{20,120}$/.test(x) || !/^[A-Za-z0-9_-]{20,120}$/.test(y)) return null;
    return { kty: 'EC', crv: 'P-256', x, y };
}

/** JWK canonical: thứ tự field cố định để kid không đổi giữa các client. */
function canonicalJwk(jwk) {
    const normalized = normalizePublicJwk(jwk);
    if (!normalized) return '';
    return JSON.stringify({ kty: normalized.kty, crv: normalized.crv, x: normalized.x, y: normalized.y });
}

function keyIdFor(jwk) {
    const canonical = canonicalJwk(jwk);
    if (!canonical) return '';
    return base64url(crypto.createHash('sha256').update(canonical).digest());
}

/** Dựng KeyObject từ JWK; trả null nếu không phải EC P-256 hợp lệ. */
function publicKeyObject(jwk) {
    const normalized = normalizePublicJwk(jwk);
    if (!normalized) return null;
    try {
        const key = crypto.createPublicKey({ key: normalized, format: 'jwk' });
        if (key.asymmetricKeyType !== 'ec') return null;
        // Node trả tên OpenSSL (prime256v1); một số bản build có thể trả P-256.
        const named = key.asymmetricKeyDetails && key.asymmetricKeyDetails.namedCurve;
        if (named && named !== 'prime256v1' && named !== 'P-256') return null;
        return key;
    } catch (e) {
        return null;
    }
}

/** Băm từng trường fingerprint; server không lưu giá trị gốc. */
function hashFingerprint(map) {
    if (!map || typeof map !== 'object') return {};
    const out = {};
    for (const field of FP_FIELDS) {
        if (map[field] == null) continue;
        out[field] = sha256(String(map[field]));
    }
    return out;
}

/** Tỉ lệ trường đã lưu khớp với fingerprint mới (0..1); không có dữ liệu lưu thì coi như khớp. */
function fingerprintSimilarity(savedHashes, incoming) {
    const saved = savedHashes && typeof savedHashes === 'object' ? savedHashes : {};
    const keys = Object.keys(saved);
    if (keys.length === 0) return 1;
    if (!incoming || typeof incoming !== 'object') return 0;
    const incomingHashes = hashFingerprint(incoming);
    let matched = 0;
    for (const field of keys) {
        if (incomingHashes[field] && incomingHashes[field] === saved[field]) matched++;
    }
    return matched / keys.length;
}

/**
 * Đăng ký khoá công khai 1 lần / thiết bị. Client giữ private key trong IndexedDB,
 * server chỉ thấy public JWK. Đăng ký lại cùng khoá là idempotent; khoá khác bị từ chối
 * TRỪ khi client yêu cầu rotate rõ ràng (IndexedDB bị xoá nên private key cũ mất hẳn,
 * không còn chữ ký nào hợp lệ nếu giữ khoá cũ).
 */
async function registerDeviceKey(options = {}) {
    try {
        const opts = options && typeof options === 'object' ? options : {};
        const deviceId = String(opts.deviceId || '').trim();
        if (!deviceId) return fail('Thiếu mã thiết bị');
        const jwk = normalizePublicJwk(opts.publicJwk || opts.publicKey);
        if (!jwk || !publicKeyObject(jwk)) return fail('Khoá công khai không hợp lệ');
        const kid = keyIdFor(jwk);
        if (!kid) return fail('Khoá công khai không hợp lệ');

        const kvKey = KEY_PREFIX + sha256(deviceId);
        const raw = await db.getKv(kvKey);
        if (raw) {
            let existing = null;
            try { existing = JSON.parse(raw); } catch (e) { existing = null; }
            if (existing && existing.kid === kid) return { ok: true, kid, existing: true };
            if (opts.rotate !== true) return fail('Thiết bị đã đăng ký khoá khác');
        }
        const record = {
            publicJwk: jwk,
            kid,
            fingerprint: hashFingerprint(opts.fingerprint),
            createdAt: Date.now(),
        };
        await db.setKv(kvKey, JSON.stringify(record));
        return { ok: true, kid, rotated: !!raw };
    } catch (e) {
        return fail('Lỗi đăng ký khoá thiết bị');
    }
}

/**
 * WebCrypto ký ECDSA ra IEEE P1363 (r||s); Node mặc định đọc DER.
 * Thử P1363 trước rồi DER để nhận cả client cũ lẫn mới.
 */
function verifyDeviceSignature(publicJwk, message, signature) {
    const key = publicKeyObject(publicJwk);
    if (!key) return false;
    let sig;
    try { sig = Buffer.from(String(signature || ''), 'base64'); } catch (e) { return false; }
    if (!sig.length) return false;
    const data = Buffer.from(String(message));
    try {
        if (crypto.verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig)) return true;
    } catch (e) { /* thử DER bên dưới */ }
    try {
        return crypto.verify('sha256', data, key, sig);
    } catch (e) {
        return false;
    }
}

/**
 * Chuẩn hoá đường vẽ để băm replay: toạ độ 1 số lẻ, thời gian tương đối so với điểm đầu
 * (cùng một đường vẽ dù đổi mốc thời gian vẫn ra cùng hash).
 */
function normalizeTrail(trace) {
    if (!Array.isArray(trace)) return '';
    const points = [];
    for (const item of trace) {
        if (!item || typeof item !== 'object') continue;
        const x = Number(item.x);
        const y = Number(item.y);
        const t = Number(item.t);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(t)) continue;
        points.push([x.toFixed(1), y.toFixed(1), Math.round(t)]);
    }
    if (points.length === 0) return '';
    const t0 = points[0][2];
    return points.map(([x, y, t]) => `${x},${y},${t - t0}`).join(';');
}

function trailHash(trace) {
    const normalized = normalizeTrail(trace);
    return normalized ? sha256(normalized) : '';
}

/** Hash này đã được dùng gần đây chưa (dùng chung cho trail và pick). */
async function isReplayHash(hash, ttlMs = REPLAY_TTL_MS) {
    if (!hash) return false;
    const raw = await db.getKv(REPLAY_PREFIX + hash);
    if (!raw) return false;
    let at = 0;
    try { at = Number(JSON.parse(raw).at) || 0; } catch (e) { at = 0; }
    return Date.now() - at < ttlMs;
}

async function rememberReplayHash(hash, ttlMs = REPLAY_TTL_MS) {
    if (!hash) return;
    await db.setKv(REPLAY_PREFIX + hash, JSON.stringify({ at: Date.now(), ttl: ttlMs }));
}

async function isTrailReplayed(trace) {
    return isReplayHash(trailHash(trace));
}

async function rememberTrail(trace) {
    return rememberReplayHash(trailHash(trace));
}

/** Khoá HMAC: env CAPTCHA_HMAC_KEY (hex 64 ký tự hoặc chuỗi thường) hoặc KV sinh 1 lần. */
async function hmacKey() {
    const env = process.env.CAPTCHA_HMAC_KEY;
    if (env) return /^[0-9a-f]{64}$/i.test(env) ? Buffer.from(env, 'hex') : Buffer.from(env, 'utf8');
    let stored = await db.getKv(HMAC_KEY_KV);
    if (!stored) {
        const generated = crypto.randomBytes(32).toString('base64');
        await db.setKv(HMAC_KEY_KV, generated);
        // Đọc lại: 2 request đua nhau vẫn phải dùng chung 1 khoá.
        stored = (await db.getKv(HMAC_KEY_KV)) || generated;
    }
    return Buffer.from(String(stored), 'base64');
}

/** Proof ngắn hạn sau khi captcha đúng: payloadB64.hmacB64url (HMAC-SHA256). */
async function issueToken(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const key = await hmacKey();
    const purpose = String(opts.purpose || 'login');
    // Trang /redeem bắt giải 2 captcha liên tiếp rồi mới bấm nhận xu; 120s dễ
    // hết hạn giữa chừng khiến user phải làm lại từ đầu. Proof vẫn dùng 1 lần.
    const ttlMs = purpose === 'redeem' ? 10 * 60 * 1000 : PROOF_TTL_MS;
    const payload = {
        sub: String(opts.deviceHash || ''),
        kid: String(opts.kid || ''),
        act: purpose,
        purpose,
        exp: Date.now() + ttlMs,
        jti: crypto.randomBytes(12).toString('base64url'),
    };
    const payloadB64 = base64url(JSON.stringify(payload));
    const mac = base64url(crypto.createHmac('sha256', key).update(payloadB64).digest());
    return `${payloadB64}.${mac}`;
}

// Khoá theo jti trong process: 2 request đồng thời không cùng qua bước đọc-kiểm-ghi.
// GIỚI HẠN: multi-instance vẫn cần unique index/RPC ở DB.
const processLocks = new Map();
/** Khoá trong process theo tên (dùng cho jti proof và cờ used của challenge). */
function withNamedLock(name, fn) {
    const lockName = String(name);
    const previous = processLocks.get(lockName) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    processLocks.set(lockName, tail);
    return run.finally(() => { if (processLocks.get(lockName) === tail) processLocks.delete(lockName); });
}
function withJtiLock(jti, fn) { return withNamedLock(`jti:${jti}`, fn); }
function withTokenLock(token, fn) { return withNamedLock(`challenge:${token}`, fn); }

/**
 * Kiểm tra proof và (mặc định) đánh dấu jti đã dùng - proof chỉ dùng 1 lần.
 * KV không hỗ trợ TTL nên bản ghi jti tự hết hạn theo exp của proof (120 giây).
 * Trả payload hợp lệ, hoặc null nếu sai/hết hạn/đã dùng.
 */
async function consumeToken(token, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const payload = await verifyToken(token);
    if (!payload) return null;
    const jti = String(payload.jti || '');
    if (!jti) return null;
    return await withJtiLock(jti, async () => {
        const key = PROOF_JTI_PREFIX + sha256(jti);
        const raw = await db.getKv(key);
        if (raw) {
            let seen = null;
            try { seen = JSON.parse(raw); } catch (e) { seen = null; }
            // jti cũ nhưng proof đã hết hạn thì coi như chưa dùng (verifyToken đã chặn exp).
            if (seen && Number(seen.exp) > Date.now()) return null;
        }
        if (opts.consume !== false) {
            await db.setKv(key, JSON.stringify({ at: Date.now(), exp: Number(payload.exp) || Date.now() + PROOF_TTL_MS }));
        }
        return payload;
    });
}

/** Kiểm tra proof HMAC; trả payload nếu hợp lệ và còn hạn, ngược lại null. */
async function verifyToken(token) {
    try {
        const text = String(token || '');
        const dot = text.lastIndexOf('.');
        if (dot <= 0) return null;
        const payloadB64 = text.slice(0, dot);
        const mac = text.slice(dot + 1);
        const key = await hmacKey();
        const expected = base64url(crypto.createHmac('sha256', key).update(payloadB64).digest());
        const a = Buffer.from(mac);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
        const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
        if (!payload || typeof payload !== 'object') return null;
        if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= Date.now()) return null;
        return payload;
    } catch (e) {
        return null;
    }
}

/**
 * Điểm tin cậy 0-100 (cao = đáng tin). Các tín hiệu theo thiết kế:
 * tuổi tài khoản, email/phone/passkey, loại IP, số tài khoản trên IP,
 * số tài khoản trên khoá thiết bị, độ khớp fingerprint, số lần captcha sai 7 ngày, cờ lạm dụng.
 * Hàm thuần, không đọc DB, để test được.
 */
function computeTrust(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);
    let score = 50;

    // Tuổi tài khoản: tài khoản mới là tín hiệu xấu mạnh nhất.
    const ageDays = Math.max(0, num(data.accountAgeDays));
    score += ageDays >= 180 ? 20 : ageDays >= 90 ? 18 : ageDays >= 30 ? 14 : ageDays >= 7 ? 8 : ageDays >= 1 ? 4 : 0;

    // Liên kết xác thực.
    if (data.emailVerified) score += 7;
    if (data.phoneVerified) score += 8;
    if (data.passkey) score += 10;
    // Đã liên kết Discord = danh tính rõ ràng hơn.
    if (data.discordLinked) score += 5;

    // Loại IP: dân dụng tốt nhất, Tor xấu nhất.
    const ipType = String(data.ipType || '').toLowerCase();
    score += ipType === 'residential' ? 10
        : ipType === 'mobile' ? 8
        : ipType === 'office' ? 5
        : ipType === 'vpn' ? -10
        : ipType === 'tor' ? -20
        : 0;

    // Nhiều tài khoản chung IP / chung khoá thiết bị = dấu hiệu farm.
    const ipAccounts = Math.max(0, num(data.accountsOnIp));
    score += ipAccounts <= 1 ? 0 : ipAccounts <= 3 ? -5 : ipAccounts <= 9 ? -12 : -20;
    const keyAccounts = Math.max(0, num(data.accountsOnKey));
    score += keyAccounts <= 1 ? 0 : keyAccounts === 2 ? -8 : keyAccounts <= 5 ? -15 : -25;

    // Fingerprint chỉ là tín hiệu phụ.
    const fpSimilarity = data.fpSimilarity;
    if (fpSimilarity != null && Number.isFinite(Number(fpSimilarity))) {
        const similarity = Number(fpSimilarity);
        score += similarity >= 0.9 ? 5 : similarity >= FP_MATCH_MIN ? 0 : -10;
    }

    // Số lần captcha sai trong 7 ngày.
    const failures = Math.max(0, num(data.failures7d));
    score += failures === 0 ? 0 : failures <= 2 ? -5 : failures <= 5 ? -12 : failures <= 10 ? -20 : -30;

    // Cờ lạm dụng: mỗi cờ -15, tối đa -45.
    const flags = Array.isArray(data.abuseFlags) ? data.abuseFlags.filter(Boolean).length : Math.max(0, num(data.abuseFlags));
    score -= Math.min(45, flags * 15);

    return Math.max(0, Math.min(100, Math.round(score)));
}

/** Chia mức theo điểm: <50 deny, <80 strict, <90 standard, còn lại light. */
function challengeLevel(score) {
    // Đúng thang trong thiết kế: <20 deny, <50 strict, <80 standard, >=80 light.
    const value = Math.max(0, Math.min(100, Number(score) || 0));
    if (value < 20) return 'deny';
    if (value < 50) return 'strict';
    if (value < 80) return 'standard';
    return 'light';
}

// ==================== SINH / XÁC MINH ====================

/** Tạo challenge mới; chỉ trả token + ảnh, tuyệt đối không trả toạ độ mục tiêu. */
async function createChallenge(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const purpose = opts.purpose == null ? 'login' : String(opts.purpose);
    const ip = opts.ip == null ? '' : String(opts.ip);
    const deviceId = opts.deviceId == null ? '' : String(opts.deviceId);
    const token = crypto.randomBytes(32).toString('hex');
    // Nonce gắn challenge với chữ ký thiết bị: client ký `${token}.${nonce}.${ts}`.
    const nonce = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    // 'pick' = chọn hình trên lưới 3x3 (mặc định mới); 'drag'/'trace' giữ cho client cũ.
    const mode = opts.mode === 'drag' ? 'drag' : opts.mode === 'trace' ? 'trace' : 'pick';
    const pick = mode === 'pick' ? makePick() : null;
    const targets = mode === 'pick' ? [] : (mode === 'drag' ? makeTargets().slice(0, 1) : makeTargets());
    const record = {
        purpose,
        ipHash: sha256(ip),
        deviceHash: sha256(deviceId),
        targets,
        mode,
        ...(pick ? { pick: { shape: pick.shape, cells: pick.cells, count: pick.count } } : {}),
        nonce,
        createdAt: now,
        expiresAt: now + TTL_MS,
        used: false,
    };
    await db.setKv(KV_PREFIX + sha256(token), JSON.stringify(record));
    const width = mode === 'pick' ? PICK_WIDTH : BOARD_WIDTH;
    const height = mode === 'pick' ? PICK_HEIGHT : BOARD_HEIGHT;
    return {
        token,
        nonce,
        // Giờ server để client bù lệch đồng hồ trước khi ký ts.
        serverNow: now,
        expiresAt: record.expiresAt,
        // Chỉ trả ảnh + prompt; hình/ô đúng của từng ô không rời server.
        image: pick
            ? 'data:image/png;base64,' + renderPickBoard(pick).toString('base64')
            : challengeImage(targets),
        width,
        height,
        mode: record.mode,
        ...(pick ? { prompt: pick.prompt } : {}),
    };
}

function fail(reason) {
    return { ok: false, reason: reason || 'Captcha không hợp lệ' };
}

/** Kiểm tra hình dạng đường vẽ + khớp đủ 3 mục tiêu theo thứ tự, mỗi mục tiêu đúng 1 lần. */
function traceReason(trace, targets) {
    if (!Array.isArray(trace) || trace.length > 300) return 'Dữ liệu đường vẽ không hợp lệ';
    const points = [];
    for (const item of trace) {
        if (!item || typeof item !== 'object') return 'Dữ liệu đường vẽ không hợp lệ';
        const x = Number(item.x);
        const y = Number(item.y);
        const t = Number(item.t);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(t)) return 'Dữ liệu đường vẽ không hợp lệ';
        if (x < 0 || x > BOARD_WIDTH || y < 0 || y > BOARD_HEIGHT) return 'Dữ liệu đường vẽ không hợp lệ';
        points.push({ x, y, t });
    }
    if (points.length < MIN_TRACE_POINTS) return 'Đường vẽ quá ngắn';

    const xs = new Set();
    const ys = new Set();
    let minT = Infinity;
    let maxT = -Infinity;
    for (const p of points) {
        xs.add(p.x);
        ys.add(p.y);
        if (p.t < minT) minT = p.t;
        if (p.t > maxT) maxT = p.t;
    }
    const duration = maxT - minT;
    if (duration < 400 || duration > 20000) return 'Thời gian vẽ không hợp lệ';
    if (xs.size < 6 || ys.size < 4) return 'Đường vẽ không đa dạng';

    let total = 0;
    let directionChanges = 0;
    let previousSign = 0;
    const stepLengths = [];
    for (let i = 1; i < points.length; i++) {
        const dx = points[i].x - points[i - 1].x;
        const dy = points[i].y - points[i - 1].y;
        const step = Math.hypot(dx, dy);
        const elapsed = points[i].t - points[i - 1].t;
        if (!(elapsed > 0) || elapsed > 5000) return 'Thời gian giữa các điểm không hợp lệ';
        if (step > MAX_STEP) return 'Đường vẽ có đoạn nhảy quá lớn';
        if (step > 0) stepLengths.push(step);
        total += step;
        const sign = dy > 0 ? 1 : dy < 0 ? -1 : 0;
        if (sign !== 0) {
            if (previousSign !== 0 && sign !== previousSign) directionChanges++;
            previousSign = sign;
        }
    }
    if (total < MIN_TRACE_LENGTH) return 'Đường vẽ quá ngắn';
    const averageStep = total / (points.length - 1);
    if (averageStep < 2 || averageStep > 120) return 'Tốc độ vẽ bất thường';
    // Tay người luôn có rung/không đều; bot kéo thẳng đều rất dễ nhận ra.
    if (stepLengths.length > 1) {
        const meanStep = total / stepLengths.length;
        const variance = stepLengths.reduce((sum, step) => sum + (step - meanStep) ** 2, 0) / stepLengths.length;
        const coefficient = meanStep > 0 ? Math.sqrt(variance) / meanStep : 0;
        if (coefficient < 0.1 && directionChanges < 2) return 'Đường vẽ quá đều';
    }

    // Tốc độ tay người luôn tăng/giảm; nét máy thường giữ tốc độ hằng.
    const speeds = [];
    for (let i = 1; i < points.length; i++) {
        const dt = points[i].t - points[i - 1].t;
        if (!(dt > 0)) continue;
        speeds.push(Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y) / dt);
    }
    if (speeds.length > 8) {
        const meanSpeed = speeds.reduce((sum, value) => sum + value, 0) / speeds.length;
        const speedVar = speeds.reduce((sum, value) => sum + (value - meanSpeed) ** 2, 0) / speeds.length;
        const speedCv = meanSpeed > 0 ? Math.sqrt(speedVar) / meanSpeed : 0;
        if (speedCv < 0.12) return 'Tốc độ vẽ quá đều';

        // Tốc độ phải đổi liên tục (gia tốc của tay), không hằng trong từng đoạn thẳng.
        let changed = 0;
        for (let i = 1; i < speeds.length; i++) {
            if (Math.abs(speeds[i] - speeds[i - 1]) > meanSpeed * 0.02) changed++;
        }
        if (changed / (speeds.length - 1) < 0.15) return 'Tốc độ vẽ quá đều';
    }

    if (!Array.isArray(targets) || targets.length !== TARGET_COUNT) return 'Captcha không hợp lệ';
    let previousHit = -1;
    for (let ti = 0; ti < targets.length; ti++) {
        const target = targets[ti];
        if (!target) return 'Captcha không hợp lệ';
        const tx = Number(target.x);
        const ty = Number(target.y);
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) return 'Captcha không hợp lệ';

        // Chỉ tìm trong các điểm SAU lần khớp trước → mỗi mục tiêu khớp đúng 1 lần,
        // chỉ số tăng dần, không thể quay lại dùng lại một đoạn.
        let hit = -1;
        let minDistance = Infinity;
        let nearby = 0;
        for (let i = previousHit + 1; i < points.length; i++) {
            const distance = Math.hypot(points[i].x - tx, points[i].y - ty);
            if (distance < minDistance) minDistance = distance;
            if (distance <= HIT_RADIUS + 6) nearby++;
            if (distance <= HIT_RADIUS && hit < 0) hit = i;
        }
        if (hit < 0 || minDistance > HIT_RADIUS) {
            // Nếu mục tiêu này từng được chạm trước đó thì đây là đi sai thứ tự, không phải bỏ sót.
            const hitEarlier = points.some(p => Math.hypot(p.x - tx, p.y - ty) <= HIT_RADIUS);
            if (hitEarlier && previousHit >= 0) return 'Thứ tự điểm mục tiêu không đúng';
            return ti === 0 ? 'Chưa đi qua điểm mục tiêu nào' : `Chưa đi qua điểm mục tiêu ${ti + 1}`;
        }
        // Đường vẽ phải thực sự đi vào vùng tâm, không chỉ lướt qua mép.
        if (nearby < 2 && minDistance > HIT_RADIUS / 2) {
            return `Đường vẽ không đi vào tâm điểm mục tiêu ${ti + 1}`;
        }

        // Phải chậm lại/ở lại quanh tâm một chút như tay người, không lướt 1 điểm rồi bỏ.
        let dwell = 0;
        for (let i = previousHit + 1; i < points.length; i++) {
            if (Math.hypot(points[i].x - tx, points[i].y - ty) > HIT_RADIUS + 8) continue;
            if (i > previousHit + 1) dwell += Math.max(0, points[i].t - points[i - 1].t);
            if (dwell >= 16) break;
        }
        if (dwell < 16) return `Đường vẽ lướt quá nhanh qua điểm mục tiêu ${ti + 1}`;
        previousHit = hit;
    }
    return null;
}

/**
 * Mode 'drag': kiểm tra đường kéo cơ bản và điểm thả (điểm cuối) có trúng lỗ không.
 * Toạ độ lỗ chỉ nằm ở server; client chỉ gửi trail.
 */
function dragReason(trace, targets) {
    // Kéo 1 phát ngắn vẫn hợp lệ: chỉ cần 10 điểm / 60 đơn vị.
    if (!Array.isArray(trace) || trace.length < 10 || trace.length > 300) return 'Dữ liệu đường kéo không hợp lệ';
    const points = [];
    for (const item of trace) {
        if (!item || typeof item !== 'object') return 'Dữ liệu đường kéo không hợp lệ';
        const x = Number(item.x);
        const y = Number(item.y);
        const t = Number(item.t);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(t)) return 'Dữ liệu đường kéo không hợp lệ';
        if (x < 0 || x > BOARD_WIDTH || y < 0 || y > BOARD_HEIGHT) return 'Dữ liệu đường kéo không hợp lệ';
        points.push({ x, y, t });
    }

    const duration = points[points.length - 1].t - points[0].t;
    if (duration < 250 || duration > 20000) return 'Thời gian kéo không hợp lệ';

    let total = 0;
    for (let i = 1; i < points.length; i++) {
        const dt = points[i].t - points[i - 1].t;
        if (!(dt > 0) || dt > 5000) return 'Thời gian giữa các điểm không hợp lệ';
        const step = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
        if (step > MAX_STEP) return 'Đường kéo có đoạn nhảy quá lớn';
        total += step;
    }
    if (total < 60) return 'Đường kéo quá ngắn';

    const target = Array.isArray(targets) ? targets[0] : null;
    if (!target) return 'Captcha không hợp lệ';
    const last = points[points.length - 1];
    if (Math.hypot(last.x - Number(target.x), last.y - Number(target.y)) > DRAG_TOLERANCE) {
        return 'Thả không đúng vị trí lỗ';
    }
    return null;
}

/** Xác minh challenge; mọi đầu vào xấu chỉ trả { ok:false, reason }, không ném lỗi. */
async function verifyChallenge(options = {}) {
    try {
        const opts = options && typeof options === 'object' ? options : {};
        const token = opts.token == null ? '' : String(opts.token);
        if (!token) return fail('Thiếu token captcha');

        const key = KV_PREFIX + sha256(token);
        const raw = await db.getKv(key);
        if (!raw) return fail('Mã captcha không tồn tại');

        let record;
        try {
            record = JSON.parse(raw);
        } catch (e) {
            return fail('Dữ liệu captcha không hợp lệ');
        }
        if (!record || typeof record !== 'object') return fail('Dữ liệu captcha không hợp lệ');
        if (record.used === true) return fail('Mã captcha đã được sử dụng');

        const purpose = opts.purpose == null ? 'login' : String(opts.purpose);
        if (String(record.purpose) !== purpose) return fail('Sai mục đích captcha');
        const ip = opts.ip == null ? '' : String(opts.ip);
        // Với /redeem, người dùng thường đổi mạng (4G/Wi-Fi) hoặc đi qua proxy giữa
        // lúc tải challenge và lúc bấm xác nhận; token chỉ dùng 1 lần + chữ ký thiết bị
        // đã đủ chặn replay nên không bắt buộc IP phải y hệt như lúc tạo.
        if (purpose !== 'redeem' && record.ipHash !== sha256(ip)) return fail('Sai địa chỉ IP');
        const deviceId = opts.deviceId == null ? '' : String(opts.deviceId);
        const deviceHash = sha256(deviceId);
        const boundHash = String(record.deviceHash || '');
        // Challenge có gắn thiết bị thì bắt buộc đúng thiết bị đó. Challenge không gắn
        // (trang cũ / lần tạo thiếu deviceId) thì chữ ký thiết bị bên dưới mới quyết định,
        // nên bỏ qua so sánh để người dùng không bị chặn oan.
        if (boundHash !== sha256('') && boundHash !== deviceHash) return fail('Sai thiết bị captcha');
        const expiresAt = Number(record.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return fail('Mã captcha đã hết hạn');

        // Thiết bị đã đăng ký khoá thì bắt buộc ký `${token}.${nonce}.${ts}`.
        // Chưa đăng ký (hoặc challenge cũ chưa có nonce) thì bỏ qua để không chặn đăng nhập khi rollout.
        let deviceKey = null;
        const keyRaw = await db.getKv(KEY_PREFIX + deviceHash);
        if (keyRaw) {
            try { deviceKey = JSON.parse(keyRaw); } catch (e) { deviceKey = null; }
        }
        if (deviceKey && deviceKey.publicJwk && record.nonce) {
            const ts = Number(opts.ts);
            if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIGNATURE_WINDOW_MS) {
                return fail('Chữ ký captcha đã hết hạn');
            }
            if (!verifyDeviceSignature(deviceKey.publicJwk, `${token}.${record.nonce}.${ts}`, opts.signature)) {
                return fail('Chữ ký captcha không hợp lệ');
            }
            // Fingerprint là tín hiệu phụ: chỉ kiểm khi client gửi và đã có dữ liệu lúc đăng ký.
            const savedFp = deviceKey.fingerprint && typeof deviceKey.fingerprint === 'object' ? deviceKey.fingerprint : {};
            if (opts.fingerprint && Object.keys(savedFp).length > 0) {
                if (fingerprintSimilarity(savedFp, opts.fingerprint) < FP_MATCH_MIN) {
                    return fail('Dấu vết trình duyệt không khớp');
                }
            }
        }

        // Token chỉ dùng 1 lần: claim cờ used dưới khoá theo token để 2 request
        // đồng thời không cùng qua (kể cả khi đường vẽ sai).
        const precheck = opts.precheck === true;
        if (!precheck) {
            const claimed = await withTokenLock(token, async () => {
                const latestRaw = await db.getKv(key);
                let latest = null;
                try { latest = latestRaw ? JSON.parse(latestRaw) : null; } catch (e) { latest = null; }
                if (!latest || latest.used === true) return false;
                latest.used = true;
                await db.setKv(key, JSON.stringify(latest));
                return true;
            });
            if (!claimed) return fail('Mã captcha đã được sử dụng');
        }

        let replayHash;
        if (record.mode === 'pick') {
            const invalidPick = pickReason(opts.selection, record.pick);
            if (invalidPick) return fail(invalidPick);
            // Scope theo device (hoặc token nếu thiếu device): không dùng chung
            // một khoá toàn cục cho mọi người dùng.
            replayHash = selectionHash(opts.selection, deviceId ? deviceHash : sha256(token));
        } else {
            const invalidTrace = record.mode === 'drag'
                ? dragReason(opts.trace, record.targets)
                : traceReason(opts.trace, record.targets);
            if (invalidTrace) return fail(invalidTrace);
            replayHash = trailHash(opts.trace);
        }
        // Chống replay: cùng đường vẽ / cùng lựa chọn không được dùng lại trong 24h.
        // Precheck chỉ kiểm tra trước nên KHÔNG ghi hash (nếu ghi thì lần submit thật
        // cùng lựa chọn sẽ bị coi là replay và bị chặn oan).
        if (!precheck) {
            const replayTtl = record.mode === 'pick' ? PICK_REPLAY_TTL_MS : REPLAY_TTL_MS;
            if (await isReplayHash(replayHash, replayTtl)) {
                return fail(record.mode === 'pick' ? 'Lựa chọn đã được dùng' : 'Đường vẽ đã được dùng');
            }
            await rememberReplayHash(replayHash, replayTtl);
        }
        const proof = await issueToken({ deviceHash, kid: deviceKey ? deviceKey.kid : '', purpose });
        return { ok: true, proof };
    } catch (e) {
        return fail('Lỗi xác minh captcha');
    }
}

/**
 * Tiêu thụ challenge sau khi đã xác minh trước (precheck) và phát proof.
 * Dùng cho luồng xác minh 2 bước: kiểm ngay khi người dùng bấm xác nhận,
 * rồi mới dùng proof cho thao tác thật.
 */
async function finalizeChallenge(options = {}) {
    try {
        const opts = options && typeof options === 'object' ? options : {};
        const token = String(opts.token || '');
        if (!token) return fail('Thiếu token captcha');
        const key = KV_PREFIX + sha256(token);
        const claimed = await withTokenLock(token, async () => {
            const raw = await db.getKv(key);
            let latest = null;
            try { latest = raw ? JSON.parse(raw) : null; } catch (e) { latest = null; }
            if (!latest || latest.used === true) return null;
            latest.used = true;
            await db.setKv(key, JSON.stringify(latest));
            return latest;
        });
        if (!claimed) return fail('Mã captcha đã được sử dụng');
        if (!Number.isFinite(Number(claimed.expiresAt)) || Number(claimed.expiresAt) <= Date.now()) {
            return fail('Mã captcha đã hết hạn');
        }
        const deviceId = opts.deviceId == null ? '' : String(opts.deviceId);
        const deviceHash = sha256(deviceId);
        const purpose = opts.purpose == null ? 'login' : String(opts.purpose);
        let kid = '';
        const keyRaw = await db.getKv(KEY_PREFIX + deviceHash);
        if (keyRaw) {
            try {
                const rec = JSON.parse(keyRaw);
                if (rec && rec.kid) kid = String(rec.kid);
            } catch (e) { /* khoá hỏng thì bỏ qua kid */ }
        }
        const proof = await issueToken({ deviceHash, kid, purpose });
        return { ok: true, proof };
    } catch (e) {
        return fail('Lỗi xác minh captcha');
    }
}

module.exports = {
    KV_PREFIX,
    KEY_PREFIX,
    REPLAY_PREFIX,
    TTL_MS,
    SIGNATURE_WINDOW_MS,
    REPLAY_TTL_MS,
    PICK_REPLAY_TTL_MS,
    PROOF_TTL_MS,
    FP_MATCH_MIN,
    BOARD_WIDTH,
    BOARD_HEIGHT,
    PICK_WIDTH,
    PICK_HEIGHT,
    PICK_CELLS,
    PICK_SHAPES,
    TARGET_COUNT,
    HIT_RADIUS,
    createChallenge,
    verifyChallenge,
    registerDeviceKey,
    verifyToken,
    consumeToken,
    finalizeChallenge,
    computeTrust,
    challengeLevel,
    // Dùng cho test nội bộ, không trả ra API.
    _traceReason: traceReason,
    _dragReason: dragReason,
    _pickReason: pickReason,
    _selectionHash: selectionHash,
    _renderBoard: renderBoard,
    _renderPickBoard: renderPickBoard,
    _fingerprintSimilarity: fingerprintSimilarity,
    _normalizeTrail: normalizeTrail,
    _trailHash: trailHash,
    _keyIdFor: keyIdFor,
    _issueToken: issueToken,
};
