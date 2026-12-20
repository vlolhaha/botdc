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

test('cleanupExpiredKv: xoá redeem_device cũ hơn 2 giờ, giữ giờ hiện tại', async () => {
    const vnHour = (ms) => new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 13);
    const oldKey = `redeem_device:dev-1:${vnHour(Date.now() - 3 * 3600 * 1000)}`;
    const freshKey = `redeem_device:dev-1:${vnHour(Date.now())}`;
    await db.setKv(oldKey, '9');
    await db.setKv(freshKey, '2');

    await web._cleanupExpiredKv();

    assert.ok(!(await db.getKv(oldKey)), 'key cũ phải bị xoá');
    assert.equal(await db.getKv(freshKey), '2');
});
