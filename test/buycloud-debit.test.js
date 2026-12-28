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

test('Buy Device: ẩn tên backend trong lỗi trả về và hoàn xu', async () => {
    await setCoins(100);
    services.buyHanami = async () => ({ ok: false, message: 'Hanami báo hết máy', outOfStock: true });
    await assert.rejects(
        () => buy(),
        error => error.status === 400 && !/hanami/i.test(error.message) && /dịch vụ/i.test(error.message),
    );
    assert.equal(await db.getCoins(key), 100);
});

test('Hanami throw/timeout: hoàn xu đúng 1 lần', async () => {
    await setCoins(100);
    services.buyHanami = async () => { throw new Error('timeout'); };
    await assert.rejects(() => buy(), /timeout/);
    assert.equal(await db.getCoins(key), 100);
});

test('Buy Device: không lộ backend Hanami trong phản hồi và chỉ trừ xu 1 lần', async () => {
    await setCoins(100);
    services.buyHanami = async () => ({ ok: true, message: 'Hanami đã tạo máy' });
    const data = await buy();
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'UGPhone');
    assert.equal(data.backend, undefined);
    assert.doesNotMatch(data.message, /hanami/i);
    assert.match(data.message, /dịch vụ/i);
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

test('CirroPlay đã bỏ: Buy Device từ chối provider CP, không trừ xu', async () => {
    await setCoins(100);
    await assert.rejects(
        () => buy('CP', 'autobuy', 'a@b.c|pass'),
        error => error.status === 400 && /Provider không hợp lệ/.test(error.message),
    );
    assert.equal(await db.getCoins(key), 100);
});
