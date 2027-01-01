'use strict';
/**
 * Notepad - tạo note text công khai, chia sẻ bằng link.
 *
 * Lưu KV: notepad:<slug> = JSON bản ghi; notepad:index:<userKey> = JSON mảng slug
 * (giữ thứ tự, dùng để liệt kê ghi chú của 1 tài khoản mà không quét toàn bộ KV).
 *
 * - Miễn phí: tạo note, link ngẫu nhiên.
 * - Endpoint tuỳ chỉnh (/notepad/<slug-tự-đặt>): tốn 50 xu.
 * - Nội dung tối đa 1MB.
 * - Ai có link đều xem được (không cần đăng nhập).
 */
const crypto = require('crypto');
const db = require('./database');

const NOTE_PREFIX = 'notepad:';
const INDEX_PREFIX = 'notepad:index:';
const MAX_CONTENT_BYTES = 1024 * 1024; // 1MB
const MAX_TITLE = 140;
const MAX_NOTES_PER_USER = 50;
const CUSTOM_SLUG_RE = /^[a-z0-9_-]{3,32}$/;
const CUSTOM_SLUG_COST = 50;
// Slug ngẫu nhiên: 10 ký tự base62 để tránh đoán mò.
const RANDOM_SLUG_LEN = 10;
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function nowIso() {
    return new Date().toISOString();
}

function userKey(webUser) {
    return webUser.discord_id ? String(webUser.discord_id) : `web_${webUser.id}`;
}

function randomSlug() {
    const bytes = crypto.randomBytes(RANDOM_SLUG_LEN);
    let out = '';
    for (let i = 0; i < RANDOM_SLUG_LEN; i++) out += B62[bytes[i] % B62.length];
    return out;
}

async function getRaw(slug) {
    const raw = await db.getKv(NOTE_PREFIX + String(slug));
    if (!raw) return null;
    try {
        const note = JSON.parse(raw);
        return note && note.slug ? note : null;
    } catch (e) {
        return null;
    }
}

async function saveIndex(key, slugs) {
    await db.setKv(INDEX_PREFIX + key, JSON.stringify(slugs.slice(-MAX_NOTES_PER_USER)));
}

async function readIndex(key) {
    const raw = await db.getKv(INDEX_PREFIX + key);
    if (!raw) return [];
    try {
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list.filter(s => typeof s === 'string' && s) : [];
    } catch (e) {
        return [];
    }
}

function publicNote(note) {
    return {
        slug: note.slug,
        title: note.title,
        customSlug: !!note.customSlug,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
        size: Buffer.byteLength(String(note.content || ''), 'utf8'),
    };
}

function validateContent(content) {
    const text = String(content == null ? '' : content);
    if (Buffer.byteLength(text, 'utf8') > MAX_CONTENT_BYTES) {
        throw new Error('Nội dung vượt quá 1MB.');
    }
    return text;
}

function validateTitle(title) {
    const clean = String(title || '').trim().slice(0, MAX_TITLE);
    if (clean.length < 1) throw new Error('Tiêu đề là bắt buộc.');
    return clean;
}

