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
delete process.env.DISCORD_CLIENT_ID;
delete process.env.DISCORD_CLIENT_SECRET;

const express = require('express');
const web = require('../web');
const oauth = require('../discord-oauth');

let server = null;

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

test('GET /api/auth/discord: redirect_uri lấy từ host hiện tại (web.js truyền req)', async () => {
    const app = express();
    app.use(web.router);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/auth/discord`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location'));
    assert.equal(location.origin + location.pathname, 'https://discord.com/oauth2/authorize');
    assert.equal(location.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/api/auth/discord/callback`);
    assert.ok(location.searchParams.get('state'), 'phải có state chống CSRF');
    // Không lộ secret trong URL authorize.
    assert.equal(location.toString().includes(oauth.DEFAULT_CLIENT_SECRET), false);
});
