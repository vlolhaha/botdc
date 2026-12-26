/**
 * Publisher: link rút gọn nội bộ.
 *
 * Publisher nhập link gốc (http/https) → server sinh mã ngắn + link chia sẻ
 * dạng `<domain>/p/<code>`. Khi khách mở link, họ bấm "Vượt link" (ghi nhận
 * 1 lượt) rồi được chuyển hướng về đúng link gốc của publisher.
 *
 * Dùng chung cho web (API /api/publisher/*, trang /p/:code) và Discord (/publisher),
 * chỉ phụ thuộc database + utils để tránh require vòng với web.js / server.js.
 */
'use strict';
const crypto = require('crypto');
const db = require('./database');
const { randomId } = require('./utils');

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODE_LENGTH = 7;
const MAX_URL_LENGTH = 2000;
const MAX_TITLE_LENGTH = 120;

/** Chỉ chấp nhận URL http(s) hợp lệ; trả '' nếu không hợp lệ. */
function normalizeUrl(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.length > MAX_URL_LENGTH) return '';
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
        return url.toString();
    } catch (e) {
        return '';
    }
}

function normalizeTitle(value) {
    return String(value || '').trim().slice(0, MAX_TITLE_LENGTH);
}

function newCode(length = CODE_LENGTH) {
    const bytes = crypto.randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return out;
}

/** Sinh mã chưa tồn tại trong DB (thử tối đa 8 lần). */
async function uniqueCode() {
    for (let i = 0; i < 8; i += 1) {
        const code = newCode();
        const exists = await db.getPublisherLinkByCode(code).catch(() => null);
        if (!exists) return code;
    }
    throw new Error('Không sinh được mã link, thử lại.');
}

function baseUrl(base) {
    return String(base || '').replace(/\/+$/, '');
}

/** Chuẩn hoá row DB → object API/UI. */
function decorate(row, base = '') {
    if (!row) return null;
    const root = baseUrl(base);
    return {
        id: row.id,
        code: row.code,
        title: row.title || '',
        targetUrl: row.target_url || '',
        url: root ? `${root}/p/${row.code}` : `/p/${row.code}`,
        clicks: Number(row.clicks) || 0,
        lastClickAt: row.last_click_at || null,
        createdAt: row.created_at || null,
    };
}

/** Tạo link rút gọn. Ném lỗi nếu URL không hợp lệ. Tự thử mã khác nếu trùng (unique). */
async function createLink({ userKey, targetUrl, title = '', base = '' } = {}) {
    const url = normalizeUrl(targetUrl);
    if (!url) throw Object.assign(new Error('Link gốc phải là URL http(s) hợp lệ.'), { status: 400 });
    const titleValue = normalizeTitle(title);
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = await uniqueCode();
        try {
            const row = await db.createPublisherLink({
                id: randomId(),
                user_key: String(userKey || ''),
                code,
                target_url: url,
                title: titleValue,
            });
            return decorate(row, base);
        } catch (e) {
            lastError = e;
            // Mã bị trùng (Supabase unique) → thử mã khác; lỗi khác thì ném luôn.
            const existing = await db.getPublisherLinkByCode(code).catch(() => null);
            if (!existing) throw e;
        }
    }
    throw lastError || new Error('Không tạo được link, thử lại.');
}

async function listLinks({ userKey, base = '', limit = 200 } = {}) {
    const rows = await db.listPublisherLinks({ user_key: String(userKey || '') }, 5000);
    const all = rows.map(row => decorate(row, base));
    const max = Math.max(1, parseInt(limit, 10) || 200);
    return {
        links: all.slice(0, max),
        // Thống kê tính trên toàn bộ link của user, không bị cắt theo limit.
        counts: {
            total: all.length,
            clicksTotal: all.reduce((sum, link) => sum + (Number(link.clicks) || 0), 0),
        },
    };
}

/** Xoá link nếu đúng chủ sở hữu. Trả row đã xoá hoặc null. */
async function deleteLink({ id, userKey } = {}) {
    const row = await db.getPublisherLinkById(id);
    if (!row || String(row.user_key) !== String(userKey || '')) return null;
    await db.deletePublisherLink(row.id);
    return row;
}

/** Ghi nhận 1 lượt vượt link; trả row mới nhất hoặc null nếu không có link. */
async function visit(code) {
    const value = String(code || '').trim();
    if (!value) return null;
    const row = await db.getPublisherLinkByCode(value);
    if (!row) return null;
    const updated = await db.incrementPublisherLinkClicks(value).catch((e) => {
        console.warn('[publisher] không ghi được lượt vượt:', e.message);
        return null;
    });
    return updated || row;
}

/** Tách mã link từ code thuần hoặc URL /p/<code> (bỏ query/hash/đuôi). */
function extractCode(raw) {
    const value = String(raw || '').trim();
    const fromUrl = (value.match(/\/p\/([A-Za-z0-9_-]+)/) || [])[1];
    return String(fromUrl || value).replace(/[/?#].*$/, '').trim();
}

/** Kiểm tra link theo code hoặc URL đầy đủ (giữ tương thích tham số sid cũ). */
async function check(raw, base = '') {
    const code = extractCode(raw);
    const row = code ? await db.getPublisherLinkByCode(code) : null;
    if (!row) {
        return { ok: true, found: false, completed: false, count: 0, total: 0, clicks: 0, message: 'hiện tại ko có nhiệm vụ vào' };
    }
    const clicks = Number(row.clicks) || 0;
    return {
        ok: true,
        found: true,
        completed: clicks > 0,
        count: clicks,
        total: clicks,
        clicks,
        sid: row.code,
        code: row.code,
        title: row.title || '',
        targetUrl: row.target_url || '',
        url: decorate(row, base).url,
        createdAt: row.created_at || null,
        lastClickAt: row.last_click_at || null,
        message: clicks > 0 ? `Link đã có ${clicks} lượt vượt.` : 'Link chưa có lượt vượt nào.',
    };
}

module.exports = {
    CODE_LENGTH,
    MAX_URL_LENGTH,
    MAX_TITLE_LENGTH,
    normalizeUrl,
    normalizeTitle,
    newCode,
    uniqueCode,
    extractCode,
    decorate,
    createLink,
    listLinks,
    deleteLink,
    visit,
    check,
};
