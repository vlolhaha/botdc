const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB + thư mục dữ liệu tạm: không có DATABASE_URL thì sql-store dùng file local.
const TMP_DIR = path.join(os.tmpdir(), `sql-store-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;

const REMOTE_URL = process.env.DATABASE_URL || '';
const store = require('../sql-store');

after(async () => {
    await store.close().catch(() => {});
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

test('local fallback: writeJson/appendJson/pruneOld đọc ghi file JSON', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
        const ns = `local_test_${process.pid}`;
        await store.writeJson(ns, [{ id: 'a', createdAt: new Date().toISOString() }]);
        await store.appendJson(ns, { id: 'b', createdAt: new Date().toISOString() });
        assert.deepEqual((await store.readJson(ns)).map(r => r.id), ['a', 'b']);

        // Dòng hết hạn bị dọn khi append.
        await store.appendJson(ns, { id: 'expired', expiresAt: new Date(Date.now() - 1000).toISOString() });
        await store.appendJson(ns, { id: 'c', expiresAt: new Date(Date.now() + 60000).toISOString() });
        const rows = await store.readJson(ns);
        assert.equal(rows.some(r => r.id === 'expired'), false);
        assert.equal(rows.some(r => r.id === 'c'), true);

        // pruneOld giữ dòng còn hạn / không có ngày.
        await store.writeJson(ns, [
            { id: 'old', createdAt: new Date(Date.now() - 10 * 86400000).toISOString() },
            { id: 'new', createdAt: new Date().toISOString() },
            { id: 'no-date' },
        ]);
        const left = await store.pruneOld(ns, 'createdAt', 7);
        assert.deepEqual(left.map(r => r.id).sort(), ['new', 'no-date']);
        await store.writeJson(ns, []);
    } finally {
        if (saved === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = saved;
    }
});

test('SQL: namespace append/write/prune trên Postgres', { skip: !REMOTE_URL }, async () => {
    const ns = `sql_test_${process.pid}_${Date.now()}`;
    try {
        await store.writeJson(ns, [{ id: 'a', createdAt: new Date().toISOString() }]);
        await store.appendJson(ns, { id: 'b', createdAt: new Date().toISOString() });
        assert.deepEqual((await store.readJson(ns)).map(r => r.id), ['a', 'b']);

        await store.writeJson(ns, [
            { id: 'old', createdAt: new Date(Date.now() - 10 * 86400000).toISOString() },
            { id: 'new', createdAt: new Date().toISOString() },
        ]);
        const left = await store.pruneOld(ns, 'createdAt', 7);
        assert.deepEqual(left.map(r => r.id), ['new']);
    } finally {
        await store.writeJson(ns, []).catch(() => {});
    }
});

test('SQL: notepad/shop/plugin dùng bảng riêng', { skip: !REMOTE_URL }, async () => {
    const owner = `sql-owner-${process.pid}-${Date.now()}`;
    const itemId = `sql-item-${process.pid}-${Date.now()}`;
    const pluginId = `sql-plugin-${process.pid}-${Date.now()}`;
    try {
        const meta = await store.createNote({
            id: 'abcdef123456', ownerId: owner, title: 'T', size: 3,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        }, 'xin');
        assert.equal(meta.ownerId, owner);
        assert.equal((await store.getNote(owner, 'abcdef123456')).content, 'xin');
        assert.equal((await store.listNotes(owner)).length, 1);
        assert.equal((await store.getNote('nguoi-khac', 'abcdef123456')), null, 'không đọc được note người khác');
        await store.updateNote(owner, 'abcdef123456', { title: 'T2', size: 3, content: 'chào' });
        assert.equal((await store.getNote(owner, 'abcdef123456')).content, 'chào');

        assert.equal(await store.getStockLines(itemId), null);
        await store.putStockLines(itemId, 'a\nb');
        assert.equal(await store.addStockLines(itemId, ['c']), 3);
        const taken = await store.takeStockLines(itemId, 2);
        assert.deepEqual(taken.accounts, ['a', 'b']);
        assert.equal(taken.remaining, 1);

        await store.putPluginSource(pluginId, 'p.js', 'console.log(1)');
        assert.equal((await store.getPluginSource(pluginId)).code, 'console.log(1)');
    } finally {
        await store.deleteNote(owner, 'abcdef123456').catch(() => {});
        await store.deleteStock(itemId).catch(() => {});
        await store.deletePluginSource(pluginId).catch(() => {});
    }
});
