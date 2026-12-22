/**
 * Notepad: ghi chú cá nhân lưu nội dung trên GitHub Gist.
 *
 * - Mỗi ghi chú = 1 Gist (secret) + metadata nhỏ trong KV
 *   `notepad:<ownerId>:<noteId>` -> JSON { id, ownerId, title, size, gistId, gistUrl, ... }.
 * - List chỉ đọc metadata, không tải toàn bộ nội dung.
 * - Giới hạn 5MB cho MỘT ghi chú (tính theo byte UTF-8 của nội dung).
 * - Không có GITHUB_TOKEN (dev/demo) thì lưu nội dung trong KV `notepad_content:<id>`
 *   giống fallback local của gist-store.
 */
'use strict';
const crypto = require('crypto');
const db = require('./database');
const github = require('./github');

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

function contentFilename(noteId) {
    return `note-${String(noteId)}.txt`;
}

function httpError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    return err;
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

/** Metadata công khai (không kèm nội dung/Gist ID nội bộ). */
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

async function saveContent(meta, content) {
    if (github.hasToken()) {
        if (!meta.gistId) {
            const gist = await github.createGist(contentFilename(meta.id), content, `ASYNCTAS notepad ${meta.id}`);
            return { gistId: gist.id, gistUrl: gist.url };
        }
        await github.writeGistFile(meta.gistId, contentFilename(meta.id), content);
        return { gistId: meta.gistId, gistUrl: meta.gistUrl };
    }
    await db.setKv(`${CONTENT_PREFIX}${meta.id}`, content);
    return { gistId: null, gistUrl: '' };
}

async function readContent(meta) {
    if (meta.gistId && github.hasToken()) {
        return await github.readGistFile(meta.gistId, contentFilename(meta.id));
    }
    return (await db.getKv(`${CONTENT_PREFIX}${meta.id}`)) || '';
}

async function getMeta(ownerId, noteId) {
    const id = String(noteId || '');
    if (!ID_RE.test(id)) throw httpError('Ghi chú không hợp lệ.', 400);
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
    const meta = {
        id: newNoteId(),
        ownerId: owner,
        title,
        size,
        gistId: null,
        gistUrl: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    const saved = await saveContent(meta, content);
    Object.assign(meta, saved);
    await db.setKv(noteKey(owner, meta.id), JSON.stringify(meta));
    return meta;
}

async function listNotes(ownerId) {
    const prefix = `${NOTE_PREFIX}${String(ownerId)}:`;
    const rows = await db.listKv(prefix);
    return rows
        .map(row => parseMeta(row.value))
        .filter(Boolean)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

async function getNote(ownerId, noteId) {
    const meta = await requireOwned(ownerId, noteId);
    const content = await readContent(meta);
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
        const saved = await saveContent(meta, content);
        const next = {
            ...meta,
            title,
            size,
            gistId: saved.gistId || meta.gistId || null,
            gistUrl: saved.gistUrl || meta.gistUrl || '',
            updatedAt: new Date().toISOString(),
        };
        await db.setKv(noteKey(ownerId, next.id), JSON.stringify(next));
        return next;
    });
}

async function deleteNote(ownerId, noteId) {
    const meta = await requireOwned(ownerId, noteId);
    // Xoá Gist trước; Gist lỗi vẫn cho xoá metadata để user không bị kẹt.
    if (meta.gistId && github.hasToken()) await github.deleteGist(meta.gistId);
    await db.deleteKv(`${CONTENT_PREFIX}${meta.id}`);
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
