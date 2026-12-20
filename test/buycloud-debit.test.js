const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `buycloud-debit-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const kingdev = require('../kingdev');

const originalBuyCloud = kingdev.buyCloud;
const user = { id: 'debit-user', username: 'DebitUser' };
const key = `web_${user.id}`;

after(() => {
    kingdev.buyCloud = originalBuyCloud;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

async function setCoins(n) {
    const current = await db.getCoins(key);
    await db.updateCoins(key, n - current);
}

function buy() {
    return web.invokeApi('post', '/api/device/buycloud', {
        webUser: user,
        body: { provider: 'UG', backend: 'kingdev', server: 'SG', inputData: '{"UGPHONE-Token":"t"}' },
    });
}

test('KingDev lỗi: hoàn xu, không mất tiền mà không có máy', async () => {
    await setCoins(100);
    kingdev.buyCloud = async () => {
        throw new kingdev.KingDevError('Số dư KingDev không đủ', { kind: 'balance', upstream: 'Số dư không đủ' });
    };
    await assert.rejects(
        () => buy(),
        (error) => error.status === 400 && /provider hết tiền/.test(error.message),
    );
    assert.equal(await db.getCoins(key), 100);
});

test('KingDev thành công: chỉ trừ xu 1 lần', async () => {
    await setCoins(100);
    kingdev.buyCloud = async () => ({ ok: true, message: 'Đã tạo máy', requestId: 'CR1', confirmed: true, server: 'SG', mode: 'device' });
    const data = await buy();
    assert.equal(data.ok, true);
    assert.equal(data.requestId, 'CR1');
    assert.equal(await db.getCoins(key), 90);
});
