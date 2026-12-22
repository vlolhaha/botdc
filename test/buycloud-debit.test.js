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
const services = require('../services');

const originalBuyCloud = kingdev.buyCloud;
const originalBuyHanami = services.buyHanami;
const user = { id: 'debit-user', username: 'DebitUser' };
const key = `web_${user.id}`;

after(() => {
    kingdev.buyCloud = originalBuyCloud;
    services.buyHanami = originalBuyHanami;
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

test('Hanami: trừ xu TRƯỚC khi gọi provider, hoàn đủ nếu lỗi', async () => {
    await setCoins(100);
    let balanceDuring = null;
    services.buyHanami = async () => {
        balanceDuring = await db.getCoins(key);
        return { ok: false, message: 'Hết máy' };
    };
    await assert.rejects(
        () => web.invokeApi('post', '/api/device/buycloud', {
            webUser: user,
            body: { provider: 'VM', backend: 'hanami', inputData: 'a@b.c|pass' },
        }),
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
    const data = await web.invokeApi('post', '/api/device/buycloud', {
        webUser: user,
        body: { provider: 'VM', backend: 'hanami', inputData: 'a@b.c|pass' },
    });
    assert.equal(data.ok, true);
    // Code cũ trừ thêm 10 sau khi provider xong -> âm ví (-10).
    assert.equal(await db.getCoins(key), 0);
});
