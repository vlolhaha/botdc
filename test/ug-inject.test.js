const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = path.join(os.tmpdir(), `ug-inject-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;
delete process.env.GITHUB_TOKEN;

const REMOTE_URL = process.env.DATABASE_URL || '';
const web = require('../web');
const store = require('../sql-store');

after(async () => {
    await store.close().catch(() => {});
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

test('ug-inject: id lạ 404, snippet có trong kho trả đúng nội dung', { skip: !REMOTE_URL }, async () => {
    const id = await store.putSnippet('console.log("ug-inject")', 60 * 1000);
    try {
        const body = await web.invokeApi('get', '/api/ug-inject/:id', { params: { id } });
        assert.equal(body, 'console.log("ug-inject")');

        await assert.rejects(
            () => web.invokeApi('get', '/api/ug-inject/:id', { params: { id: 'a'.repeat(32) } }),
            err => err.status === 404,
        );
    } finally {
        await store.deleteSnippet(id);
    }
});
