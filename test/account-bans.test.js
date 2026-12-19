const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `account-bans-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const express = require('express');
const bans = require('../account-bans');
const db = require('../database');
const web = require('../web');
const { sha256 } = require('../utils');

let server = null;
let baseUrl = '';

after(async () => {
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

let seq = 0;
async function makeUser(discordId = null) {
    seq++;
    const id = `ban-user-${seq}`;
    await db.createWebUser({
        id, username: `BanUser${seq}`, password_hash: 'x',
        link_token: crypto.randomBytes(32).toString('hex'), discord_id: discordId,
    });
    const raw = crypto.randomBytes(32).toString('hex');
    await db.createWebSession(sha256(raw), id, new Date(Date.now() + 3600 * 1000).toISOString());
    return { id, discordId, cookie: `asynctas_session=${raw}` };
}

test('khoá vĩnh viễn / tạm thời, kiểm tra theo cả web id và Discord id', async () => {
    await db.setKv(bans.KV_KEY, '{}');
    await bans.lock('discord-1', null, 'spam', 'admin');
    const info = await bans.findLock(['web-1', 'discord-1']);
    assert.ok(info);
    assert.equal(info.until, null);
    assert.equal(info.reason, 'spam');
    assert.equal(info.remainingMs, Infinity);

    await bans.lock('discord-2', Date.now() + 60000, 'temp', 'admin');
    const temp = await bans.findLock(['discord-2']);
    assert.ok(temp.remainingMs > 0 && temp.remainingMs <= 60000);
    await bans.unlock('discord-2');
    assert.equal(await bans.isLocked(['discord-2']), false);
});

test('hết until thì tự mở; listActive bỏ entry hết hạn', async () => {
    await db.setKv(bans.KV_KEY, '{}');
    await bans.lock('discord-expired', Date.now() - 1000, 'cũ', 'admin');
    assert.equal(await bans.isLocked(['discord-expired']), false);
    const active = await bans.listActive();
    assert.equal(active.some(row => row.key === 'discord-expired'), false);
    await bans.unlock('discord-expired');
});

test('findLockForDiscord: khoá theo web user id vẫn chặn Discord đã liên kết', async () => {
    await db.setKv(bans.KV_KEY, '{}');
    const user = await makeUser('discord-linked-1');
    await bans.lock(user.id, null, 'web lock', 'admin');
    const info = await bans.findLockForDiscord('discord-linked-1');
    assert.ok(info);
    assert.equal(info.reason, 'web lock');
});

test('web middleware: 403 mọi API (kể cả GET) trừ /api/account/lock', async () => {
    await startServer();
    await db.setKv(bans.KV_KEY, '{}');
    const locked = await makeUser('discord-web-lock');
    await bans.lockIdentity('discord-web-lock', null, 'vi phạm', 'admin');

    let res = await fetch(`${baseUrl}/api/background`, { headers: { cookie: locked.cookie } });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.accountLocked, true);
    assert.equal(body.reason, 'vi phạm');

    res = await fetch(`${baseUrl}/api/account/lock`, { headers: { cookie: locked.cookie } });
    assert.equal(res.status, 200);
    const info = await res.json();
    assert.equal(info.locked, true);

    // User khác không bị ảnh hưởng.
    const normal = await makeUser();
    res = await fetch(`${baseUrl}/api/background`, { headers: { cookie: normal.cookie } });
    assert.equal(res.status, 200);
});

test('parseDuration: 10m/2h/3d/1d12h, sai -> null, tối đa 30 ngày', () => {
    const now = 1000000;
    assert.equal(bans.parseDuration('10m', now).ms, 10 * 60000);
    assert.equal(bans.parseDuration('2h', now).ms, 2 * 3600000);
    assert.equal(bans.parseDuration('3d', now).ms, 3 * 86400000);
    assert.equal(bans.parseDuration('1d12h', now).ms, 36 * 3600000);
    assert.equal(bans.parseDuration('10m', now).until, now + 600000);
    assert.equal(bans.parseDuration('', now), null);
    assert.equal(bans.parseDuration('abc', now), null);
    assert.equal(bans.parseDuration('0m', now), null);
    assert.equal(bans.parseDuration('99d', now).ms, bans.MAX_DURATION_MS);
});

test('route admin: khoá tài khoản rồi mở khoá', async () => {
    await startServer();
    process.env.ADMIN_DISCORD_ID = '900000000000000001';
    try {
        const admin = await makeUser('900000000000000001');
        const target = await makeUser();
        let res = await fetch(`${baseUrl}/api/admin/account-bans`, {
            method: 'POST',
            headers: { cookie: admin.cookie, 'content-type': 'application/json' },
            body: JSON.stringify({ id: target.id, permanent: false, duration: '2h', reason: 'test lock' }),
        });
        assert.equal(res.status, 200, await res.text());
        assert.equal(await bans.isLocked([target.id]), true);

        const list = await (await fetch(`${baseUrl}/api/admin/account-bans`, { headers: { cookie: admin.cookie } })).json();
        assert.ok(list.locks.some(lock => lock.key === target.id));

        res = await fetch(`${baseUrl}/api/admin/account-bans/${encodeURIComponent(target.id)}/unlock`, {
            method: 'POST', headers: { cookie: admin.cookie },
        });
        assert.equal(res.status, 200);
        assert.equal(await bans.isLocked([target.id]), false);
    } finally {
        delete process.env.ADMIN_DISCORD_ID;
    }
});
