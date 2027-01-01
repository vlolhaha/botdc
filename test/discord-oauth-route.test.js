const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = path.join(os.tmpdir(), `discord-oauth-route-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.NODE_ENV = 'test';
delete process.env.DISCORD_OAUTH_REDIRECT;
process.env.DISCORD_CLIENT_ID = 'client-id';
process.env.DISCORD_CLIENT_SECRET = 'client-secret';

const express = require('express');
const web = require('../web');
const oauth = require('../discord-oauth');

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

/** Bắt đầu luồng OAuth, trả state trong query + cookie oauth_state của trình duyệt giả. */
async function beginOAuth() {
    await startServer();
    const res = await fetch(`${baseUrl}/api/auth/discord`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location'));
    const setCookie = String(res.headers.get('set-cookie') || '');
    const match = /oauth_state=([^;]+)/.exec(setCookie);
    assert.ok(match, 'phải set cookie oauth_state');
    return { state: location.searchParams.get('state'), cookie: `oauth_state=${match[1]}`, setCookie, location };
}

test('GET /api/auth/discord: redirect_uri lấy từ host hiện tại (web.js truyền req)', async () => {
    const { state, setCookie, location } = await beginOAuth();
    assert.equal(location.origin + location.pathname, 'https://discord.com/oauth2/authorize');
    assert.equal(location.searchParams.get('redirect_uri'), `${baseUrl}/api/auth/discord/callback`);
    assert.ok(state, 'phải có state chống CSRF');
    // Cookie state: HttpOnly, SameSite=Lax, path hẹp đúng route OAuth.
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\/api\/auth\/discord/i);
    // Không lộ secret trong URL authorize.
    assert.equal(location.toString().includes(process.env.DISCORD_CLIENT_SECRET), false);
});

test('callback từ chối khi state không khớp cookie oauth_state (chống login CSRF)', async () => {
    const first = await beginOAuth();
    const second = await beginOAuth();
    assert.notEqual(first.state, second.state);

    // Cả 2 state đều hợp lệ trong KV, nhưng state của luồng 2 đi kèm cookie luồng 1 -> từ chối.
    const mismatch = await fetch(
        `${baseUrl}/api/auth/discord/callback?code=abc&state=${encodeURIComponent(second.state)}`,
        { redirect: 'manual', headers: { cookie: first.cookie } },
    );
    assert.equal(mismatch.status, 302);
    const target = new URL(mismatch.headers.get('location'), baseUrl);
    assert.equal(target.pathname, '/');
    assert.equal(target.searchParams.get('discord'), 'error');
    // Cookie state bị xoá sau callback.
    assert.match(String(mismatch.headers.get('set-cookie') || ''), /oauth_state=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);

    // Không có cookie thì cũng từ chối, dù state đúng định dạng.
    const noCookie = await fetch(
        `${baseUrl}/api/auth/discord/callback?code=abc&state=${encodeURIComponent(second.state)}`,
        { redirect: 'manual' },
    );
    assert.equal(new URL(noCookie.headers.get('location'), baseUrl).searchParams.get('discord'), 'error');
});
