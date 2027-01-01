const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP_DIR = path.join(os.tmpdir(), `google-oauth-route-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.NODE_ENV = 'test';
process.env.GOOGLE_CLIENT_ID = 'client-id';
process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
delete process.env.GOOGLE_OAUTH_REDIRECT;
delete process.env.GOOGLE_OAUTH_AUTHORIZE_URL;
delete process.env.GOOGLE_OAUTH_TOKEN_URL;
delete process.env.GOOGLE_OAUTH_USERINFO_URL;

const express = require('express');
const web = require('../web');
const oauth = require('../google-oauth');
const db = require('../database');
const twofa = require('../twofa');
const { sha256 } = require('../utils');

let server = null;
let baseUrl = '';
let mockGoogle = null;
let mockGoogleBase = '';

after(async () => {
    if (mockGoogle) await new Promise(resolve => mockGoogle.close(resolve));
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

/** Fake Google (token + userinfo) để test callback end-to-end. */
async function startMockGoogle() {
    if (mockGoogle) return mockGoogleBase;
    mockGoogle = http.createServer((req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ access_token: 'access-token-test', id_token: 'idtoken-test' }));
            });
            return;
        }
        if (req.url === '/userinfo' && req.method === 'GET') {
            const sub = String(process.env.MOCK_GOOGLE_SUB || 'google-sub-1');
            const email = String(process.env.MOCK_GOOGLE_EMAIL || 'a@example.com');
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ sub, name: 'Nguyễn Văn A', email, picture: '' }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise(resolve => mockGoogle.listen(0, '127.0.0.1', resolve));
    mockGoogleBase = `http://127.0.0.1:${mockGoogle.address().port}`;
    return mockGoogleBase;
}

/** Bắt đầu luồng OAuth, trả state trong query + cookie oauth_state_google của trình duyệt giả. */
async function beginOAuth() {
    await startServer();
    const res = await fetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location'));
    const setCookie = String(res.headers.get('set-cookie') || '');
    const match = /oauth_state_google=([^;]+)/.exec(setCookie);
    assert.ok(match, 'phải set cookie oauth_state_google');
    return { state: location.searchParams.get('state'), cookie: `oauth_state_google=${match[1]}`, setCookie, location };
}

test('GET /api/auth/google: redirect_uri lấy từ host hiện tại (web.js truyền req)', async () => {
    const { state, setCookie, location } = await beginOAuth();
    assert.equal(location.origin + location.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(location.searchParams.get('redirect_uri'), `${baseUrl}/api/auth/google/callback`);
    assert.ok(state, 'phải có state chống CSRF');
    assert.equal(location.searchParams.get('scope'), 'openid email profile');
    // Cookie state: HttpOnly, SameSite=Lax, path hẹp đúng route OAuth.
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\/api\/auth\/google/i);
    // Không lộ secret trong URL authorize.
    assert.equal(location.toString().includes(process.env.GOOGLE_CLIENT_SECRET), false);
});

test('callback từ chối khi state không khớp cookie oauth_state_google (chống login CSRF)', async () => {
    const first = await beginOAuth();
    const second = await beginOAuth();
    assert.notEqual(first.state, second.state);

    // Cả 2 state đều hợp lệ trong KV, nhưng state của luồng 2 đi kèm cookie luồng 1 -> từ chối.
    const mismatch = await fetch(
        `${baseUrl}/api/auth/google/callback?code=abc&state=${encodeURIComponent(second.state)}`,
        { redirect: 'manual', headers: { cookie: first.cookie } },
    );
    assert.equal(mismatch.status, 302);
    const target = new URL(mismatch.headers.get('location'), baseUrl);
    assert.equal(target.pathname, '/');
    assert.equal(target.searchParams.get('google'), 'error');
    // Cookie state bị xoá sau callback.
    assert.match(String(mismatch.headers.get('set-cookie') || ''), /oauth_state_google=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);

    // Không có cookie thì cũng từ chối, dù state đúng định dạng.
    const noCookie = await fetch(
        `${baseUrl}/api/auth/google/callback?code=abc&state=${encodeURIComponent(second.state)}`,
        { redirect: 'manual' },
    );
    assert.equal(new URL(noCookie.headers.get('location'), baseUrl).searchParams.get('google'), 'error');
});