/** Tạo note mới. customSlug tuỳ chọn: bỏ trống để tạo slug ngẫu nhiên (free). */
async function createNote({ title, content, customSlug }, webUser) {
    const key = userKey(webUser);
    const cleanTitle = validateTitle(title);
    const cleanContent = validateContent(content);
    const mine = await readIndex(key);
    if (mine.length >= MAX_NOTES_PER_USER) {
        throw new Error(`Bạn đã tạo tối đa ${MAX_NOTES_PER_USER} notepad.`);
    }

    const wantedCustom = String(customSlug || '').trim().length > 0;
    const baseNote = (slug) => ({
        slug,
        title: cleanTitle,
        content: cleanContent,
        customSlug: wantedCustom,
        ownerId: String(webUser.id),
        ownerKey: key,
        createdAt: nowIso(),
        updatedAt: nowIso(),
    });

    // Claim nguyên tử: key tồn tại (không rỗng) mới free. Không ai khác kịp chen vào.
    let slug = null;
    let note = null;
    if (wantedCustom) {
        slug = String(customSlug || '').trim().toLowerCase();
        if (!CUSTOM_SLUG_RE.test(slug)) {
            throw new Error('Endpoint tuỳ chỉnh chỉ gồm a-z, 0-9, "-", "_", 3-32 ký tự.');
        }
        note = baseNote(slug);
        if (!(await db.insertKvExclusive(NOTE_PREFIX + slug, JSON.stringify(note)))) {
            throw new Error('Endpoint này đã có người dùng, thử tên khác.');
        }
    } else {
        for (let attempt = 0; attempt < 8; attempt++) {
            slug = randomSlug();
            note = baseNote(slug);
            if (await db.insertKvExclusive(NOTE_PREFIX + slug, JSON.stringify(note))) break;
            note = null;
            if (attempt === 7) throw new Error('Không tạo được link, thử lại.');
        }
    }
    if (!slug) throw new Error('Không tạo được link, thử lại.');

    let debit = null;
    if (wantedCustom) {
        debit = await db.tryDebitSpendable(key, CUSTOM_SLUG_COST);
        if (!debit.ok) {
            await db.deleteKv(NOTE_PREFIX + slug).catch(() => {});
            throw new Error(`Endpoint tuỳ chỉnh tốn ${CUSTOM_SLUG_COST} xu (hiện có ${debit.spendable} xu). Bỏ trống để tạo link ngẫu nhiên miễn phí.`);
        }
    }
    try {
        // note đã được ghi nguyên tử lúc claim (insertKvExclusive)
        await saveIndex(key, [...mine, slug]);
    } catch (e) {
        await db.deleteKv(NOTE_PREFIX + slug).catch(() => {});
        if (debit) await db.creditSpent(key, debit).catch(() => {});
        throw new Error('Không lưu được note, thử lại.');
    }
    return publicNote(note);
}

/** Cập nhật note (chỉ chủ note). Không đổi slug. */
async function updateNote({ slug, title, content }, webUser) {
    const note = await getRaw(slug);
    if (!note) throw new Error('Không tìm thấy notepad.');
    if (String(note.ownerKey) !== userKey(webUser) && String(note.ownerId) !== String(webUser.id)) {
        throw new Error('Bạn không phải chủ notepad này.');
    }
    const cleanTitle = validateTitle(title);
    const cleanContent = validateContent(content);
    note.title = cleanTitle;
    note.content = cleanContent;
    note.updatedAt = nowIso();
    await db.setKv(NOTE_PREFIX + note.slug, JSON.stringify(note));
    return publicNote(note);
}

async function deleteNote({ slug }, webUser) {
    const note = await getRaw(slug);
    if (!note) throw new Error('Không tìm thấy notepad.');
    if (String(note.ownerKey) !== userKey(webUser) && String(note.ownerId) !== String(webUser.id)) {
        throw new Error('Bạn không phải chủ notepad này.');
    }
    await db.deleteKv(NOTE_PREFIX + note.slug);
    const mine = await readIndex(userKey(webUser));
    await saveIndex(userKey(webUser), mine.filter(s => s !== note.slug));
}

async function listMine(webUser) {
    const key = userKey(webUser);
    const slugs = await readIndex(key);
    const notes = await Promise.all(slugs.map(s => getRaw(s)));
    return notes.filter(Boolean).map(publicNote)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function getFull(slug, webUser) {
    const note = await getRaw(slug);
    if (!note) return null;
    if (webUser && String(note.ownerKey) === userKey(webUser)) {
        return { ...publicNote(note), content: note.content, owner: true };
    }
    return { ...publicNote(note), content: note.content, owner: false };
}

module.exports = {
    createNote,
    updateNote,
    deleteNote,
    listMine,
    getFull,
    getRaw,
    userKey,
    MAX_CONTENT_BYTES,
    CUSTOM_SLUG_COST,
};
