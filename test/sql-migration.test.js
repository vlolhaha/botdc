const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = path.join(os.tmpdir(), `sql-migration-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;

const REMOTE_URL = process.env.DATABASE_URL || '';
const store = require('../sql-store');
const { migrate } = require('../scripts/migrate-gist-to-sql');

after(async () => {
    await store.close().catch(() => {});
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

function fakeGithub(files = {}) {
    return {
        hasToken: () => true,
        readGistAnyFile: async (gistId, preferred) => {
            if (files[gistId] !== undefined) return files[gistId];
            if (files[preferred] !== undefined) return files[preferred];
            throw new Error(`fake gist không có ${gistId}`);
        },
    };
}

test('migrate namespace: chạy 2 lần không nhân đôi dữ liệu (fallback local)', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
        const kind = `migration_test_${process.pid}`;
        const dbLayer = {
            listKv: async prefix => (prefix === 'gist_'
                ? [{ key: `gist_${kind}`, value: 'gist-1' }]
                : []),
        };
        const gh = fakeGithub({ 'gist-1': JSON.stringify({ items: [{ id: 'x' }, { id: 'y' }] }) });
        const first = await migrate({ dbLayer, github: gh, store, log: () => {}, allowLocal: true });
        assert.equal(first.namespaces, 1);
        const second = await migrate({ dbLayer, github: gh, store, log: () => {}, allowLocal: true });
        assert.equal(second.errors.length, 0);
        assert.deepEqual((await store.readJson(kind)).map(r => r.id), ['x', 'y']);
    } finally {
        if (saved === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = saved;
    }
});

test('migrate namespace vào SQL: marker chặn chạy lại', { skip: !REMOTE_URL }, async () => {
    const kind = `migration_sql_test_${process.pid}_${Date.now()}`;
    const marker = `gist-namespace:${kind}`;
    const dbLayer = {
        listKv: async prefix => (prefix === 'gist_' ? [{ key: `gist_${kind}`, value: 'gist-sql-1' }] : []),
    };
    const gh = fakeGithub({ 'gist-sql-1': JSON.stringify({ items: [{ id: 's1' }] }) });
    try {
        const first = await migrate({ dbLayer, github: gh, store, log: () => {} });
        assert.equal(first.namespaces, 1);
        assert.equal(await store.migrationDone(marker), true);
        assert.deepEqual((await store.readJson(kind)).map(r => r.id), ['s1']);

        const second = await migrate({ dbLayer, github: gh, store, log: () => {} });
        assert.equal(second.namespaces, 0, 'marker phải chặn migrate lại');
    } finally {
        await store.write(kind, { items: [] }).catch(() => {});
        await store.clearMigration(marker).catch(() => {});
    }
});

test('migrate notepad/shop/plugin sang bảng SQL', { skip: !REMOTE_URL }, async () => {
    const stamp = `${process.pid}-${Date.now()}`;
    const owner = `mig-owner-${stamp}`;
    const noteId = 'abcd123456';
    const itemId = `mig-item-${stamp}`;
    const pluginId = `mig-plugin-${stamp}`;

    const dbLayer = {
        listKv: async prefix => {
            if (prefix === 'gist_') return [];
            if (prefix === 'notepad:') {
                return [{
                    key: `notepad:${owner}:${noteId}`,
                    value: JSON.stringify({ id: noteId, ownerId: owner, title: 'Mig', size: 5, gistId: 'note-gist' }),
                }];
            }
            return [];
        },
        getKv: async () => '',
        getShopItems: async () => [{ id: itemId, gist_id: 'shop-gist', gist_filename: 'stock.txt' }],
        getPlugins: async () => [{ id: pluginId, gist_id: 'plugin-gist', gist_filename: 'p.js' }],
    };
    const gh = fakeGithub({
        'note-gist': 'nội dung',
        'shop-gist': 'acc1\nacc2',
        'plugin-gist': 'console.log(2)',
    });

    try {
        const summary = await migrate({ dbLayer, github: gh, store, log: () => {} });
        assert.equal(summary.errors.length, 0);
        assert.equal(summary.notepad, 1);
        assert.equal(summary.shop, 1);
        assert.equal(summary.plugins, 1);
        assert.equal((await store.getNote(owner, noteId)).content, 'nội dung');
        assert.equal(await store.getStockLines(itemId), 'acc1\nacc2');
        assert.equal((await store.getPluginSource(pluginId)).code, 'console.log(2)');

        // Chạy lại: mọi thứ đã có -> bỏ qua, không đè.
        const again = await migrate({ dbLayer, github: gh, store, log: () => {} });
        assert.equal(again.notepad, 0);
        assert.equal(again.shop, 0);
        assert.equal(again.plugins, 0);
    } finally {
        await store.deleteNote(owner, noteId).catch(() => {});
        await store.deleteStock(itemId).catch(() => {});
        await store.deletePluginSource(pluginId).catch(() => {});
    }
});
