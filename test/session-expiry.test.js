const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `session-expiry-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('sessionExpiry: ưu tiên expires_at, không có thì tính 00:00 giờ VN kế tiếp', () => {
    assert.equal(db.sessionExpiry({ expires_at: '2026-01-02T00:00:00.000Z' }), Date.parse('2026-01-02T00:00:00.000Z'));
    // 10:00 UTC = 17:00 VN -> hết hạn 00:00 VN hôm sau = 17:00 UTC cùng ngày.
    assert.equal(db.sessionExpiry({ created_at: '2026-01-01T10:00:00.000Z' }), Date.parse('2026-01-01T17:00:00.000Z'));
    // Thiếu dữ liệu ngày tạo: coi như không hết hạn (tương thích row cũ).
    assert.equal(db.sessionExpiry({}), 0);
});

test('getSession: session hết hạn bị từ chối và xoá', async () => {
    await db.createSession('expired-sid', 'web-x', 'link4m', { createdAt: '2020-01-01T00:00:00.000Z' });
    assert.equal(await db.getSession('expired-sid'), null);
    // Đã xoá hẳn: lần sau cũng null, và không claim được.
    assert.equal(await db.getSession('expired-sid'), null);
    assert.equal(await db.getAndDeleteSession('expired-sid'), null);
});

test('getSession/getAndDeleteSession: session còn hạn vẫn dùng bình thường', async () => {
    await db.createSession('fresh-sid', 'web-y', 'link4m');
    const row = await db.getSession('fresh-sid');
    assert.equal(row.id, 'fresh-sid');
    assert.equal(row.provider, 'link4m');

    const claimed = await db.getAndDeleteSession('fresh-sid');
    assert.equal(claimed.id, 'fresh-sid');
    // Claim lần 2 không nhận lại được.
    assert.equal(await db.getAndDeleteSession('fresh-sid'), null);
});
