const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `buycloud-share-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const services = require('../services');
const autobuy = require('../autobuy');

const originals = { buyHanami: services.buyHanami, share: autobuy.share, claim: autobuy.claim };
const user = { id: 'share-user', username: 'ShareUser' };
const key = `web_${user.id}`;
let shareCalls = [];

after(() => {
    services.buyHanami = originals.buyHanami;
    autobuy.share = originals.share;
    autobuy.claim = originals.claim;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

beforeEach(async () => {
    shareCalls = [];
    const current = await db.getCoins(key);
    await db.updateCoins(key, 100 - current);
    services.buyHanami = async () => ({ ok: true, message: 'Máy đã tạo' });
    autobuy.claim = async (payload) => ({ ok: true, provider: payload.provider, message: `${payload.provider} claim ok`, copyText: payload.account });
    autobuy.share = async (payload) => {
        shareCalls.push(payload);
        return { ok: true, status: 200, provider: payload.provider, service: 'VSPhone', shareHours: payload.shareHours, link: 'https://share.example/abc', message: 'ok' };
    };
});

function buy(body = {}) {
    return web.invokeApi('post', '/api/device/buycloud', {
        webUser: user,
        body: { provider: 'VM', backend: 'hanami', inputData: 'a@b.c|pass', ...body },
    });
}

test('Hanami + share BẬT: mua thành công, share 12h, trả link, chỉ trừ xu 1 lần', async () => {
    const data = await buy({ share: true, shareHours: 12 });
    assert.equal(data.ok, true);
    assert.equal(data.backend, 'hanami');
    assert.equal(data.share.ok, true);
    assert.equal(data.share.link, 'https://share.example/abc');
    assert.deepEqual(shareCalls, [{ provider: 'vm', account: 'a@b.c|pass', shareHours: 12 }]);
    assert.equal(await db.getCoins(key), 90);
});

test('Hanami + share TẮT: không gọi AutoBuy share', async () => {
    const data = await buy({ share: false });
    assert.equal(data.ok, true);
    assert.equal(data.share, null);
    assert.equal(shareCalls.length, 0);
    assert.equal(await db.getCoins(key), 90);
});

test('Share lỗi 502: máy vẫn mua thành công, giữ status + warning, vẫn trừ xu', async () => {
    autobuy.share = async () => ({ ok: false, status: 502, message: 'AutoBuy: cổng provider trả lỗi 502 (bad gateway). Thử lại sau.' });
    const data = await buy({ share: true });
    assert.equal(data.ok, true);
    assert.equal(data.share.ok, false);
    assert.equal(data.share.status, 502);
    assert.match(data.share.message, /502/);
    assert.equal(await db.getCoins(key), 90);
});

test('CirroPlay (AutoBuy) + share BẬT: claim xong vẫn lấy link share 12h, chỉ trừ xu 1 lần', async () => {
    const data = await buy({ provider: 'CP', backend: 'autobuy', inputData: 'c@d.e|pass', share: true, shareHours: 12 });
    assert.equal(data.ok, true);
    assert.equal(data.backend, 'autobuy');
    assert.equal(data.provider, 'CirroPlay');
    assert.equal(data.share.ok, true);
    assert.equal(data.share.link, 'https://share.example/abc');
    assert.deepEqual(shareCalls, [{ provider: 'cp', account: 'c@d.e|pass', shareHours: 12 }]);
    assert.equal(await db.getCoins(key), 90);
});

test('Provider UG: mua qua Hanami, bỏ qua share (chỉ VM/VS/CirroPlay)', async () => {
    const data = await buy({ provider: 'UG', backend: 'hanami', server: 'SG', inputData: '{"UGPHONE-Token":"t"}', share: true });
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'UGPhone');
    assert.equal(data.backend, 'hanami');
    assert.equal(data.share.skipped, true);
    assert.equal(shareCalls.length, 0);
});

test('/api/device/share: retry không trừ xu, trả link', async () => {
    const before = await db.getCoins(key);
    const data = await web.invokeApi('post', '/api/device/share', {
        webUser: user,
        body: { provider: 'VS', account: 'a@b.c|pass', shareHours: 12 },
    });
    assert.equal(data.ok, true);
    assert.equal(data.link, 'https://share.example/abc');
    assert.deepEqual(shareCalls, [{ provider: 'vs', account: 'a@b.c|pass', shareHours: 12 }]);
    assert.equal(await db.getCoins(key), before);
});

test('/api/device/share: provider ngoài VM/VS bị chặn 400', async () => {
    await assert.rejects(
        () => web.invokeApi('post', '/api/device/share', { webUser: user, body: { provider: 'UG', account: 'x|y' } }),
        (error) => error.status === 400 && /VM\/VS/.test(error.message),
    );
    assert.equal(shareCalls.length, 0);
});
