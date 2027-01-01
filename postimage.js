'use strict';
/**
 * Upload ảnh lên postimage qua API (chỉ gọi từ server, KHÔNG lộ key ra client).
 * Key upload do chủ site cấp, dùng cho toàn bộ ảnh trên ASYNCTAS (shop/product/báo lỗi...).
 */
const crypto = require('crypto');

const POSTIMAGE_KEY = String(process.env.POSTIMAGE_API_KEY || '').trim();
const POSTIMAGE_O = String(process.env.POSTIMAGE_O || '').trim();
const POSTIMAGE_M = String(process.env.POSTIMAGE_M || '').trim();
const UPLOAD_URL = 'https://api.postimage.org/1/upload';
const MAX_BYTES = 5 * 1024 * 1024; // tối đa 5MB

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const EXT_BY_MIME = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
};

function parseDataUrl(dataUrl) {
    const comma = String(dataUrl || '').indexOf(',');
    if (comma < 0) return null;
    const meta = String(dataUrl).slice(0, comma);
    const m = /^data:([^;]+);base64$/.exec(meta);
    if (!m) return null;
    const base64 = dataUrl.slice(comma + 1);
    let buffer;
    try {
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        return null;
    }
    if (!buffer || !buffer.length) return null;
    return { buffer, mime: m[1].toLowerCase() };
}

/**
 * Upload 1 ảnh (nhận data URL base64). Trả về URL công khai của ảnh.
 * Ném lỗi tiếng Việt dễ hiểu nếu sai định dạng/quá lớn/upload thất bại.
 */
async function uploadImageDataUrl(dataUrl, { filename } = {}) {
    const parsed = parseDataUrl(dataUrl);
    if (!parsed) throw new Error('Ảnh không hợp lệ, hãy gửi ảnh dạng base64 (jpeg/png/gif/webp).');
    const { buffer, mime } = parsed;
    if (!ALLOWED_MIME.has(mime)) throw new Error('Chỉ hỗ trợ ảnh JPEG/PNG/GIF/WEBP.');
    if (buffer.length > MAX_BYTES) throw new Error('Ảnh tối đa 5MB.');
    const name = String(filename || `image-${Date.now()}.${EXT_BY_MIME[mime] || 'jpg'}`).slice(0, 120);

    if (!POSTIMAGE_KEY) throw new Error('Dịch vụ lưu ảnh chưa được cấu hình (POSTIMAGE_API_KEY).');
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: mime }), name);
    fd.append('key', POSTIMAGE_KEY);
    fd.append('gallery', '');
    fd.append('o', POSTIMAGE_O);
    fd.append('m', POSTIMAGE_M);
    fd.append('numfiles', '1');
    fd.append('optsize', '0');
    fd.append('expire', '0');
    fd.append('upload_session', crypto.randomBytes(16).toString('hex'));
    fd.append('adult', '0');

    let res;
    try {
        res = await fetch(UPLOAD_URL, { method: 'POST', body: fd });
    } catch (e) {
        throw new Error('Không kết nối được tới dịch vụ lưu ảnh, thử lại sau.');
    }
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    const url = data && data.url;
    if (!url) {
        throw new Error('Dịch vụ lưu ảnh từ chối ảnh này, thử ảnh khác hoặc giảm dung lượng.');
    }
    return String(url);
}

module.exports = {
    uploadImageDataUrl,
    MAX_BYTES,
    ALLOWED_MIME: [...ALLOWED_MIME],
};
