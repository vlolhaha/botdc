'use strict';
/**
 * Báo lỗi - diễn đàn báo lỗi cho user (forum dạng thread + bình luận).
 * Lưu trong KV (bảng kv trên Supabase / file local) với prefix 'bugreport:'.
 * Bình luận nhúng trực tiếp trong bản ghi báo lỗi (đơn giản, đủ dùng).
 */
const crypto = require('crypto');
const db = require('./database');

const PREFIX = 'bugreport:';
const MAX_LIST = 50;
const MAX_COMMENTS = 200;
const MAX_IMAGES = 4;
const VALID_STATUS = new Set(['open', 'processing', 'closed']);

function nowIso() {
    return new Date().toISOString();
}

function safeImages(input) {
    const list = Array.isArray(input) ? input : [];
    const out = [];
    for (const raw of list) {
        const url = String(raw || '').trim();
        if (!/^https?:\/\//i.test(url)) continue;
        if (url.length > 2048) continue;
        out.push(url);
        if (out.length >= MAX_IMAGES) break;
    }
    return out;
}

function publicReport(r, { includeComments = false } = {}) {
    const base = {
        id: r.id,
        title: r.title,
        body: r.body,
        images: r.images || [],
        authorId: r.authorId,
        authorName: r.authorName || 'Người dùng',
        createdAt: r.createdAt,
        status: r.status || 'open',
        commentCount: Array.isArray(r.comments) ? r.comments.length : 0,
    };
    if (includeComments) base.comments = (r.comments || []).map(c => ({
        id: c.id,
        authorId: c.authorId,
        authorName: c.authorName || 'Người dùng',
        body: c.body,
        createdAt: c.createdAt,
        admin: !!c.admin,
    }));
    return base;
}

async function listReports() {
    const rows = await db.listKv(PREFIX).catch(() => []);
    const items = [];
    for (const row of rows || []) {
        if (!row || !row.value) continue;
        try {
            const r = JSON.parse(row.value);
            if (r && r.id) items.push(publicReport(r));
        } catch (e) { /* bỏ qua bản ghi hỏng */ }
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return items.slice(0, MAX_LIST);
}

async function getReport(id) {
    const raw = await db.getKv(PREFIX + String(id));
    if (!raw) return null;
    try {
        const r = JSON.parse(raw);
        return r && r.id ? r : null;
    } catch (e) {
        return null;
    }
}

async function createReport({ title, body, images, authorId, authorName }) {
    const cleanTitle = String(title || '').trim().slice(0, 140);
    const cleanBody = String(body || '').trim().slice(0, 2000);
    if (cleanTitle.length < 5) throw new Error('Tiêu đề tối thiểu 5 ký tự.');
    if (cleanBody.length < 10) throw new Error('Mô tả lỗi tối thiểu 10 ký tự.');
    const id = crypto.randomUUID().slice(0, 8) + Date.now().toString(36);
    const record = {
        id,
        title: cleanTitle,
        body: cleanBody,
        images: safeImages(images),
        authorId: String(authorId),
        authorName: String(authorName || 'Người dùng').slice(0, 80),
        createdAt: nowIso(),
        status: 'open',
        comments: [],
    };
    await db.setKv(PREFIX + id, JSON.stringify(record));
    return publicReport(record, { includeComments: true });
}

async function addComment(id, { body, authorId, authorName, admin }) {
    const r = await getReport(id);
    if (!r) throw new Error('Báo lỗi không tồn tại.');
    const cleanBody = String(body || '').trim().slice(0, 1000);
    if (cleanBody.length < 1) throw new Error('Nhập nội dung bình luận.');
    if (!Array.isArray(r.comments)) r.comments = [];
    if (r.comments.length >= MAX_COMMENTS) throw new Error('Báo lỗi đã đủ bình luận.');
    const comment = {
        id: crypto.randomUUID().slice(0, 8),
        authorId: String(authorId),
        authorName: String(authorName || 'Người dùng').slice(0, 80),
        body: cleanBody,
        createdAt: nowIso(),
        admin: !!admin,
    };
    r.comments.push(comment);
    await db.setKv(PREFIX + r.id, JSON.stringify(r));
    return { report: publicReport(r, { includeComments: true }), comment };
}

async function setStatus(id, status) {
    const next = String(status || '').trim();
    if (!VALID_STATUS.has(next)) throw new Error('Trạng thái không hợp lệ.');
    const r = await getReport(id);
    if (!r) throw new Error('Báo lỗi không tồn tại.');
    r.status = next;
    await db.setKv(PREFIX + r.id, JSON.stringify(r));
    return publicReport(r, { includeComments: true });
}

async function deleteReport(id) {
    await db.deleteKv(PREFIX + String(id));
}

module.exports = {
    listReports,
    getReport: async (id) => {
        const r = await getReport(id);
        return r ? publicReport(r, { includeComments: true }) : null;
    },
    getRaw: getReport,
    createReport,
    addComment,
    setStatus,
    deleteReport,
};
