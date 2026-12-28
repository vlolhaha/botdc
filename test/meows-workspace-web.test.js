'use strict';
/**
 * QA end-to-end luồng mua Google Workspace qua HTTP:
 * admin dán đúng `Cookie: ...` -> user bấm mua không chọn subType ->
 * POST /api/buy/24 đúng Workspace + GET /api/history-order-accounts/<id> -> .data[].account_info.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `meows-workspace-web-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.ADMIN_DISCORD_ID = '900000000000000002';
delete process.env.MEOWS_SHOP_SUBTYPE;
delete process.env.MEOWS_SHOP_API_BASE;
delete process.env.MEOWS_API_PROXY;
delete process.env.MEOWS_STATUS_PROXY;

const express = require('express');
const web = require('../web');
const db = require('../database');
const meowsShop = require('../meows-shop');
const { sha256 } = require('../utils');

let server = null;
let baseUrl = '';
const realFetch = global.fetch;
const httpFetch = (...args) => realFetch(...args);

after(async () => {
    global.fetch = realFetch;
    if (server) await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

async function startServer() {
    if (server) return baseUrl;
    const app = express();
    app.use(web.router);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    return baseUrl;
}

async function makeUser(discordId = null) {
    const id = `ws-user-${crypto.randomBytes(4).toString('hex')}`;
    await db.createWebUser({
        id,
        username: id,
        password_hash: 'x',
        link_token: crypto.randomBytes(32).toString('hex'),
        discord_id: discordId,
    });
    const raw = crypto.randomBytes(32).toString('hex');
    await db.createWebSession(sha256(raw), id, new Date(Date.now() + 3600 * 1000).toISOString());
    return { id, cookie: `asynctas_session=${raw}` };
}

async function request(method, routePath, cookie, body) {
    const res = await httpFetch(baseUrl + routePath, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* giữ null */ }
    return { status: res.status, data };
}

test('HTTP /api/shop/buy mua đúng Google Workspace với Cookie đầy đủ', async () => {
    await startServer();
    const admin = await makeUser('900000000000000002');
    const buyer = await makeUser();
    await db.createShopItem({
        id: meowsShop.ITEM_ID,
        name: meowsShop.ITEM_NAME,
        price: 300,
        stock: 10,
        active: true,
    });
    await db.updateCoins(`web_${buyer.id}`, 1000);

    const rawCookie = 'Cookie: a=1; .COOKIESECURITY=tok; cf_clearance=xyz';
    const cookieSet = await request('POST', '/api/admin/meows/cookie', admin.cookie, { cookie: rawCookie });
    assert.equal(cookieSet.status, 200);
    assert.equal(cookieSet.data.cookie, 'a=1; .COOKIESECURITY=tok; cf_clearance=xyz');

    const calls = [];
    const expectedCookie = 'a=1; .COOKIESECURITY=tok; cf_clearance=xyz';
    global.fetch = async (url, options = {}) => {
        const target = String(url);
        calls.push({ url: target, options });
        if (target === 'https://meows.vn/api/accounts') {
            return {
                ok: true, status: 200,
                text: async () => JSON.stringify([
                    { group_id: 24, group_name: 'Gmail', service_name: 'Gmail thường', count: 50, price: 100 },
                    { group_id: 24, group_name: 'Gmail', service_name: meowsShop.WORKSPACE_SUBTYPE, count: 4, price: 3000 },
                ]),
            };
        }
        if (target === 'https://meows.vn/api/buy/24') {
            return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, orderId: 'WS-HTTP-1' }) };
        }
        if (target === 'https://meows.vn/api/history-order-accounts/WS-HTTP-1') {
            return {
                ok: true, status: 200,
                text: async () => JSON.stringify({
                    success: true,
                    data: [{ order_id: 'WS-HTTP-1', account_info: 'ws.http@domain.com|Pass123!' }],
                }),
            };
        }
        return { ok: false, status: 404, text: async () => '{}' };
    };

    const bought = await request('POST', '/api/shop/buy', buyer.cookie, { itemId: meowsShop.ITEM_ID, quantity: 1 });
    assert.equal(bought.status, 200, JSON.stringify(bought.data));
    assert.equal(bought.data.subType, meowsShop.WORKSPACE_SUBTYPE);
    assert.equal(bought.data.pending, false);
    assert.deepEqual(bought.data.accounts, ['ws.http@domain.com|Pass123!']);

    const buyCalls = calls.filter(c => c.url === 'https://meows.vn/api/buy/24');
    const historyCalls = calls.filter(c => c.url === 'https://meows.vn/api/history-order-accounts/WS-HTTP-1');
    assert.equal(buyCalls.length, 1, 'chỉ gọi /api/buy/24 đúng 1 lần');
    assert.ok(historyCalls.length >= 1);
    const buyCall = buyCalls[0];
    const historyCall = historyCalls[0];
    assert.equal(buyCall.options.method, 'POST');
    assert.equal(historyCall.options.method, 'GET');
    assert.equal(buyCall.options.headers.Cookie, expectedCookie);
    assert.equal(historyCall.options.headers.Cookie, expectedCookie);
    assert.deepEqual(JSON.parse(buyCall.options.body), {
        quantity: 1,
        subType: 'Gmail Domain 🔥 live random 10 min - 24h 🔥Trùng dv🔥',
    });
    assert.equal(calls.filter(c => /r\.jina\.ai|www\.meows\.vn/.test(c.url)).length, 0);

    const purchases = await db.getPurchasesByUser(buyer.id, 10);
    assert.equal(purchases.length, 1);
    assert.equal(purchases[0].accounts, 'ws.http@domain.com|Pass123!');
    assert.equal(purchases[0].api_order_id, 'WS-HTTP-1');
});
