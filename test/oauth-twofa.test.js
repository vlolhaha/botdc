const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `oauth-twofa-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const twofa = require('../twofa');
const { sha256 } = require('../utils');

after(() => { try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ } });

async function makeUser() {
    const secret = twofa.generateSecret();
    const user = await db.createWebUser({
        id: 'oauth-user-1',
        username: 'OauthUser',
        password_hash: 'x',
        link_token: 'oauth-token-1',
        twofa_enabled: true,
        twofa_secret: secret,
    });
    return { user, secret };
}

function pendingKey(ticket) { return `oauth_pending:${sha256(ticket)}`; }

async function putPending(ticket, userId, ttlMs = 60000) {
    await db.setKv(pendingKey(ticket), JSON.stringify({
        userId,
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    }));
}

test('OAuth 2FA: sai mã bị chặn, đúng mã mới tạo session và xoá ticket', async () => {
    const { user, secret } = await makeUser();
    const ticket = 'ticket-abc';
    await putPending(ticket, user.id);

    await assert.rejects(
        () => web.invokeApi('post', '/api/auth/discord/2fa', { body: { ticket, code: '000000' } }),
        err => err.status === 403,
    );
    // Ticket vẫn còn để user nhập lại.
    assert.ok(await db.getKv(pendingKey(ticket)));

    const data = await web.invokeApi('post', '/api/auth/discord/2fa', {
        body: { ticket, code: twofa.currentCode(secret) },
    });
    assert.equal(data.user.id, user.id);
    assert.equal(await db.getKv(pendingKey(ticket)), null);
});

test('OAuth 2FA: ticket hết hạn/không tồn tại bị từ chối', async () => {
    const { user } = await makeUser();
    await putPending('ticket-old', user.id, -1000);
    await assert.rejects(
        () => web.invokeApi('post', '/api/auth/discord/2fa', { body: { ticket: 'ticket-old', code: '123456' } }),
        err => err.status === 401,
    );
    await assert.rejects(
        () => web.invokeApi('post', '/api/auth/discord/2fa', { body: { ticket: 'khong-co', code: '123456' } }),
        err => err.status === 401,
    );
    await assert.rejects(
        () => web.invokeApi('post', '/api/auth/discord/2fa', { body: {} }),
        err => err.status === 400,
    );
});
