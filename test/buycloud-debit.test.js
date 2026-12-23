const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `buycloud-debit-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const services = require('../services');
const autobuy = require('../autobuy');

const originalBuyHanami = services.buyHanami;
const originalClaim = autobuy.claim;
const user = { id: 'debit-user', username: 'DebitUser' };
const key = `web_${user.id}`;

after(() => {
    services.buyHanami = originalBuyHanami;
    autobuy.claim = originalClaim;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

async function setCoins(n) {
    const current = await db.getCoins(key);
    await db.updateCoins(key, n - current);
}

function buy(provider = 'UG', backend = 'hanami', inputData = '{"UGPHONE-Token":"t"}') {
    return web.invokeApi('post', '/api/device/buycloud', {
        webUser: user,
        body: { provider, backend, server: 'SG', inputData },
    });
}

test('Hanami lỗi ok:false: hoàn xu, không mất tiền mà không có máy', async () => {
    await setCoins(100);
    services.buyHanami = async () => ({ ok: false, message: 'Hết máy', outOfStock: true });
    await assert.rejects(
        () => buy(),
        error => error.status === 400,
    );
    assert.equal(await db.getCoins(key), 100);
});

test('Hanami throw/timeout: hoàn xu đúng 1 lần', async () => {
    await setCoins(100);
    services.buyHanami = async () => { throw new Error('timeout'); };
    await assert.rejects(() => buy(), /timeout/);
    assert.equal(await db.getCoins(key), 100);
});

test('Hanami thành công: chỉ trừ xu 1 lần', async () => {
    await setCoins(100);
    services.buyHanami = async () => ({ ok: true, message: 'Đã tạo máy' });
    const data = await buy();
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'UGPhone');
    assert.equal(data.backend, 'hanami');
    assert.equal(await db.getCoins(key), 90);
});

test('Hanami: trừ xu TRƯỚC khi gọi provider, hoàn đủ nếu lỗi', async () => {
    await setCoins(100);
    let balanceDuring = null;
    services.buyHanami = async () => {
        balanceDuring = await db.getCoins(key);
        return { ok: false, message: 'Hết máy' };
    };
    await assert.rejects(
        () => buy('VM', 'hanami', 'a@b.c|pass'),
        error => error.status === 400,
    );
    // Lúc provider chạy, ví đã bị trừ (request khác không tiêu được khoản này nữa).
    assert.equal(balanceDuring, 90);
    assert.equal(await db.getCoins(key), 100);
});

test('Hanami thành công: không trừ đè lên số dư đã bị tiêu trong lúc chờ', async () => {
    await setCoins(100);
    services.buyHanami = async () => {
        // Request khác tiêu hết số dư đang có trong lúc provider chạy.
        const now = await db.getCoins(key);
        await db.updateCoins(key, -now);
        return { ok: true, message: 'Đã tạo máy' };
    };
    const data = await buy('VM', 'hanami', 'a@b.c|pass');
    assert.equal(data.ok, true);
    // Code cũ trừ thêm 10 sau khi provider xong -> âm ví (-10).
    assert.equal(await db.getCoins(key), 0);
});

test('CirroPlay: Buy Device dùng AutoBuy, giá 10 xu, không cần server, không share', async () => {
    await setCoins(100);
    let seen = null;
    autobuy.claim = async payload => {
        seen = payload;
        return { ok: true, message: 'CirroPlay claim thành công', account: 'a@b.c', copyText: 'a@b.c|pass' };
    };
    const data = await buy('CP', 'autobuy', 'a@b.c|pass');
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'CirroPlay');
    assert.equal(data.backend, 'autobuy');
    assert.equal(data.server, null);
    assert.equal(data.cost, 10);
    assert.equal(data.share, null);
    assert.deepEqual(seen, { provider: 'cp', account: 'a@b.c|pass' });
    assert.equal(await db.getCoins(key), 90);
});

test('CirroPlay lỗi claim: hoàn xu và báo lỗi tiếng Việt', async () => {
    await setCoins(100);
    autobuy.claim = async () => ({ ok: false, message: 'Kho tài khoản: pool chưa có account đủ điều kiện.' });
    await assert.rejects(
        () => buy('CP', 'autobuy', 'a@b.c|pass'),
        error => error.status === 400 && /pool chưa có account/.test(error.message),
    );
    assert.equal(await db.getCoins(key), 100);
});
