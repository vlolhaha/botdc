'use strict';
// Test mua UG qua Meows: bật lại cờ tạm ẩn để test luồng mua.
process.env.MEOWS_UG_PAUSED = '0';
/**
 * Meows 401/429: cookie hết hạn phải báo rõ, 429 cooldown phải tự chờ rồi gửi lại.
 */
const { test, after, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `meows-cooldown-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const services = require('../services');
const meowsShop = require('../meows-shop');

const realFetch = global.fetch;

before(async () => {
    await db.setKv('meows_cookie', '.COOKIESECURITY=test-token');
});

beforeEach(() => {
    if (typeof services.resetMeowsBuyCooldown === 'function') services.resetMeowsBuyCooldown();
});

after(() => {
    global.fetch = realFetch;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('buyMeows: 429 cooldown chờ waitSeconds rồi gửi lại, lần 2 thành công', async () => {
    const delays = [];
    let calls = 0;
    const request = async () => {
        calls += 1;
        if (calls === 1) {
            return {
                ok: false, status: 429, source: 'direct', failures: [],
                raw: JSON.stringify({
                    success: false, cooldown: true, waitSeconds: 3,
                    error: 'Thao tác quá nhanh, vui lòng chờ 3 giây rồi thử lại.',
                }),
            };
        }
        const localstorage = JSON.stringify({ 'UGPHONE-ID': '123', 'UGPHONE-Token': 'abc' });
        return {
            ok: true, status: 200, source: 'direct', failures: [],
            raw: JSON.stringify({ message: 'ok', data: { 'nội dung chính': localstorage } }),
        };
    };
    const result = await services.buyMeows('UG2', {
        request,
        sleep: async (ms) => { delays.push(ms); },
    });
    assert.equal(calls, 2);
    assert.deepEqual(delays, [3000]);
    assert.equal(result.ok, true);
    assert.equal(result.userId, '123');
});

test('buyMeows: 401 AUTH_REQUIRED báo rõ cookie hết hạn và được expose', async () => {
    const request = async () => ({
        ok: false, status: 401, source: 'direct', failures: ['worker: fetch failed'],
        raw: JSON.stringify({ error: 'Unauthorized: Token không hợp lệ!', errorCode: 'AUTH_REQUIRED' }),
    });
    await assert.rejects(
        () => services.buyMeows('UG2', { request }),
        (error) => {
            assert.equal(error.expose, true);
            assert.match(error.message, /Cookie Meows không hợp lệ hoặc đã hết hạn \(HTTP 401\)/);
            assert.match(error.message, /AUTH_REQUIRED|Token không hợp lệ/);
            return true;
        },
    );
});

test('withStockMessage: giữ nguyên lỗi expose, lỗi thường vẫn che thành hết hàng', async () => {
    const exposed = new Error('Cookie Meows không hợp lệ hoặc đã hết hạn (HTTP 401).');
    exposed.expose = true;
    await assert.rejects(() => services.withStockMessage(async () => { throw exposed; }),
        /Cookie Meows không hợp lệ/);
    await assert.rejects(() => services.withStockMessage(async () => { throw new Error('raw provider error'); }),
        /Kho đang hết hàng/);
});

test('buyMeows: botBlocked 429 (khoá chống spam) thì không gọi lại Meows trong thời gian khoá', async () => {
    let calls = 0;
    const request = async () => {
        calls += 1;
        return {
            ok: false, status: 429, source: 'direct', failures: [],
            raw: JSON.stringify({
                success: false, botBlocked: true, cooldown: false, waitSeconds: 600,
                error: 'Phát hiện spam/auto mua quá nhanh. Tạm khóa quyền nhận máy trong 10 phút.',
            }),
        };
    };
    await assert.rejects(() => services.buyMeows('UG2', { request }), /tạm khoá|giới hạn tần suất/i);
    assert.equal(calls, 1);
    // Lần bấm tiếp theo bị chặn tại local, không gọi thêm Meows.
    await assert.rejects(() => services.buyMeows('UG2', { request }), /tạm khoá mua máy/i);
    assert.equal(calls, 1);
});

test('meows-shop: 429 cooldown chờ rồi gửi lại, mua Gmail vẫn thành công', async () => {
    const delays = [];
    let buyCalls = 0;
    const accounts = [{ group_id: 24, service_name: 'Gmail live', count: 5, price: 10 }];
    global.fetch = async (url, options = {}) => {
        const target = String(url);
        if (target === 'https://meows.vn/api/accounts') {
            return { ok: true, status: 200, text: async () => JSON.stringify({ data: accounts }), headers: new Map() };
        }
        if (target === 'https://meows.vn/api/buy/24') {
            buyCalls += 1;
            if (buyCalls === 1) {
                return {
                    ok: false, status: 429,
                    text: async () => JSON.stringify({
                        success: false, cooldown: true, waitSeconds: 2,
                        error: 'Thao tác quá nhanh, vui lòng chờ 2 giây rồi thử lại.',
                    }),
                    headers: new Map(),
                };
            }
            return { ok: true, status: 200, text: async () => JSON.stringify({ orderId: 'ord-1' }), headers: new Map() };
        }
        const raw = target.includes('/api/history-order-accounts/ord-1')
            ? { data: [{ account_info: 'a@gmail.com|pass123' }] }
            : {};
        return { ok: true, status: 200, text: async () => JSON.stringify(raw), headers: new Map() };
    };
    const started = Date.now();
    const result = await meowsShop.startPurchase({
        item: { id: meowsShop.ITEM_ID, name: meowsShop.ITEM_NAME },
        quantity: 1,
        user: { id: 'u1', username: 'U1' },
        total: 300,
        unitPrice: 300,
        serviceName: 'Gmail live',
        subTypes: [{ serviceName: 'Gmail live', stock: 5, price: 10 }],
        timeoutMs: 1000,
        intervalMs: 100,
    });
    assert.equal(buyCalls, 2);
    assert.equal(result.pending, false);
    assert.deepEqual(result.accounts, ['a@gmail.com|pass123']);
    // Retry phải chờ đúng waitSeconds (2s) như server yêu cầu.
    assert.ok(Date.now() - started >= 1900, 'phải chờ cooldown 2 giây trước khi gửi lại');
});
