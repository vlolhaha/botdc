const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm: route notepad dùng KV local khi không có GITHUB_TOKEN.
const TMP_DB = path.join(os.tmpdir(), `notepad-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
delete process.env.GITHUB_TOKEN;

const notepad = require('../notepad');
const web = require('../web');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('validateNoteInput: giới hạn đúng 5MB cho 1 ghi chú', () => {
    assert.equal(notepad.MAX_NOTE_BYTES, 5 * 1024 * 1024);

    const oneMb = 'x'.repeat(1024 * 1024);
    const note = notepad.validateNoteInput({ title: ' Ghi chú ', content: oneMb });
    assert.equal(note.size, 1024 * 1024);
    assert.equal(note.title, 'Ghi chú');

    // Đúng 5MB vẫn được, 5MB + 1 byte bị từ chối rõ ràng.
    const exactly = 'a'.repeat(notepad.MAX_NOTE_BYTES);
    assert.equal(notepad.validateNoteInput({ content: exactly }).size, notepad.MAX_NOTE_BYTES);
    assert.throws(
        () => notepad.validateNoteInput({ content: `${exactly}a` }),
        err => err.status === 413 && /5MB/.test(err.message),
    );
});

test('validateNoteInput: tính theo byte UTF-8, không theo số ký tự', () => {
    assert.equal(notepad.byteLength('ế'), 3);
    assert.equal(notepad.byteLength('abc'), 3);
    // 2 triệu ký tự "ế" = 6MB > 5MB dù chỉ 2 triệu ký tự.
    assert.throws(() => notepad.validateNoteInput({ content: 'ế'.repeat(2 * 1024 * 1024) }), /5MB/);
});

test('validateNoteInput: nội dung rỗng bị từ chối', () => {
    assert.throws(() => notepad.validateNoteInput({ content: '   ' }), /không được để trống/);
    assert.throws(() => notepad.validateNoteInput({}), /không được để trống/);
});

test('API notepad: tạo/đọc/sửa/xoá + raw text, chỉ chủ sở hữu xem được', async () => {
    const user = { id: 'note-user', username: 'NoteUser' };
    const created = await web.invokeApi('post', '/api/notepad', {
        webUser: user,
        body: { title: 'Ghi chú A', content: 'xin chào <b>html</b>' },
    });
    assert.equal(created.note.title, 'Ghi chú A');
    assert.match(created.note.rawUrl, /\/api\/notepad\/[a-z0-9]+\/raw$/);
    assert.match(created.note.viewUrl, /\?note=/);
    const id = created.note.id;

    const list = await web.invokeApi('get', '/api/notepad', { webUser: user });
    assert.equal(list.notes.length, 1);

    const got = await web.invokeApi('get', '/api/notepad/:id', { webUser: user, params: { id } });
    assert.equal(got.note.content, 'xin chào <b>html</b>');

    // Raw route trả nguyên text thuần (không render HTML).
    const raw = await web.invokeApi('get', '/api/notepad/:id/raw', { webUser: user, params: { id } });
    assert.equal(raw, 'xin chào <b>html</b>');

    const updated = await web.invokeApi('put', '/api/notepad/:id', {
        webUser: user, params: { id }, body: { title: 'Ghi chú B', content: 'nội dung mới' },
    });
    assert.equal(updated.note.title, 'Ghi chú B');

    // Người khác không đọc được ghi chú của chủ sở hữu.
    await assert.rejects(
        () => web.invokeApi('get', '/api/notepad/:id', { webUser: { id: 'note-user-2' }, params: { id } }),
        err => err.status === 404,
    );

    await web.invokeApi('delete', '/api/notepad/:id', { webUser: user, params: { id } });
    const remaining = await web.invokeApi('get', '/api/notepad', { webUser: user });
    assert.equal(remaining.notes.length, 0);
});
