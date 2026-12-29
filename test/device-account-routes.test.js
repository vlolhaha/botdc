const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `device-account-routes-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const services = require('../services');
const autobuy = require('../autobuy');
const tokenRedeem = require('../token-redeem');

const originals = {
    takeAccount: autobuy.takeAccount,
    buyMeows: services.buyMeows,
    getCloudStatus: services.getCloudStatus,
    regVmosAccount: services.regVmosAccount,
};
const user = { id: 'device-route-user', username: 'DeviceRouteUser' };
const key = `web_${user.id}`;

after(() => {
    autobuy.takeAccount = originals.takeAccount;
    services.buyMeows = originals.buyMeows;
    services.getCloudStatus = originals.getCloudStatus;
    services.regVmosAccount = originals.regVmosAccount;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

beforeEach(async () => {
    const current = await db.getCoins(key);
    await db.updateCoins(key, 500 - current);
    autobuy.takeAccount = async () => ({ ok: true, account: 'vs@b.c', password: 'p', copyText: 'vs@b.c|p', message: 'ok' });
    services.buyMeows = async () => ({ kind: 'meows', account: 'ug@b.c', password: 'p', copyText: 'ug@b.c|p', message: 'ok', source: 'test' });
});

test('/api/device/vsphone/account: mua account AutoBuy, trừ đúng giá VSA', async () => {
    const data = await web.invokeApi('post', '/api/device/vsphone/account', { webUser: user });
    assert.equal(data.ok, true);
    assert.equal(data.kind, 'autobuy');
    assert.equal(data.account, 'vs@b.c');
    assert.equal(await db.getCoins(key), 500 - 150);
});

test('/api/device/meows provider VS: alias chạy đúng luồng VSPhone account', async () => {
    const data = await web.invokeApi('post', '/api/device/meows', { webUser: user, body: { provider: 'VS' } });
    assert.equal(data.ok, true);
    assert.equal(data.kind, 'autobuy');
    assert.equal(await db.getCoins(key), 500 - 150);
});

test('/api/device/meows provider khác: vẫn dùng Meows, không gọi AutoBuy', async () => {
    let autoCalls = 0;
    autobuy.takeAccount = async () => { autoCalls += 1; throw new Error('không được gọi'); };
    const data = await web.invokeApi('post', '/api/device/meows', { webUser: user, body: { provider: 'VSVIP' } });
    assert.equal(data.ok, true);
    assert.equal(data.account, 'ug@b.c');
    assert.equal(autoCalls, 0);
});

test('/api/device/redeem: trả email|mật khẩu đầy đủ và cập nhật đơn hiển thị tài khoản', async () => {
    const created = await tokenRedeem.createTokenRecord({
        provider: 'vm', account: '', purchaseId: 'purchase-redeem-test', userId: user.id,
    });
    // Giống luồng /api/shop/buy: đơn token lưu token chưa dùng.
    const purchase = await db.createPurchase({
        id: 'purchase-redeem-test',
        web_user_id: user.id,
        item_id: 'token-vm',
        item_name: 'VMOS token',
        quantity: 1,
        unit_price: 60,
        total_price: 60,
        accounts: created.token,
    });
    services.getCloudStatus = async () => ({
        vmos: { hasMachine: true }, vsphone: { hasMachine: true }, ugphone: { hasMachine: true },
    });
    services.regVmosAccount = async () => ({
        ok: true, account: 'vm@test.vn', password: 'Secret123',
        copyText: 'vm@test.vn|Secret123', message: 'ok',
    });
    const data = await web.invokeApi('post', '/api/device/redeem', { webUser: user, body: { token: created.token } });
    assert.equal(data.ok, true);
    assert.equal(data.account, 'vm@test.vn|Secret123');
    assert.equal(data.password, 'Secret123');
    assert.equal(data.copyText, 'vm@test.vn|Secret123');

    // Đơn mua token được cập nhật: thay token bằng tài khoản đã giao.
    const purchases = await db.getPurchasesByUser(user.id, 10);
    const updated = purchases.find(p => String(p.id) === String(purchase.id));
    assert.equal(updated.accounts, 'vm@test.vn|Secret123');

    // Token đã dùng: lần sau phải 409, không giao lại.
    await assert.rejects(
        () => web.invokeApi('post', '/api/device/redeem', { webUser: user, body: { token: created.token } }),
        (error) => error.status === 409,
    );
});

test('/api/device/buycloud: trả copyText email|password và lưu account vào đơn', async () => {
    const originalBuyHanami = services.buyHanami;
    services.buyHanami = async () => ({ ok: true, account: 'cloud@test.vn', message: 'Đã mua máy' });
    try {
        const data = await web.invokeApi('post', '/api/device/buycloud', {
            webUser: user,
            body: { provider: 'VM', backend: 'hanami', inputData: 'cloud@test.vn|SecretPass', server: '' },
        });
        assert.equal(data.ok, true);
        assert.equal(data.copyText, 'cloud@test.vn|SecretPass');
        assert.equal(data.account, 'cloud@test.vn');
        assert.equal(data.password, 'SecretPass');

        // Đơn lưu account đầy đủ, không phải message provider.
        const purchases = await db.getPurchasesByUser(user.id, 100);
        const bought = purchases.find(p => String(p.accounts || '') === 'cloud@test.vn|SecretPass');
        assert.ok(bought, 'phải có đơn lưu account đầy đủ');
        assert.equal(bought.accounts, 'cloud@test.vn|SecretPass');
    } finally {
        services.buyHanami = originalBuyHanami;
    }
});
