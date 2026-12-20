const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `cm-router-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const router = require('../cloud-manager/router');
const services = require('../services');
const Trial = require('../cloud-manager/trial');
const { apiTrial, pendingTrials, trialHistory, pruneTrialHistoryMap, reset } = router._test;

const cookie = { 'UGPHONE-Token': 'tok-1', 'UGPHONE-ID': 'ug-1', 'UGPHONE-PUBLICKEY': 'pk-1' };
const originals = {
    getMeowsCookie: services.getMeowsCookie,
    buyMeowsUgTrial: services.buyMeowsUgTrial,
    pollDevices: Trial.pollDevices,
};
let buys = 0;

function fakeRes() {
    const out = [];
    return { out, json(value) { out.push(value); return value; } };
}

function reqFor(body = {}) {
    return { body: { cookie, clientId: 'row-1', ...body }, ip: '203.0.113.9' };
}

beforeEach(() => {
    reset();
    buys = 0;
    services.getMeowsCookie = async () => 'meows-session=1';
    services.buyMeowsUgTrial = async () => {
        buys += 1;
        const n = buys;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { orderId: `CA${n}`, network: 'SG', message: 'ok', source: 'test' };
    };
    Trial.pollDevices = async ({ orderId }) => ({
        ok: false, pending: true, orderId, devices: [], attempts: 1, lastError: '',
    });
});

after(() => {
    services.getMeowsCookie = originals.getMeowsCookie;
    services.buyMeowsUgTrial = originals.buyMeowsUgTrial;
    Trial.pollDevices = originals.pollDevices;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('2 request đồng thời cùng IP chỉ mua trial 1 lần', async () => {
    const first = fakeRes();
    const second = fakeRes();
    await Promise.all([apiTrial(reqFor(), first), apiTrial(reqFor(), second)]);
    assert.equal(buys, 1);
    const responses = [...first.out, ...second.out];
    assert.ok(responses.some((r) => /Chờ vài giây/.test(String(r.error || ''))), 'request thứ 2 phải bị cooldown');
});

test('đã có đơn chờ máy cho cùng cookie thì không mua thêm', async () => {
    pendingTrials.set('tok-1', {
        orderId: 'CA9', cookie, createdAt: Date.now(), expiresAt: Date.now() + 60000,
        attempts: 1, nextCheckAt: Date.now(), lastError: '',
    });
    const res = fakeRes();
    await apiTrial(reqFor(), res);
    assert.equal(buys, 0);
    assert.equal(res.out[0].pending, true);
    assert.equal(res.out[0].orderId, 'CA9');
    assert.match(String(res.out[0].error), /Không mua thêm/);
});

test('cookie thiếu public key bị chặn trước khi gọi provider', async () => {
    const res = fakeRes();
    await apiTrial(reqFor({ cookie: { 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i' } }), res);
    assert.equal(buys, 0);
    assert.match(String(res.out[0].error), /UGPHONE-PUBLICKEY/);
});

test('pruneTrialHistoryMap: dọn IP hết hạn và cap số entry', () => {
    const now = Date.now();
    trialHistory.set('old-ip', [now - 11 * 60 * 1000]);
    for (let i = 0; i < 600; i += 1) trialHistory.set(`ip-${i}`, [now]);
    pruneTrialHistoryMap(now, 500);
    assert.equal(trialHistory.has('old-ip'), false);
    assert.equal(trialHistory.size, 500);
});
