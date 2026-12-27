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
const db = require('../database');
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

test('user notices migrate to shared DB KV, persist across reads and live 30 days', async () => {
    const legacy = {
        id: 'legacy-notice', userId: 'legacy-user', message: 'Thông báo cũ còn hạn',
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
    };
    await gistStore.writeJson('user_notices', [legacy]);

    const originalSetKv = db.setKv;
    const originalListKv = db.listKv;
    const originalDeleteKv = db.deleteKv;
    const rows = new Map();
    db.setKv = async (key, value) => rows.set(key, value);
    db.listKv = async prefix => [...rows.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
    db.deleteKv = async key => rows.delete(key);
    try {
        const migrated = await notifications.listUserNotices('legacy-user');
        assert.equal(migrated.length, 1);
        assert.equal(migrated[0].id, legacy.id);
        assert.ok(rows.has(`${notifications.NOTICE_KEY_PREFIX}${legacy.id}`));
        assert.deepEqual(await gistStore.readJson('user_notices'), []);

        const entry = await notifications.pushUserNotice('web-user-1', 'Bạn đã được duyệt seller.');
        const stored = JSON.parse(rows.get(`${notifications.NOTICE_KEY_PREFIX}${entry.id}`));
        assert.equal(stored.id, entry.id);
        assert.match(entry.expiresAt, /^\d{4}-\d{2}-\d{2}T/);
        const ttl = Date.parse(entry.expiresAt) - Date.now();
        assert.ok(Math.abs(ttl - 30 * 86400000) < 60 * 1000, `TTL lệch: ${ttl}`);

        const listed = await notifications.listUserNotices('web-user-1');
        assert.equal(listed.length, 1);
        assert.equal(listed[0].id, entry.id);
    } finally {
        db.setKv = originalSetKv;
        db.listKv = originalListKv;
        db.deleteKv = originalDeleteKv;
    }
});
