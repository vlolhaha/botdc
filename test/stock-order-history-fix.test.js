'use strict';
/**
 * Regressions:
 * 1. Nhập thêm acc phải cập nhật cả `stock` và `line_count`, không để usershop báo "còn 0 acc".
 * 2. Lịch sử đơn hàng phải hiện đơn mua shop hệ thống lẫn User Shop cho cả user và admin.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `stock-order-history-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.ADMIN_DISCORD_ID = 'admin-history-test';
process.env.DISABLE_BOT = '1';
process.env.DISABLE_CLOUD_STATUS_PROBE = '1';

const express = require('express');
const shop = require('../shop');
const db = require('../database');
const store = require('../sql-store');
const storage = require('../sql-store');
const { app: serverApp } = require('../server');

let server = null;
let baseUrl = '';

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

async function startServer() {
    if (server) return baseUrl;
    const app = express();
    app.use(serverApp);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    return baseUrl;
}

function sha256(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

async function authCookie(user) {
    const raw = crypto.randomBytes(20).toString('hex');
    await db.createWebSession(sha256(raw), user.id, new Date(Date.now() + 86400000).toISOString());
    return `asynctas_session=${raw}`;
}

async function getJson(routePath, cookie) {
    const res = await fetch(baseUrl + routePath, { headers: { cookie } });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

test('createStock / addStock luôn trả cả stock và line_count', async () => {
    const created = await shop.createStock('Acc test', 'a|1\nb|2', 'item-sync-1');
    assert.equal(created.stock, 2);
    assert.equal(created.line_count, 2);
    const added = await shop.addStock({ id: 'item-sync-1', stock_content: 'a|1' }, 'c|3');
    assert.equal(added.stock, 2);
    assert.equal(added.line_count, 2);
});

test('reconcileStock tự sửa dòng lệch stock=1 / line_count=0 từ shop_stock.lines', async () => {
    const origUseSql = store.useSql;
    const origGetLines = store.getStockLines;
    const origUpdate = db.updateShopItem;
    let savedPatch = null;
    store.useSql = () => true;
    store.getStockLines = async () => 'acc-new-1\nacc-new-2';
    db.updateShopItem = async (id, patch) => { savedPatch = patch; return { id, ...patch }; };
    try {
        const row = await shop.reconcileStock({ id: 'item-sync-2', stock: 2, line_count: 0 });
        assert.deepEqual(savedPatch, { stock: 2, line_count: 2 });
        assert.equal(row.stock, 2);
        assert.equal(row.line_count, 2);
    } finally {
        store.useSql = origUseSql;
        store.getStockLines = origGetLines;
        db.updateShopItem = origUpdate;
    }
});

test('lịch sử đơn: user thấy cả đơn shop hệ thống + User Shop; admin thấy đủ đơn', async () => {
    await startServer();
    const buyerId = 'buyer-history-test';
    const adminId = 'admin-history-test';
    await db.createWebUser({ id: buyerId, username: 'buyerhist', password_hash: 'x', link_token: 'tok-buyer-hist' });
    await db.createWebUser({ id: adminId, username: 'adminhist', password_hash: 'x', link_token: 'tok-admin-hist', discord_id: process.env.ADMIN_DISCORD_ID });
    const buyerCookie = await authCookie({ id: buyerId });
    const adminCookie = await authCookie({ id: adminId });

    const shopPurchase = await db.createPurchase({
        id: 'pur-shop-1', web_user_id: buyerId, item_id: 'p1', item_name: 'Acc hệ thống',
        quantity: 1, unit_price: 50, total_price: 50, accounts: 'mail1|pass1',
    });
    const marketOrder = await db.createOrder({
        id: 'ord-market-1', buyer_id: buyerId, seller_id: adminId,
        shop_id: 'shop-1', shop_name: 'Shop A', product_id: 'p2', item_name: 'Acc User Shop',
        quantity: 1, total: 100, currency: 'coin', status: 'pending',
        payout_state: 'pending', seller_amount: 90, accounts: 'mail2|pass2',
    });
    await storage.upsertOrder({ ...marketOrder, createdAt: marketOrder.created_at });

    const history = await getJson('/api/orders/history', buyerCookie);
    assert.equal(history.status, 200, JSON.stringify(history.data));
    const ids = history.data.orders.map(o => o.id);
    assert.ok(ids.includes(shopPurchase.id), 'phải có đơn shop hệ thống');
    assert.ok(ids.includes(marketOrder.id), 'phải có đơn User Shop');
    const shopRow = history.data.orders.find(o => o.id === shopPurchase.id);
    assert.equal(shopRow.source, 'shop');
    assert.deepEqual(shopRow.accounts, ['mail1|pass1']);
    const marketRow = history.data.orders.find(o => o.id === marketOrder.id);
    assert.deepEqual(marketRow.accounts, ['mail2|pass2']);

    const purchases = await getJson('/api/purchases', buyerCookie);
    assert.equal(purchases.status, 200);
    assert.ok(purchases.data.purchases.some(p => p.id === shopPurchase.id));
    assert.ok(purchases.data.purchases.some(p => p.id === marketOrder.id));

    const overview = await getJson('/api/admin/overview', adminCookie);
    assert.equal(overview.status, 200, JSON.stringify(overview.data));
    assert.ok(overview.data.recentPurchases.some(p => p.itemName === 'Acc User Shop'), 'admin overview phải có đơn User Shop');
    assert.ok(overview.data.recentPurchases.some(p => p.itemName === 'Acc hệ thống'), 'admin overview phải có đơn shop hệ thống');

    const adminPurchases = await getJson('/api/admin/purchases', adminCookie);
    assert.equal(adminPurchases.status, 200);
    assert.ok(adminPurchases.data.purchases.some(p => p.id === marketOrder.id));
    assert.ok(adminPurchases.data.purchases.some(p => p.id === shopPurchase.id));
});
