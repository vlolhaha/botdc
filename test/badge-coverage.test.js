const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB + thư mục marketplace tạm để test không ghi vào data/ của repo.
const TMP_DIR = path.join(os.tmpdir(), `badge-coverage-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;
process.env.ADMIN_DISCORD_ID = '900000000000000001';
delete process.env.GITHUB_TOKEN;
delete process.env.CAPTCHA_PROOF_ENFORCE;

const express = require('express');
const web = require('../web');
const db = require('../database');
const badges = require('../badges');
const gistStore = require('../gist-store');
const { sha256 } = require('../utils');

let server = null;
let baseUrl = '';

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

async function startServer() {
    if (server) return baseUrl;
    const app = express();
    app.use(web.router);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    return baseUrl;
}

let userSeq = 0;
async function makeUser(discordId = null) {
    userSeq++;
    const id = `badge-user-${userSeq}`;
    const username = `BadgeUser${userSeq}`;
    await db.createWebUser({
        id,
        username,
        password_hash: 'x',
        link_token: crypto.randomBytes(32).toString('hex'),
        discord_id: discordId,
    });
    const raw = crypto.randomBytes(32).toString('hex');
    await db.createWebSession(sha256(raw), id, new Date(Date.now() + 3600 * 1000).toISOString());
    return { id, username, discordId, cookie: `asynctas_session=${raw}` };
}

let cardSeq = 0;
/** Nạp thẻ thành công -> huy hiệu topup bậc đồng (10.000đ). */
async function giveTopup(user, key, amount = 10000, status = 'success') {
    cardSeq++;
    const id = `badge-card-${cardSeq}`;
    await db.createCardOrder({
        id, request_id: id, user_key: key, username: user.username,
        telco: 'VIETTEL', amount, status, declared_value: amount,
        created_at: new Date().toISOString(),
    });
    return id;
}

async function request(method, routePath, cookie, body) {
    const res = await fetch(baseUrl + routePath, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
}

test('B5/B7: admin seller list và header user-shop trả badge seller', async () => {
    await startServer();
    const admin = await makeUser('900000000000000001');
    const seller = await makeUser();
    await giveTopup(seller, `web_${seller.id}`);
    await db.upsertSeller({ user_id: seller.id, status: 'active' });
    await db.createShop({ id: 'shop-badge-1', owner_id: seller.id, name: 'Shop Badge', description: '' });
    badges._resetCache();

    const list = await request('GET', '/api/admin/sellers', admin.cookie);
    assert.equal(list.status, 200);
    const row = (list.data.sellers || []).find(s => s.userId === seller.id);
    assert.ok(row, 'phải có seller trong danh sách admin');
    assert.equal(row.username, seller.username);
    assert.equal(row.badge && row.badge.type, 'topup');
    assert.equal(row.badge && row.badge.tier, 'bronze');

    const shop = await request('GET', '/api/user-shop/shop-badge-1');
    assert.equal(shop.status, 200);
    assert.equal(shop.data.seller && shop.data.seller.username, seller.username);
    assert.equal(shop.data.seller && shop.data.seller.badge && shop.data.seller.badge.type, 'topup');
});

test('B6: admin topup orders trả userKey + username + badge đã resolve', async () => {
    await startServer();
    const admin = await makeUser('900000000000000001');
    const buyer = await makeUser();
    const orderId = await giveTopup(buyer, `web_${buyer.id}`);
    badges._resetCache();

    const list = await request('GET', '/api/admin/topup/orders?limit=200', admin.cookie);
    assert.equal(list.status, 200);
    const row = (list.data.orders || []).find(o => o.id === orderId);
    assert.ok(row, 'phải có đơn thẻ trong danh sách admin');
    assert.equal(row.userKey, `web_${buyer.id}`);
    assert.equal(row.username, buyer.username);
    assert.equal(row.badge && row.badge.type, 'topup');
    assert.equal(row.badge && row.badge.tier, 'bronze');
});

test('B8: lịch sử đơn của buyer có tên + badge seller', async () => {
    await startServer();
    const buyer = await makeUser();
    const seller = await makeUser();
    await giveTopup(seller, `web_${seller.id}`);
    await gistStore.upsertOrder({
        id: 'order-badge-1',
        buyer_id: buyer.id,
        seller_id: seller.id,
        item_name: 'Item',
        shop_name: 'Shop',
        quantity: 1,
        total: 100,
        currency: 'coin',
        status: 'completed',
        createdAt: new Date().toISOString(),
    });
    badges._resetCache();

    const history = await request('GET', '/api/orders/history', buyer.cookie);
    assert.equal(history.status, 200);
    const row = (history.data.orders || []).find(o => o.id === 'order-badge-1');
    assert.ok(row, 'phải có đơn trong lịch sử');
    assert.equal(row.sellerName, seller.username);
    assert.equal(row.sellerBadge && row.sellerBadge.type, 'topup');
    assert.equal(row.sellerBadge && row.sellerBadge.tier, 'bronze');
});

test('B9: lịch sử chuyển coin gắn badge cho người nhận là Discord ID', async () => {
    await startServer();
    const sender = await makeUser();
    const recipient = await makeUser('777000000000000123');
    // Ví của user đã liên kết Discord dùng chính Discord ID làm balance key.
    await giveTopup(recipient, recipient.discordId);
    await db.createTransfer({
        id: 'transfer-badge-1',
        from_user_id: sender.id,
        from_label: sender.username,
        to_label: recipient.username,
        to_balance_key: recipient.discordId,
        amount: 100,
        fee: 5,
    });
    badges._resetCache();

    const history = await request('GET', '/api/transfers', sender.cookie);
    assert.equal(history.status, 200);
    const row = (history.data.transfers || []).find(x => x.id === 'transfer-badge-1');
    assert.ok(row, 'phải có lệnh chuyển trong lịch sử');
    assert.equal(row.to_badge && row.to_badge.type, 'topup');
    assert.equal(row.to_badge && row.to_badge.tier, 'bronze');
});
