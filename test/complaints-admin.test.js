const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB + thư mục marketplace tạm để test không ghi vào data/ của repo.
const TMP_DIR = path.join(os.tmpdir(), `complaints-admin-test-${process.pid}-${Date.now()}`);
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
    const id = `complaint-user-${userSeq}`;
    const username = `ComplaintUser${userSeq}`;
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

test('admin complaints: trả khiếu nại mở kèm badge người mua, chặn user thường, duyệt được', async () => {
    await startServer();
    const admin = await makeUser('900000000000000001'); // admin env
    const buyer = await makeUser();
    const seller = await makeUser();

    // Người mua có nạp thẻ 10.000đ -> huy hiệu topup bậc đồng.
    await db.createCardOrder({
        id: 'card-order-1', user_key: `web_${buyer.id}`, status: 'success',
        declared_value: 10000, amount: 10000, created_at: new Date().toISOString(),
    });
    await db.createComplaint({
        id: 'complaint-1', order_id: 'order-1', shop_id: 'shop-1',
        seller_id: seller.id, buyer_id: buyer.id, reason: 'Hàng lỗi', status: 'pending',
    });
    // Khiếu nại đã xử lý xong không hiện trong danh sách chờ.
    await db.createComplaint({
        id: 'complaint-done', order_id: 'order-2', shop_id: 'shop-1',
        seller_id: seller.id, buyer_id: buyer.id, reason: 'Cũ', status: 'approved',
    });

    const list = await request('GET', '/api/admin/complaints', admin.cookie);
    assert.equal(list.status, 200);
    const row = (list.data.complaints || []).find(c => c.id === 'complaint-1');
    assert.ok(row, 'phải có khiếu nại đang mở');
    assert.equal((list.data.complaints || []).some(c => c.id === 'complaint-done'), false);
    assert.equal(row.buyerName, buyer.username);
    assert.equal(row.buyerBadge && row.buyerBadge.type, 'topup');
    assert.equal(row.buyerBadge && row.buyerBadge.tier, 'bronze');
    assert.equal(row.sellerName, seller.username);
    assert.equal('email' in row, false, 'không lộ email');
    assert.equal('note' in row, true);

    const denied = await request('GET', '/api/admin/complaints', buyer.cookie);
    assert.equal(denied.status, 403);

    const decided = await request('POST', '/api/admin/complaints/complaint-1/decision', admin.cookie, { approve: true });
    assert.equal(decided.status, 200);
    assert.equal((await db.getComplaint('complaint-1')).status, 'approved');

    // Duyệt xong thì danh sách chờ rỗng.
    const afterDecision = await request('GET', '/api/admin/complaints', admin.cookie);
    assert.equal((afterDecision.data.complaints || []).length, 0);
});
