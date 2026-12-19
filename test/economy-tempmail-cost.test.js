const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `economy-tempmail-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const economy = require('../economy');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('TEMPMAIL_CF có trong DEFAULTS và cấu hình được qua economy_config', async () => {
    assert.equal(economy.DEFAULTS.deviceCosts.TEMPMAIL_CF, 10);
    await db.setKv(economy.CONFIG_KEY, JSON.stringify({ deviceCosts: { TEMPMAIL_CF: 33 } }));
    await economy.load();
    assert.equal(economy.snapshot().deviceCosts.TEMPMAIL_CF, 33);
    // Giá trị xấu rơi về mặc định, không thành 0/NaN.
    await db.setKv(economy.CONFIG_KEY, JSON.stringify({ deviceCosts: { TEMPMAIL_CF: 'abc' } }));
    await economy.load();
    assert.equal(economy.snapshot().deviceCosts.TEMPMAIL_CF, 10);
});
