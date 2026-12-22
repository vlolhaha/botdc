const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `profile-username-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const { hashPassword } = require('../utils');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

let seq = 0;
async function makeUser(coins = 0) {
    seq += 1;
    const id = `name-user-${seq}`;
    const user = await db.createWebUser({
        id,
        username: `name_user_${seq}`,
        password_hash: hashPassword('secret123'),
        link_token: `token-${id}`,
    });
    if (coins) await db.updateCoins(`web_${id}`, coins);
    return user;
}

test('đổi tên đăng nhập: trừ đúng 10.000 coin, cập nhật username + username_lower', async () => {
    const user = await makeUser(25000);
    const data = await web.invokeApi('post', '/api/profile/username', {
        webUser: user,
        body: { username: 'TenMoi_1', password: 'secret123' },
    });
    assert.equal(data.cost, 10000);
    assert.equal(data.newBalance, 15000);
    assert.equal(await db.getCoins(`web_${user.id}`), 15000);
    const saved = await db.getWebUserById(user.id);
    assert.equal(saved.username, 'TenMoi_1');
    assert.equal(saved.username_lower, 'tenmoi_1');
});

test('không đủ coin: báo lỗi, không đổi tên, không trừ xu', async () => {
    const user = await makeUser(9999);
    await assert.rejects(
        () => web.invokeApi('post', '/api/profile/username', {
            webUser: user,
            body: { username: 'KhongDuCoin', password: 'secret123' },
        }),
        err => err.status === 400 && /Không đủ coin/.test(err.message),
    );
    const saved = await db.getWebUserById(user.id);
    assert.equal(saved.username, user.username);
    assert.equal(await db.getCoins(`web_${user.id}`), 9999);
});

test('mật khẩu sai / tên không hợp lệ / trùng tên: không trừ coin', async () => {
    const user = await makeUser(20000);
    const other = await makeUser(0);
    await assert.rejects(
        () => web.invokeApi('post', '/api/profile/username', { webUser: user, body: { username: 'HopLe_1', password: 'sai' } }),
        err => err.status === 400 && /Mật khẩu/.test(err.message),
    );
    await assert.rejects(
        () => web.invokeApi('post', '/api/profile/username', { webUser: user, body: { username: '123456', password: 'secret123' } }),
        err => err.status === 400,
    );
    await assert.rejects(
        () => web.invokeApi('post', '/api/profile/username', { webUser: user, body: { username: other.username, password: 'secret123' } }),
        err => err.status === 409,
    );
    assert.equal(await db.getCoins(`web_${user.id}`), 20000);
});

test('đổi tên hiển thị: tối đa 2 lần/tuần theo tuần VN', async () => {
    const user = await makeUser(0);
    const first = await web.invokeApi('post', '/api/profile/display-name', {
        webUser: user, body: { displayName: 'Tên Một' },
    });
    assert.equal(first.displayName, 'Tên Một');
    assert.equal(first.remaining, 1);
    const second = await web.invokeApi('post', '/api/profile/display-name', {
        webUser: user, body: { displayName: 'Tên Hai' },
    });
    assert.equal(second.remaining, 0);
    await assert.rejects(
        () => web.invokeApi('post', '/api/profile/display-name', { webUser: user, body: { displayName: 'Tên Ba' } }),
        err => err.status === 429 && /2 lần tuần này/.test(err.message),
    );
    assert.equal(await db.getKv(`display_name:${user.id}`), 'Tên Hai');
});
