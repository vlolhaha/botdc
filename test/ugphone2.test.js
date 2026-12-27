const { test, after, before } = require('node:test');
// Test mua UG qua Meows: bật lại cờ tạm ẩn để test luồng mua.
process.env.MEOWS_UG_PAUSED = '0';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `ugphone2-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const services = require('../services');
const economy = require('../economy');

const originalBuyMeows = services.buyMeows;
const user = { id: 'ug2-user', username: 'Ug2User' };
const key = `web_${user.id}`;

before(async () => { await db.setKv('meows_cookie', 'session=1'); });

after(() => {
    services.buyMeows = originalBuyMeows;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

async function setCoins(n) {
    const current = await db.getCoins(key);
    await db.updateCoins(key, n - current);
}

test('UGPhone 2: mapping provider, giá 300 và body ugphone_2', () => {
    assert.equal(services.MEOWS_NAMES.UG2, 'UGPhone 2');
    assert.equal(services.MEOWS_COSTS.UG2, 300);
    assert.equal(economy.DEFAULTS.deviceCosts.UG2, 300);
    assert.equal(services.MEOWS_BUY_CONFIG.UG2.url, 'https://meows.vn/api/ugphone/redeem/buy');
    assert.deepEqual(services.MEOWS_BUY_CONFIG.UG2.body, { provider: 'ugphone_2' });
});

test('buyMeows(UG2): parse response Local Storage như UGPhone', async () => {
    const localstorage = JSON.stringify({ 'UGPHONE-ID': '123', 'UGPHONE-Token': 'abc', 'UGPHONE-PUBLICKEY': 'pk' });
    const request = async (url, options) => {
        assert.equal(url, 'https://meows.vn/api/ugphone/redeem/buy');
        assert.deepEqual(JSON.parse(options.body), { provider: 'ugphone_2' });
        return {
            ok: true, status: 200, source: 'test', failures: [],
            raw: JSON.stringify({ message: 'ok', data: { 'nội dung chính': localstorage } }),
        };
    };
    const result = await services.buyMeows('UG2', { request });
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'ugphone');
    assert.equal(result.userId, '123');
    assert.equal(result.token, 'abc');
    assert.match(result.copyText, /UGPHONE-Token/);
});

test('buyMeows(UG2): provider báo lỗi thì throw, không trả ok', async () => {
    const request = async () => ({
        ok: false, status: 200, source: 'test', failures: [],
        raw: JSON.stringify({ code: 500, success: false, message: 'Hết máy' }),
    });
    await assert.rejects(() => services.buyMeows('UG2', { request }), /Hết máy/);
});

test('mua UGPhone 2 lỗi: không trừ xu', async () => {
    await setCoins(1000);
    services.buyMeows = async () => { throw new Error('Hết máy'); };
    await assert.rejects(
        () => web.invokeApi('post', '/api/device/meows', { webUser: user, body: { provider: 'UG2' } }),
        (error) => /hết hàng/i.test(error.message),
    );
    assert.equal(await db.getCoins(key), 1000);
});

test('mua UGPhone 2 thành công: trừ đúng 300 xu', async () => {
    await setCoins(1000);
    services.buyMeows = async () => ({
        ok: true, kind: 'ugphone', account: '123', password: 'abc', userId: '123', token: 'abc',
        copyText: '{"UGPHONE-ID":"123"}', fields: [], details: {}, message: 'ok',
    });
    const data = await web.invokeApi('post', '/api/device/meows', { webUser: user, body: { provider: 'UG2' } });
    assert.equal(data.ok, true);
    assert.equal(data.cost, 300);
    assert.equal(await db.getCoins(key), 700);
});
