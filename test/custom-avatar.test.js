const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `custom-avatar-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const limits = require('../profile-limits');
const { hashPassword } = require('../utils');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

let seq = 0;
async function makeUser(discordId = null) {
    seq += 1;
    return db.createWebUser({
        id: `avatar-user-${seq}`,
        username: `avatar_user_${seq}`,
        password_hash: hashPassword('secret123'),
        link_token: `token-avatar-${seq}`,
        discord_id: discordId,
    });
}

test('validateAvatarUrl: chỉ nhận http(s), chặn javascript/data/file', () => {
    assert.equal(limits.validateAvatarUrl('https://example.com/a.png'), 'https://example.com/a.png');
    assert.equal(limits.validateAvatarUrl('  http://example.com/b.jpg  '), 'http://example.com/b.jpg');
    assert.throws(() => limits.validateAvatarUrl('javascript:alert(1)'), /http\(s\)/);
    assert.throws(() => limits.validateAvatarUrl('data:image/png;base64,AAAA'), /http\(s\)/);
    assert.throws(() => limits.validateAvatarUrl('file:///etc/passwd'), /http\(s\)/);
    assert.throws(() => limits.validateAvatarUrl('ftp://example.com/a.png'), /http\(s\)/);
    assert.throws(() => limits.validateAvatarUrl(''), /Nhập URL avatar/);
    assert.throws(() => limits.validateAvatarUrl('khong-phai-url'), /không hợp lệ/);
    assert.throws(() => limits.validateAvatarUrl(`https://example.com/${'a'.repeat(500)}`), /tối đa/);
});

test('ưu tiên custom avatar > avatar Discord', async () => {
    const discordId = '123456789012345678';
    const user = await makeUser(discordId);
    const discordUrl = 'https://cdn.discordapp.com/avatars/123456789012345678/abc.png';
    await db.setKv(`discord_avatar:${discordId}`, discordUrl);

    // Chưa có custom: dùng avatar Discord.
    assert.equal((await web.publicUser(user)).avatar, discordUrl);

    const saved = await web.invokeApi('post', '/api/profile/avatar', {
        webUser: user, body: { url: 'https://example.com/custom.png' },
    });
    assert.equal(saved.avatar, 'https://example.com/custom.png');
    assert.equal(await db.getKv(`custom_avatar:${user.id}`), 'https://example.com/custom.png');
    // publicUser ưu tiên custom.
    assert.equal((await web.publicUser(user)).avatar, 'https://example.com/custom.png');
    // GET trả cả custom hiện tại.
    const got = await web.invokeApi('get', '/api/profile/avatar', { webUser: user });
    assert.equal(got.custom, 'https://example.com/custom.png');
});

test('xoá avatar thì quay về avatar Discord (hoặc null)', async () => {
    const discordId = '223456789012345678';
    const user = await makeUser(discordId);
    const discordUrl = 'https://cdn.discordapp.com/avatars/223456789012345678/def.png';
    await db.setKv(`discord_avatar:${discordId}`, discordUrl);
    await web.invokeApi('post', '/api/profile/avatar', { webUser: user, body: { url: 'https://example.com/x.png' } });

    const cleared = await web.invokeApi('delete', '/api/profile/avatar', { webUser: user });
    assert.equal(cleared.avatar, discordUrl);
    assert.equal(await db.getKv(`custom_avatar:${user.id}`), null);
    assert.equal((await web.publicUser(user)).avatar, discordUrl);

    // Không có Discord: avatar null để client tự vẽ identicon.
    const solo = await makeUser(null);
    const none = await web.invokeApi('delete', '/api/profile/avatar', { webUser: solo });
    assert.equal(none.avatar, null);
});

test('URL không hợp lệ bị chặn, không lưu KV', async () => {
    const user = await makeUser(null);
    await assert.rejects(
        () => web.invokeApi('post', '/api/profile/avatar', { webUser: user, body: { url: 'javascript:alert(1)' } }),
        err => err.status === 400 && /http\(s\)/.test(err.message),
    );
    assert.equal(await db.getKv(`custom_avatar:${user.id}`), null);
});
