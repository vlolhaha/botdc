const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `discord-oauth-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const oauth = require('../discord-oauth');
const db = require('../database');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

function clearEnv() {
    delete process.env.DISCORD_CLIENT_ID;
    delete process.env.DISCORD_CLIENT_SECRET;
    delete process.env.DISCORD_OAUTH_REDIRECT;
}

test('mặc định: client id công khai nhưng KHÔNG có secret; enabled = false', () => {
    clearEnv();
    const cfg = oauth.config();
    assert.equal(cfg.clientId, oauth.DEFAULT_CLIENT_ID);
    assert.equal(cfg.clientSecret, '');
    assert.equal(cfg.redirect, 'https://asynctas.cc.cd/api/auth/discord/callback');
    assert.equal(cfg.redirect, oauth.OFFICIAL_REDIRECT);
    assert.equal(cfg.enabled, false);
});

test('redirect: env ưu tiên, localhost dev dựng từ host hiện tại', () => {
    clearEnv();
    const req = { get: () => 'localhost:3000' };
    assert.equal(oauth.resolveRedirect(req), 'http://localhost:3000/api/auth/discord/callback');
    assert.equal(oauth.resolveRedirect(), oauth.OFFICIAL_REDIRECT);
    assert.equal(oauth.OFFICIAL_REDIRECT, 'https://asynctas.cc.cd/api/auth/discord/callback');
    process.env.DISCORD_OAUTH_REDIRECT = 'https://x.test/cb';
    try {
        assert.equal(oauth.resolveRedirect(req), 'https://x.test/cb');
    } finally {
        delete process.env.DISCORD_OAUTH_REDIRECT;
    }
});

test('authorize + đổi token dùng CÙNG redirect_uri (khớp Developer Portal)', async () => {
    clearEnv();
    process.env.DISCORD_CLIENT_SECRET = 'client-secret';
    const req = { get: () => 'asynctas.cc.cd' };
    const authorize = new URL(oauth.authorizeUrl('state-abc', req));
    assert.equal(authorize.searchParams.get('redirect_uri'), oauth.OFFICIAL_REDIRECT);

    // Host lạ (không phải localhost) vẫn dùng domain chính thức để khớp Portal.
    const other = { get: () => 'preview.example.net' };
    assert.equal(new URL(oauth.authorizeUrl('state-abc', other)).searchParams.get('redirect_uri'), oauth.OFFICIAL_REDIRECT);

    const originalFetch = global.fetch;
    let sent = null;
    global.fetch = async (url, opts) => {
        sent = new URLSearchParams(String(opts.body));
        return { ok: true, json: async () => ({ access_token: 'token-test' }) };
    };
    try {
        assert.equal(await oauth.exchangeCode('code-test', req), 'token-test');
    } finally {
        global.fetch = originalFetch;
    }
    assert.equal(sent.get('redirect_uri'), oauth.OFFICIAL_REDIRECT);
    assert.equal(sent.get('code'), 'code-test');
    delete process.env.DISCORD_CLIENT_SECRET;
});

test('isEnabled: thiếu client id hoặc secret thì tắt (UI ẩn nút)', () => {
    assert.equal(oauth.isEnabled({ clientId: '', clientSecret: '', redirect: 'https://x' }), false);
    assert.equal(oauth.isEnabled({ clientId: 'a', clientSecret: '', redirect: 'https://x' }), false);
    assert.equal(oauth.isEnabled({ clientId: 'a', clientSecret: 'b', redirect: '' }), false);
    assert.equal(oauth.isEnabled({ clientId: 'a', clientSecret: 'b', redirect: 'https://x' }), true);
});

test('đủ 3 env thì bật và authorize URL có state', () => {
    process.env.DISCORD_CLIENT_ID = 'client-id';
    process.env.DISCORD_CLIENT_SECRET = 'client-secret';
    process.env.DISCORD_OAUTH_REDIRECT = 'https://example.com/api/auth/discord/callback';
    try {
        assert.equal(oauth.config().enabled, true);
        const url = new URL(oauth.authorizeUrl('state-abc'));
        assert.equal(url.origin + url.pathname, 'https://discord.com/oauth2/authorize');
        assert.equal(url.searchParams.get('scope'), 'identify');
        assert.equal(url.searchParams.get('state'), 'state-abc');
        assert.equal(url.searchParams.get('client_id'), 'client-id');
        // Không lộ secret trong URL.
        assert.equal(url.toString().includes('client-secret'), false);
    } finally {
        clearEnv();
    }
});

test('state dùng 1 lần và hết hạn sau 10 phút', async () => {
    const state = await oauth.createState();
    assert.equal(await oauth.consumeState(state), true);
    assert.equal(await oauth.consumeState(state), false);

    const expired = await oauth.createState();
    await db.setKv(oauth.STATE_PREFIX + expired, JSON.stringify({ at: Date.now() - oauth.STATE_TTL_MS - 1 }));
    assert.equal(await oauth.consumeState(expired), false);

    assert.equal(await oauth.consumeState('khong-ton-tai'), false);
});

test('sanitizeUsername: tên hợp lệ 3-24 ký tự, fallback discord_<id>', () => {
    const name = oauth.sanitizeUsername('Nguyễn Văn A', '123456789');
    assert.match(name, /^[a-zA-Z0-9_]{3,24}$/);
    assert.equal(name, 'Nguyen_Van_A');
    const fallback = oauth.sanitizeUsername('...', '123456789');
    assert.match(fallback, /^discord_\d{6}$/);
});
