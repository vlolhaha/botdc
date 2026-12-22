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

const originals = { takeAccount: autobuy.takeAccount, buyMeows: services.buyMeows };
const user = { id: 'device-route-user', username: 'DeviceRouteUser' };
const key = `web_${user.id}`;

after(() => {
    autobuy.takeAccount = originals.takeAccount;
    services.buyMeows = originals.buyMeows;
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