test('GET /api/auth/google/callback: thiếu GOOGLE_CLIENT_SECRET -> 503', async () => {
    const secret = process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_CLIENT_SECRET;
    try {
        const res = await fetch(`${baseUrl || await startServer()}/api/auth/google`, { redirect: 'manual' });
        assert.equal(res.status, 503);
        const body = await res.json();
        assert.ok(body && body.error, 'phải có lỗi dễ hiểu');
    } finally {
        process.env.GOOGLE_CLIENT_SECRET = secret;
    }
});

test('callback: user bật 2FA -> redirect /?google=2fa&ticket=... (web:user:google-oauth-twofa)', async () => {
    const base = await startMockGoogle();
    process.env.GOOGLE_OAUTH_TOKEN_URL = `${base}/token`;
    process.env.GOOGLE_OAUTH_USERINFO_URL = `${base}/userinfo`;
    process.env.MOCK_GOOGLE_SUB = 'google-sub-1';
    process.env.MOCK_GOOGLE_EMAIL = 'a@example.com';
    try {
        const secret = twofa.generateSecret();
        const user = await db.createWebUser({
            id: 'google-twofa-user-1',
            username: 'GoogleTwofa',
            password_hash: 'x',
            link_token: 'google-twofa-token-1',
            twofa_enabled: true,
            twofa_secret: secret,
        });
        await db.setKv('google:user:google-sub-1', JSON.stringify({
            userId: user.id, email: 'a@example.com', name: 'Nguyễn Văn A', picture: '',
        }));

        const { state, cookie } = await beginOAuth();
        const res = await fetch(
            `${baseUrl}/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`,
            { redirect: 'manual', headers: { cookie } },
        );
        assert.equal(res.status, 302);
        const target = new URL(res.headers.get('location'), baseUrl);
        assert.equal(target.pathname, '/');
        assert.equal(target.searchParams.get('google'), '2fa');
        const ticket = target.searchParams.get('ticket');
        assert.ok(ticket, 'phải có ticket cho bước 2FA');
        const pendingRaw = await db.getKv(`oauth_pending:${sha256(ticket)}`);
        assert.ok(pendingRaw, 'phải lưu pending ticket trong KV');
        const pending = JSON.parse(pendingRaw);
        assert.equal(pending.userId, user.id);
    } finally {
        delete process.env.GOOGLE_OAUTH_TOKEN_URL;
        delete process.env.GOOGLE_OAUTH_USERINFO_URL;
        delete process.env.MOCK_GOOGLE_SUB;
        delete process.env.MOCK_GOOGLE_EMAIL;
    }
});

test('callback: user chưa có trong KV -> tạo user mới + redirect /#dashboard', async () => {
    const base = await startMockGoogle();
    process.env.GOOGLE_OAUTH_TOKEN_URL = `${base}/token`;
    process.env.GOOGLE_OAUTH_USERINFO_URL = `${base}/userinfo`;
    process.env.MOCK_GOOGLE_SUB = 'google-sub-2';
    process.env.MOCK_GOOGLE_EMAIL = 'b@example.com';
    try {
        const { state, cookie } = await beginOAuth();
        const res = await fetch(
            `${baseUrl}/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`,
            { redirect: 'manual', headers: { cookie } },
        );
        assert.equal(res.status, 302);
        const target = new URL(res.headers.get('location'), baseUrl);
        assert.equal(target.pathname, '/');
        assert.equal(target.hash, '#dashboard');
        // KV google:user:{id} được ghi sau khi tạo user.
        const mapRaw = await db.getKv('google:user:google-sub-2');
        assert.ok(mapRaw, 'phải lưu map google:user:{id}');
        const map = JSON.parse(mapRaw);
        assert.ok(map.userId);
        const created = await db.getWebUserById(map.userId);
        assert.ok(created, 'user mới phải tồn tại');
        assert.equal(created.twofa_enabled, false);
    } finally {
        delete process.env.GOOGLE_OAUTH_TOKEN_URL;
        delete process.env.GOOGLE_OAUTH_USERINFO_URL;
        delete process.env.MOCK_GOOGLE_SUB;
        delete process.env.MOCK_GOOGLE_EMAIL;
    }
});
