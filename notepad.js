/**
 * Notepad: ghi chú cá nhân.
 *
 * - Có DATABASE_URL -> lưu metadata + nội dung trong bảng `notepad_notes`
 *   (PostgreSQL / TiDB Cloud), xem migrations/001_gist_to_postgres.sql.
 * - Không có        -> fallback KV local như trước (dev/test): metadata
 *   `notepad:<ownerId>:<noteId>` -> JSON, nội dung `notepad_content:<id>`.
 *
 * Giới hạn 5MB cho MỘT ghi chú (tính theo byte UTF-8 của nội dung), kiểm ở đây
 * và thêm CHECK ở DB. Không còn đọc/ghi GitHub Gist lúc chạy.
 */
'use strict';
const crypto = require('crypto');
const db = require('./database');
const store = require('./sql-store');

const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const NOTE_PREFIX = 'notepad:';
const CONTENT_PREFIX = 'notepad_content:';
const TITLE_MAX = 120;
const ID_RE = /^[a-z0-9]{6,24}$/;

function byteLength(value) {
    return Buffer.byteLength(String(value == null ? '' : value), 'utf8');
}

function newNoteId() {
    return crypto.randomBytes(6).toString('hex');
}

function noteKey(ownerId, noteId) {
    return `${NOTE_PREFIX}${String(ownerId)}:${String(noteId)}`;
}

function contentKey(noteId) {
    return `${CONTENT_PREFIX}${String(noteId)}`;
}

function httpError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    return err;
}

function validNoteId(noteId) {
    const id = String(noteId || '');
    if (!ID_RE.test(id)) throw httpError('Ghi chú không hợp lệ.', 400);
    return id;
}

/** Chuẩn hoá + kiểm tra input ghi chú; ném lỗi 400/413 rõ ràng. */
function validateNoteInput({ title, content } = {}) {
    const text = String(content == null ? '' : content);
    const name = String(title == null ? '' : title).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, TITLE_MAX);
    if (!text.trim()) throw httpError('Nội dung ghi chú không được để trống.');
    const size = byteLength(text);
    if (size > MAX_NOTE_BYTES) {
        const mb = (size / (1024 * 1024)).toFixed(2);
        throw httpError(`Ghi chú tối đa 5MB (hiện ${mb}MB), hãy chia nhỏ nội dung.`, 413);
    }
    return { title: name || 'Ghi chú', content: text, size };
}

function parseMeta(raw) {
    if (!raw) return null;
    try {
        const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!row || !row.id || !row.ownerId) return null;
        return row;
    } catch (e) { return null; }
}

/** Metadata công khai (không kèm nội dung). */
function publicNote(row) {
    if (!row) return null;
    return {
        id: row.id,
        title: row.title,
        size: Number(row.size) || 0,
        createdAt: row.createdAt || null,
        updatedAt: row.updatedAt || null,
    };
}

async function getMeta(ownerId, noteId) {
    const id = validNoteId(noteId);
    if (store.useSql()) return await store.getNoteMeta(ownerId, id);
    return parseMeta(await db.getKv(noteKey(ownerId, id)));
}

/** Chỉ chủ sở hữu đọc/sửa/xoá được ghi chú của mình. */
async function requireOwned(ownerId, noteId) {
    const meta = await getMeta(ownerId, noteId);
    if (!meta || String(meta.ownerId) !== String(ownerId)) {
        throw httpError('Không tìm thấy ghi chú.', 404);
    }
    return meta;
}

async function createNote(ownerId, input) {
    const owner = String(ownerId || '').trim();
    if (!owner) throw httpError('Bạn cần đăng nhập.', 401);
    const { title, content, size } = validateNoteInput(input);
    const now = new Date().toISOString();
    const meta = { id: newNoteId(), ownerId: owner, title, size, createdAt: now, updatedAt: now };

    if (store.useSql()) return await store.createNote(meta, content);

    await db.setKv(contentKey(meta.id), content);
    await db.setKv(noteKey(owner, meta.id), JSON.stringify(meta));
    return meta;
}

async function listNotes(ownerId) {
    if (store.useSql()) return await store.listNotes(ownerId);
    const prefix = `${NOTE_PREFIX}${String(ownerId)}:`;
    const rows = await db.listKv(prefix);
    return rows
        .map(row => parseMeta(row.value))
        .filter(Boolean)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

async function getNote(ownerId, noteId) {
    const id = validNoteId(noteId);
    if (store.useSql()) {
        const row = await store.getNote(ownerId, id);
        if (!row) throw httpError('Không tìm thấy ghi chú.', 404);
        return { ...publicNote(row.meta), content: row.content };
    }
    const meta = await requireOwned(ownerId, id);
    const content = (await db.getKv(contentKey(meta.id))) || '';
    return { ...publicNote(meta), content };
}

// Khoá theo từng ghi chú: 2 lần lưu đồng thời không đọc chung metadata cũ rồi
// ghi đè lẫn nhau (title/size lệch với nội dung).
const noteLocks = new Map();
async function withNoteLock(ownerId, noteId, fn) {
    const key = noteKey(ownerId, noteId);
    const previous = noteLocks.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    noteLocks.set(key, run);
    try {
        return await run;
    } finally {
        if (noteLocks.get(key) === run) noteLocks.delete(key);
    }
}

async function updateNote(ownerId, noteId, input) {
    return withNoteLock(ownerId, noteId, async () => {
        // Đọc lại metadata TRONG lock để không dùng bản cũ.
        const meta = await requireOwned(ownerId, noteId);
        const { title, content, size } = validateNoteInput(input);

        if (store.useSql()) {
            const next = await store.updateNote(ownerId, meta.id, { title, size, content });
            if (!next) throw httpError('Không tìm thấy ghi chú.', 404);
            return next;
        }

        await db.setKv(contentKey(meta.id), content);
        const next = { ...meta, title, size, updatedAt: new Date().toISOString() };
        await db.setKv(noteKey(ownerId, next.id), JSON.stringify(next));
        return next;
    });
}

async function deleteNote(ownerId, noteId) {
    const meta = await requireOwned(ownerId, noteId);
    if (store.useSql()) {
        await store.deleteNote(ownerId, meta.id);
        return { id: meta.id };
    }
    await db.deleteKv(contentKey(meta.id));
    await db.deleteKv(noteKey(ownerId, meta.id));
    return { id: meta.id };
}

module.exports = {
    MAX_NOTE_BYTES,
    NOTE_PREFIX,
    TITLE_MAX,
    byteLength,
    validateNoteInput,
    publicNote,
    createNote,
    listNotes,
    getNote,
    updateNote,
    deleteNote,
    _withNoteLock: withNoteLock,
};
