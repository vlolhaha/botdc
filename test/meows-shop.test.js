'use strict';
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm: database.js đọc LOCAL_DB_FILE lúc require, không ghi vào data/local-db.json.
const TMP_DB = path.join(os.tmpdir(), `meows-shop-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
delete process.env.MEOWS_SHOP_SUBTYPE;

const db = require('../database');
const meows = require('../meows-shop');
const services = require('../services');

const realFetch = global.fetch;

after(() => {
    global.fetch = realFetch;
    delete process.env.MEOWS_SHOP_SUBTYPE;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

beforeEach(async () => {
    await db.setKv('meows_cookie', '');
});

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
}

/** Mock fetch toàn cục; handler(url, options) trả { body, status }. */
function mockFetch(handler) {
    const calls = [];
    global.fetch = async (url, options = {}) => {
        calls.push({ url: String(url), options });
        const result = await handler(String(url), options, calls.length);
        return jsonResponse((result && result.body) || {}, (result && result.status) || 200);
    };
    return calls;
}

// group_id 24 = Gmail; có 1 dòng group khác để chắc chắn bị lọc.
const ACCOUNTS = [
    {
        group_id: 24, group_name: 'Gmail', service_name: 'Gmail thường',
        count: 5, price: 1000, note: 'loại rẻ', time_upload: '2026-01-01',
        api_account_id: 'a1', api_product_id: '101', product_id: '1',
    },
    {
        group_id: 24, group_name: 'Gmail', service_name: 'Gmail Domain live 1h-2h✔️có hộp thư/box/gmail✔️',
        count: 2, price: 3000, note: 'domain', time_upload: '2026-01-02',
        api_account_id: 'a2', api_product_id: '102', product_id: '2',
    },
    { group_id: 7, group_name: 'Khác', service_name: 'Không phải Gmail', count: 99, price: 1 },
];

const INFO = { subTypes: meows.parseAccounts(ACCOUNTS) };
const ITEM = { id: meows.ITEM_ID, name: 'Gmail Domain live 1h-2h (có hộp thư/box)' };

test('parseAccounts: lọc group_id 24 và map count/price sang stock/price', () => {
    const rows = meows.parseAccounts(ACCOUNTS);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(r => r.serviceName), [
        'Gmail thường',
        'Gmail Domain live 1h-2h✔️có hộp thư/box/gmail✔️',
    ]);
    assert.equal(rows[0].stock, 5);
    assert.equal(rows[0].price, 1000);
    assert.equal(rows[1].stock, 2);
    assert.equal(rows[1].price, 3000);
    assert.equal(rows[0].apiProductId, '101');
    assert.equal(meows.totalStock(rows), 7);
    // Hỗ trợ envelope { data: [...] } giống các endpoint Meows khác.
    assert.equal(meows.parseAccounts({ data: ACCOUNTS }).length, 2);
});

test('getProductInfo: gọi /api/accounts (không cần cookie) và cache tồn kho', async () => {
    const calls = mockFetch(url => url.includes('/api/accounts') ? { body: ACCOUNTS } : { body: {}, status: 404 });
    const info = await meows.getProductInfo(true);
    assert.equal(info.groupId, 24);
    assert.equal(info.stock, 7);
    assert.equal(info.subTypes.length, 2);
    assert.equal(calls.filter(c => c.url.includes('/api/accounts')).length, 1);
    assert.equal(calls[0].options.headers.Cookie, undefined);
});

test('resolveSubType: requested > tên mặt hàng cũ > rẻ nhất còn hàng', () => {
    assert.equal(meows.resolveSubType(INFO, 'Gmail thường').serviceName, 'Gmail thường');
    assert.equal(
        meows.resolveSubType(INFO, '', { itemName: ITEM.name }).serviceName,
        'Gmail Domain live 1h-2h✔️có hộp thư/box/gmail✔️',
    );
    assert.equal(
        meows.resolveSubType(INFO, '', { itemName: 'Tên không khớp' }).serviceName,
        'Gmail thường', // giá 1000 < 3000
    );
    assert.throws(() => meows.resolveSubType(INFO, 'Không tồn tại'), /Không có loại Gmail/);
    assert.throws(
        () => meows.resolveSubType({ subTypes: [{ serviceName: 'Hết hàng', stock: 0, price: 1 }] }, 'Hết hàng'),
        /đã hết hàng/,
    );
});

test('resolveSubType: MEOWS_SHOP_SUBTYPE ép loại mặc định', () => {
    process.env.MEOWS_SHOP_SUBTYPE = 'Gmail thường';
    try {
        assert.equal(
            meows.resolveSubType(INFO, '', { itemName: ITEM.name }).serviceName,
            'Gmail thường',
        );
    } finally {
        delete process.env.MEOWS_SHOP_SUBTYPE;
    }
});

test('startPurchase: POST /api/buy/24 đúng body, history lưu account_info vào purchase', async () => {
    await db.setKv('meows_cookie', '.COOKIESECURITY=abc');
    const calls = mockFetch(url => {
        if (url.endsWith('/api/buy/24')) {
            return {
                body: {
                    success: true, message: 'Mua thành công', orderId: 'OD100', quantity: 1,
                    totalPrice: 1000, pricePerAccount: 1000, coinAfter: 9,
                    service_name: 'Gmail thường', apiTransId: 't1', purchaseSource: 'web',
                },
            };
        }
        if (url.includes('/api/history-order-accounts/OD100')) {
            return {
                body: {
                    success: true,
                    data: [{ order_id: 'OD100', account_info: 'a@example.com|pass1', time_buy: 'x', name_cloud: 'gmail' }],
                },
            };
        }
        return { body: {}, status: 404 };
    });

    const result = await meows.startPurchase({
        item: ITEM, quantity: 1, user: { id: 'u1', username: 'buyer' },
        total: 300, unitPrice: 300, serviceName: 'Gmail thường',
        subTypes: INFO.subTypes, timeoutMs: 0, intervalMs: 100,
    });

    assert.equal(result.pending, false);
    assert.equal(result.orderId, 'OD100');
    assert.equal(result.subType, 'Gmail thường');

    const buyCall = calls.find(c => c.url.endsWith('/api/buy/24'));
    assert.deepEqual(JSON.parse(buyCall.options.body), { quantity: 1, subType: 'Gmail thường' });
    assert.equal(buyCall.options.method, 'POST');
    assert.equal(buyCall.options.headers.Cookie, '.COOKIESECURITY=abc');
    assert.equal(buyCall.options.headers.Referer, 'https://meows.vn/client/account');
    assert.equal(buyCall.options.headers['Content-Type'], 'application/json');

    const historyCall = calls.find(c => c.url.includes('/api/history-order-accounts/OD100'));
    assert.equal(historyCall.options.headers.Referer, 'https://meows.vn/client/history/order/OD100');

    const rows = await db.getPurchasesByUser('u1', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accounts, 'a@example.com|pass1');
    assert.equal(rows[0].api_order_id, 'OD100');
});

test('startPurchase/refreshOrder: history rỗng thì pending, có account thì done', async () => {
    await db.setKv('meows_cookie', '.COOKIESECURITY=abc');
    let delivered = false;
    mockFetch(url => {
        if (url.endsWith('/api/buy/24')) return { body: { success: true, orderId: 'OD200', service_name: 'Gmail thường' } };
        if (url.includes('/api/history-order-accounts/OD200')) {
            return { body: { success: true, data: delivered ? [{ account_info: 'b@example.com|pass2' }] : [] } };
        }
        return { body: {}, status: 404 };
    });

    const result = await meows.startPurchase({
        item: ITEM, quantity: 1, user: { id: 'u2' },
        total: 300, unitPrice: 300, serviceName: 'Gmail thường',
        subTypes: INFO.subTypes, timeoutMs: 0, intervalMs: 100,
    });
    assert.equal(result.pending, true);
    assert.equal(result.record.status, 'pending');
    let rows = await db.getPurchasesByUser('u2', 10);
    assert.equal(rows[0].accounts, '');
    assert.equal(rows[0].api_order_id, 'OD200');

    delivered = true;
    const record = await meows.refreshOrder('OD200');
    assert.equal(record.status, 'done');
    assert.deepEqual(record.accounts, ['b@example.com|pass2']);
    rows = await db.getPurchasesByUser('u2', 10);
    assert.equal(rows[0].accounts, 'b@example.com|pass2');
});

test('startPurchase: thiếu cookie Meows thì báo lỗi trước khi gọi mua', async () => {
    let called = false;
    mockFetch(() => { called = true; return { body: {} }; });
    await assert.rejects(
        () => meows.startPurchase({
            item: ITEM, quantity: 1, user: { id: 'u3' },
            total: 300, unitPrice: 300, serviceName: 'Gmail thường', subTypes: INFO.subTypes,
        }),
        /cookie dịch vụ/,
    );
    assert.equal(called, false);
});

test('startPurchase: HTTP 401/403 báo cookie hết hạn', async () => {
    await db.setKv('meows_cookie', '.COOKIESECURITY=abc');
    mockFetch(() => ({ body: { message: 'unauthorized' }, status: 401 }));
    await assert.rejects(
        () => meows.startPurchase({
            item: ITEM, quantity: 1, user: { id: 'u4' },
            total: 300, unitPrice: 300, serviceName: 'Gmail thường', subTypes: INFO.subTypes,
        }),
        /Cookie dịch vụ hết hạn hoặc bị chặn \(HTTP 401\)/,
    );
});

test('startPurchase: success:false từ API mua thì throw để caller hoàn coin', async () => {
    await db.setKv('meows_cookie', '.COOKIESECURITY=abc');
    mockFetch(() => ({ body: { success: false, message: 'Hết hàng' } }));
    await assert.rejects(
        () => meows.startPurchase({
            item: ITEM, quantity: 1, user: { id: 'u5' },
            total: 300, unitPrice: 300, serviceName: 'Gmail thường', subTypes: INFO.subTypes,
        }),
        /Hết hàng/,
    );
});

test('startPurchase: subType không tồn tại thì không gọi API mua', async () => {
    await db.setKv('meows_cookie', '.COOKIESECURITY=abc');
    let called = false;
    mockFetch(() => { called = true; return { body: {} }; });
    await assert.rejects(
        () => meows.startPurchase({
            item: ITEM, quantity: 1, user: { id: 'u6' },
            total: 300, unitPrice: 300, serviceName: 'Không tồn tại', subTypes: INFO.subTypes,
        }),
        /Không có loại Gmail/,
    );
    assert.equal(called, false);
});

test('normalizeMeowsCookie: giữ nguyên toàn bộ header Cookie, tương thích token đơn lẻ', () => {
    const full = 'Cookie: .COOKIESECURITY=tok123; session=sess456; cf_clearance=cf789';
    assert.equal(
        services.normalizeMeowsCookie(full),
        '.COOKIESECURITY=tok123; session=sess456; cf_clearance=cf789',
    );
    assert.equal(services.normalizeMeowsCookie('.COOKIESECURITY=tok123'), '.COOKIESECURITY=tok123');
    assert.equal(services.normalizeMeowsCookie('tok123'), '.COOKIESECURITY=tok123');
    assert.equal(services.normalizeMeowsCookie('Cookie: tok123'), '.COOKIESECURITY=tok123');
    assert.equal(services.normalizeMeowsCookie('  '), '');
});

test('resolveSubType: mặc định chọn Google Workspace (Gmail Domain 10 min - 24h) thay vì loại rẻ nhất', () => {
    const subTypes = [
        { serviceName: 'Gmail thường', stock: 99, price: 100 },
        { serviceName: meows.WORKSPACE_SUBTYPE, stock: 3, price: 3000 },
    ];
    assert.equal(meows.resolveSubType({ subTypes }, '').serviceName, meows.WORKSPACE_SUBTYPE);
    // Hết hàng thì mới rơi về loại còn hàng rẻ nhất.
    subTypes[1].stock = 0;
    assert.equal(meows.resolveSubType({ subTypes }, '').serviceName, 'Gmail thường');
});

test('startPurchase: đúng curl AUTH Cookie + POST /api/buy/24 Workspace + history .data[].account_info', async () => {
    const rawCookie = 'a=1; .COOKIESECURITY=tok; cf_clearance=xyz';
    await db.setKv('meows_cookie', rawCookie);
    const calls = mockFetch(url => {
        if (url === 'https://meows.vn/api/buy/24') {
            return { body: { orderId: 'WS-ORD-1', success: true } };
        }
        if (url === 'https://meows.vn/api/history-order-accounts/WS-ORD-1') {
            return {
                body: {
                    success: true,
                    data: [{ order_id: 'WS-ORD-1', account_info: 'workspace.user@domain.com|Pass123!' }],
                },
            };
        }
        return { body: {}, status: 404 };
    });

    const subTypes = [
        { serviceName: 'Gmail thường', stock: 50, price: 100 },
        { serviceName: meows.WORKSPACE_SUBTYPE, stock: 4, price: 3000 },
    ];
    const result = await meows.startPurchase({
        item: ITEM, quantity: 1, user: { id: 'u-ws', username: 'ws' },
        total: 300, unitPrice: 300, subTypes, itemName: ITEM.name,
        timeoutMs: 0, intervalMs: 100,
    });
    assert.equal(result.pending, false);
    assert.equal(result.orderId, 'WS-ORD-1');
    assert.deepEqual(result.accounts, ['workspace.user@domain.com|Pass123!']);

    const buyCall = calls.find(c => c.url === 'https://meows.vn/api/buy/24');
    assert.ok(buyCall, 'phải gọi đúng POST https://meows.vn/api/buy/24');
    assert.equal(buyCall.options.method, 'POST');
    assert.equal(buyCall.options.headers['Content-Type'], 'application/json');
    assert.equal(buyCall.options.headers.Cookie, rawCookie);
    assert.deepEqual(JSON.parse(buyCall.options.body), {
        quantity: 1,
        subType: meows.WORKSPACE_SUBTYPE,
    });
    const historyCall = calls.find(c => c.url === 'https://meows.vn/api/history-order-accounts/WS-ORD-1');
    assert.ok(historyCall, 'phải gọi GET /api/history-order-accounts/<orderId>');
    assert.equal(historyCall.options.headers.Cookie, rawCookie);
    assert.equal(calls.filter(c => /r\.jina\.ai|www\.meows\.vn/.test(c.url)).length, 0);

    const rows = await db.getPurchasesByUser('u-ws', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accounts, 'workspace.user@domain.com|Pass123!');
    assert.equal(rows[0].api_order_id, 'WS-ORD-1');
});
