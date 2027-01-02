const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP_DIR = path.join(os.tmpdir(), `gis-oauth-route-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.NODE_ENV = 'test';
process.env.GOOGLE_CLIENT_ID = 'client-id';
delete process.env.GOOGLE_TOKENINFO_URL;

const express = require('express');
const web = require('../web');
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

/** Fake Google tokeninfo (GIS verify endpoint) để test login end-to-end. */
async function startMockGoogle() {
    if (mockGoogle) return mockGoogleBase;
    mockGoogle = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname === '/tokeninfo') {
            const token = url.searchParams.get('id_token');
            const sub = String(process.env.MOCK_GIS_SUB || 'gis-sub-1');
            const email = String(process.env.MOCK_GIS_EMAIL || 'a@example.com');
            res.setHeader('Content-Type', 'application/json');
            if (token === 'bad-token') { res.statusCode = 400; return res.end('{}'); }
            res.end(JSON.stringify({
                sub,
                email,
                email_verified: 'true',
                name: 'GIS User',
                picture: '',
                aud: process.env.GOOGLE_CLIENT_ID,
            }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise(resolve => mockGoogle.listen(0, '127.0.0.1', resolve));
    mockGoogleBase = `http://127.0.0.1:${mockGoogle.address().port}`;
    return mockGoogleBase;
}

test('GET /api/auth/options: google enabled + googleClientId', async () => {
    await startServer();
    const res = await fetch(`${baseUrl}/api/auth/options`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.google, true);
    assert.equal(body.googleClientId, process.env.GOOGLE_CLIENT_ID);
});

test('POST /api/auth/google/gis: credential hợp lệ -> tạo user + trả user', async () => {
    const base = await startMockGoogle();
    process.env.GOOGLE_TOKENINFO_URL = `${base}/tokeninfo`;
    try {
        await startServer();
        process.env.MOCK_GIS_SUB = 'gis-sub-1';
        process.env.MOCK_GIS_EMAIL = 'gis@example.com';
        const res = await fetch(`${baseUrl}/api/auth/google/gis`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential: 'valid-token' }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.ok(body.user && body.user.id, 'phải trả user');
        // Session cookie được set
        assert.match(String(res.headers.get('set-cookie') || ''), /HttpOnly/i);
        const mapRaw = await db.getKv('google:user:gis-sub-1');
        assert.ok(mapRaw, 'phải lưu map google:user:{id}');
        const map = JSON.parse(mapRaw);
        const created = await db.getWebUserById(map.userId);
        assert.ok(created, 'user mới phải tồn tại');
        assert.equal(created.twofa_enabled, false);
    } finally {
        delete process.env.GOOGLE_TOKENINFO_URL;
        delete process.env.MOCK_GIS_SUB;
        delete process.env.MOCK_GIS_EMAIL;
    }
});

test('POST /api/auth/google/gis: credential sai -> 401', async () => {
    const base = await startMockGoogle();
    process.env.GOOGLE_TOKENINFO_URL = `${base}/tokeninfo`;
    try {
        await startServer();
        const res = await fetch(`${baseUrl}/api/auth/google/gis`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential: 'bad-token' }),
        });
        assert.equal(res.status, 401);
        const body = await res.json();
        assert.ok(body && body.error, 'phải có lỗi dễ hiểu');
    } finally {
        delete process.env.GOOGLE_TOKENINFO_URL;
    }
});

test('POST /api/auth/google/gis: user bật 2FA -> twofa: true + ticket', async () => {
    const base = await startMockGoogle();
    process.env.GOOGLE_TOKENINFO_URL = `${base}/tokeninfo`;
    try {
        await startServer();
        const secret = twofa.generateSecret();
        const user = await db.createWebUser({
            id: 'gis-twofa-user-1',
            username: 'GisTwofa',
            password_hash: 'x',
            link_token: 'gis-twofa-token-1',
            twofa_enabled: true,
            twofa_secret: secret,
        });
        await db.setKv('google:user:gis-sub-2fa', JSON.stringify({
            userId: user.id, email: 'gis-2fa@example.com', name: 'GIS 2FA', picture: '',
        }));
        process.env.MOCK_GIS_SUB = 'gis-sub-2fa';
        process.env.MOCK_GIS_EMAIL = 'gis-2fa@example.com';
        const res = await fetch(`${baseUrl}/api/auth/google/gis`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential: 'valid-token' }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.twofa, true);
        assert.ok(body.ticket, 'phải có ticket cho bước 2FA');
        const pendingRaw = await db.getKv(`oauth_pending:${sha256(body.ticket)}`);
        assert.ok(pendingRaw, 'phải lưu pending ticket trong KV');
    } finally {
        delete process.env.GOOGLE_TOKENINFO_URL;
        delete process.env.MOCK_GIS_SUB;
        delete process.env.MOCK_GIS_EMAIL;
    }
});

test('POST /api/auth/google/2fa: ticket + mã đúng -> tạo session + xoá ticket', async () => {
    await startServer();
    const secret = twofa.generateSecret();
    const user = await db.createWebUser({
        id: 'gis-2fa-user-2',
        username: 'GisTwofa2',
        password_hash: 'x',
        link_token: 'gis-twofa-token-2',
        twofa_enabled: true,
        twofa_secret: secret,
    });
    const ticket = 'gis-ticket-abc';
    await db.setKv(`oauth_pending:${sha256(ticket)}`, JSON.stringify({
        userId: user.id,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    }));
    const res = await fetch(`${baseUrl}/api/auth/google/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket, code: twofa.currentCode(secret) }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.id, user.id);
    assert.equal(await db.getKv(`oauth_pending:${sha256(ticket)}`), null);
});
