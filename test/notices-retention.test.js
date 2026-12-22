const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB + thư mục dữ liệu tạm: gist-store không có GITHUB_TOKEN sẽ dùng file local.
const TMP_DB = path.join(os.tmpdir(), `notices-retention-${process.pid}-${Date.now()}.json`);
const TMP_DIR = path.join(os.tmpdir(), `notices-retention-dir-${process.pid}-${Date.now()}`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;
delete process.env.GITHUB_TOKEN;

const gistStore = require('../gist-store');
const notifications = require('../notifications');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

test('appendJson: dọn notice hết hạn, giữ notice còn hạn', async () => {
    const now = Date.now();
    await gistStore.writeJson('user_notices', [
        { id: 'expired', createdAt: new Date(now - 8 * 86400000).toISOString(), expiresAt: new Date(now - 1000).toISOString() },
        { id: 'alive', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 7 * 86400000).toISOString() },
    ]);
    await gistStore.appendJson('user_notices', {
        id: 'new', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 7 * 86400000).toISOString(),
    }, 0);
    const rows = await gistStore.readJson('user_notices');
    assert.deepEqual(rows.map(r => r.id), ['alive', 'new']);
});

test('pushUserNotice: không còn cap 1000 (notice sống đủ 7 ngày)', async () => {
    const original = gistStore.appendJson;
    let seen = null;
    gistStore.appendJson = async (namespace, entry, maxItems) => {
        seen = { namespace, entry, maxItems };
        return entry;
    };
    try {
        await notifications.pushUserNotice('web-user-1', 'Bạn đã được duyệt seller.');
    } finally {
        gistStore.appendJson = original;
    }
    assert.equal(seen.namespace, 'user_notices');
    assert.equal(seen.maxItems, 0);
    assert.match(seen.entry.expiresAt, /^\d{4}-\d{2}-\d{2}T/);
    // expiresAt đúng 7 ngày (sai số vài giây khi chạy).
    const ttl = Date.parse(seen.entry.expiresAt) - Date.now();
    assert.ok(Math.abs(ttl - 7 * 86400000) < 60 * 1000, `TTL lệch: ${ttl}`);
});
