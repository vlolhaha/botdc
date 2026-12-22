const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `wallet-move-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');

after(() => { try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ } });

test('moveWallet đồng thời: khoá theo cặp ví, không nhân đôi/âm ví', async () => {
    await db.updateCoins('wallet-a', 100);
    await db.updateCoins('wallet-b', 100);
    // 2 lần move cùng cặp chạy song song: trước đây cùng đọc 100 rồi cùng cộng -> 300.
    await Promise.all([
        web._moveWallet('wallet-a', 'wallet-b'),
        web._moveWallet('wallet-a', 'wallet-b'),
    ]);
    assert.equal(await db.getCoins('wallet-a'), 0);
    assert.equal(await db.getCoins('wallet-b'), 200);
});
