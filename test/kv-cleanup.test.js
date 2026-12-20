const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `kv-cleanup-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('cleanupExpiredKv: xoá redeem_meta cũ, giữ meta mới (không còn dọn anti-bypass)', async () => {
    const oldKey = 'redeem_meta:old-sid';
    const freshKey = 'redeem_meta:fresh-sid';
    await db.setKv(oldKey, JSON.stringify({ at: Date.now() - 8 * 24 * 60 * 60 * 1000 }));
    await db.setKv(freshKey, JSON.stringify({ at: Date.now() }));

    await web._cleanupExpiredKv();

    assert.ok(!(await db.getKv(oldKey)), 'meta quá 7 ngày phải bị xoá');
    assert.ok(await db.getKv(freshKey), 'meta mới phải được giữ');
});
