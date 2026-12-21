const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB + thư mục chat tạm để test không ghi vào data/ của repo.
const TMP_DIR = path.join(os.tmpdir(), `seller-chat-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;
process.env.ADMIN_DISCORD_ID = '900000000000000001';
delete process.env.GITHUB_TOKEN;
delete process.env.CAPTCHA_PROOF_ENFORCE;

const express = require('express');
const marketplace = require('../marketplace');
const gistStore = require('../gist-store');
const db = require('../database');
const web = require('../web');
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
    const id = `chat-user-${userSeq}`;
    await db.createWebUser({
        id,
        username: `ChatUser${userSeq}`,
        password_hash: 'x',
        link_token: crypto.randomBytes(32).toString('hex'),
        discord_id: discordId,
    });
    const raw = crypto.randomBytes(32).toString('hex');
    await db.createWebSession(sha256(raw), id, new Date(Date.now() + 3600 * 1000).toISOString());
    return { id, discordId, cookie: `asynctas_session=${raw}` };
}

async function get(routePath, cookie) {
    const res = await fetch(baseUrl + routePath, { headers: cookie ? { cookie } : {} });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
}

// ==================== GIỚI HẠN SELLER ====================

test('seller limit: đủ slot thì nhận đơn, thiếu slot thì báo đúng câu', async () => {
    await marketplace.setSellerLimit(1);
    await db.upsertSeller({ user_id: 'seller-active-1', status: 'active', note: '' });

    const full = await marketplace.requestSeller('new-seller-a');
    assert.equal(full.ok, false);
    assert.equal(full.error, 'Hiện đã hết slot làm seller, vui lòng thử lại vào tuần sau');

    await marketplace.setSellerLimit(2);
    const accepted = await marketplace.requestSeller('new-seller-b');
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, 'pending');
    await marketplace.setSellerLimit(0);
});

test('seller limit: route web trả 400 kèm đúng câu khi hết slot', async () => {
    await startServer();
    await marketplace.setSellerLimit(1);
    await db.upsertSeller({ user_id: 'seller-active-2', status: 'active', note: '' });
    const user = await makeUser();
    const res = await fetch(`${baseUrl}/api/seller/request`, {
        method: 'POST', headers: { cookie: user.cookie, 'content-type': 'application/json' }, body: '{}',
    });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.error, 'Hiện đã hết slot làm seller, vui lòng thử lại vào tuần sau');
    await marketplace.setSellerLimit(0);
});

test('seller reject: đưa yêu cầu về none + ghi lý do', async () => {
    await db.upsertSeller({ user_id: 'seller-reject-1', status: 'pending', note: '' });
    const result = await marketplace.rejectSeller('seller-reject-1', 'admin-1', 'hồ sơ chưa đủ');
    assert.equal(result.ok, true);
    const seller = await db.getSeller('seller-reject-1');
    assert.equal(seller.status, 'none');
    assert.equal(seller.note, 'hồ sơ chưa đủ');
});

// ==================== CHAT: GIỮ 15 NGÀY ====================

test('chat retention: tin cũ hơn 15 ngày bị prune khi ghi và bị lọc khi đọc', async () => {
    const old = { id: 'old-1', from: 'a', to: 'b', content: 'cũ', createdAt: new Date(Date.now() - 20 * 86400000).toISOString() };
    const fresh = { id: 'new-1', from: 'a', to: 'b', content: 'mới', createdAt: new Date().toISOString() };

    // Ghi thẳng cả 2 (không prune) rồi đọc: chỉ còn tin trong hạn.
    await gistStore.writeJson('chat', [old, fresh]);
    const visible = await gistStore.listMessages();
    assert.equal(visible.some(m => m.id === 'old-1'), false);
    assert.equal(visible.some(m => m.id === 'new-1'), true);

    // Ghi qua addMessage: prune thật khỏi file.
    await gistStore.addMessage(old);
    await gistStore.addMessage(fresh);
    const stored = JSON.parse(fs.readFileSync(path.join(TMP_DIR, 'gist-chat.json'), 'utf8'));
    assert.equal(stored.messages.some(m => m.id === 'old-1'), false);
    assert.equal(stored.messages.some(m => m.id === 'new-1'), true);
});

// ==================== CHAT: ADMIN ENV LUÔN CÓ TRONG DANH BẠ ====================

test('contacts: luôn có admin env (ADMIN_DISCORD_ID), không có admin /op', async () => {
    await startServer();
    const envAdmin = await makeUser('900000000000000001'); // admin env, đã có web user
    const opAdmin = await makeUser('800000000000000002');
    await db.addAdmin('800000000000000002', 'test');
    const fresh = await makeUser(); // acc mới, chưa từng chat

    const res = await get('/api/messages/contacts', fresh.cookie);
    assert.equal(res.status, 200);
    const ids = (res.data.contacts || []).map(c => String(c.userId));
    assert.ok(ids.includes(String(envAdmin.id)), `phải có admin env, nhận: ${ids.join(',')}`);
    assert.equal(ids.includes(String(opAdmin.id)), false, 'không hiện admin cấp bằng /op');
    const admin = res.data.contacts.find(c => String(c.userId) === String(envAdmin.id));
    assert.equal(admin.isAdmin, true);
    assert.equal(admin.badge && admin.badge.type, 'admin', 'chat contact phải có badge admin');
});

test('messages search: tìm user bất kỳ để bắt đầu chat', async () => {
    await startServer();
    const searcher = await makeUser();
    const target = await makeUser('700000000000000003');
    const res = await get('/api/messages/search?q=700000000000000003', searcher.cookie);
    assert.equal(res.status, 200);
    const ids = (res.data.users || []).map(u => String(u.userId));
    assert.ok(ids.includes(String(target.id)), `phải tìm thấy target, nhận: ${ids.join(',')}`);
    const found = res.data.users.find(u => String(u.userId) === String(target.id));
    assert.equal('badge' in found, true, 'kết quả tìm kiếm phải kèm badge để mở chat là có nền');
    assert.equal(found.badge, null, 'user chưa nạp thì badge null');
});
