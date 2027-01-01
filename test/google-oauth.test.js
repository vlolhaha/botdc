const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `google-oauth-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const oauth = require('../google-oauth');
const db = require('../database');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

function clearEnv() {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_REDIRECT;
    delete process.env.GOOGLE_OAUTH_AUTHORIZE_URL;
    delete process.env.GOOGLE_OAUTH_TOKEN_URL;
    delete process.env.GOOGLE_OAUTH_USERINFO_URL;
}

test('mặc định: dùng client id công khai nhưng KHÔNG có secret; enabled = false', () => {
    clearEnv();
    const cfg = oauth.config();
    assert.equal(cfg.clientId, oauth.DEFAULT_CLIENT_ID);
    assert.equal(cfg.clientSecret, '');
    assert.equal(cfg.redirect, oauth.OFFICIAL_REDIRECT);
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.redirect, oauth.OFFICIAL_REDIRECT);
});

test('redirect: env ưu tiên, localhost dev dựng từ host hiện tại', () => {
    clearEnv();
    const req = { get: () => 'localhost:3000' };
    assert.equal(oauth.resolveRedirect(req), 'http://localhost:3000/api/auth/google/callback');
    assert.equal(oauth.resolveRedirect(), oauth.OFFICIAL_REDIRECT);
    assert.equal(oauth.OFFICIAL_REDIRECT, 'https://asynctas.cc.cd/api/auth/google/callback');
    process.env.GOOGLE_OAUTH_REDIRECT = 'https://x.test/cb';
    try {
        assert.equal(oauth.resolveRedirect(req), 'https://x.test/cb');
    } finally {
        delete process.env.GOOGLE_OAUTH_REDIRECT;
    }
});

test('authorize + exchangeCode dùng CÙNG redirect_uri (khớp Google Cloud Console)', async () => {
    clearEnv();
    process.env.GOOGLE_CLIENT_ID = 'client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
    try {
        const req = { get: () => 'asynctas.cc.cd' };
        const authorize = new URL(oauth.authorizeUrl('state-abc', req));
        assert.equal(authorize.searchParams.get('redirect_uri'), oauth.OFFICIAL_REDIRECT);

        // Host lạ (không phải localhost) vẫn dùng domain chính thức.
        const other = { get: () => 'preview.example.net' };
        assert.equal(new URL(oauth.authorizeUrl('state-abc', other)).searchParams.get('redirect_uri'), oauth.OFFICIAL_REDIRECT);

        const originalFetch = global.fetch;
        let sent = null;
        global.fetch = async (url, opts) => {
            sent = new URLSearchParams(String(opts.body));
            return { ok: true, json: async () => ({ access_token: 'token-test', id_token: 'idtoken-test' }) };
        };
        try {
            assert.deepEqual(await oauth.exchangeCode('code-test', req), { accessToken: 'token-test', idToken: 'idtoken-test' });
        } finally {
            global.fetch = originalFetch;
        }
        assert.equal(sent.get('redirect_uri'), oauth.OFFICIAL_REDIRECT);
        assert.equal(sent.get('code'), 'code-test');
        assert.equal(sent.get('client_id'), 'client-id');
        assert.equal(sent.get('client_secret'), 'client-secret');
        assert.equal(sent.get('grant_type'), 'authorization_code');
    } finally {
        clearEnv();
    }
});

test('isEnabled: thiếu client id hoặc secret thì tắt (UI ẩn nút)', () => {
    assert.equal(oauth.isEnabled({ clientId: '', clientSecret: '', redirect: 'https://x' }), false);
    assert.equal(oauth.isEnabled({ clientId: 'a', clientSecret: '', redirect: 'https://x' }), false);
    assert.equal(oauth.isEnabled({ clientId: 'a', clientSecret: 'b', redirect: '' }), false);
    assert.equal(oauth.isEnabled({ clientId: 'a', clientSecret: 'b', redirect: 'https://x' }), true);
});

test('đủ 3 env thì bật và authorize URL có state, không lộ secret', () => {
    process.env.GOOGLE_CLIENT_ID = 'client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
    process.env.GOOGLE_OAUTH_REDIRECT = 'https://example.com/api/auth/google/callback';
    try {
        assert.equal(oauth.config().enabled, true);
        const url = new URL(oauth.authorizeUrl('state-abc'));
        assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
        assert.equal(url.searchParams.get('scope'), 'openid email profile');
        assert.equal(url.searchParams.get('state'), 'state-abc');
        assert.equal(url.searchParams.get('client_id'), 'client-id');
        assert.equal(url.searchParams.get('prompt'), 'select_account');
        assert.equal(url.searchParams.get('redirect_uri'), 'https://example.com/api/auth/google/callback');
        // Không lộ secret trong URL.
        assert.equal(url.toString().includes('client-secret'), false);
    } finally {
        clearEnv();
    }
});

test('state dùng 1 lần và hết hạn sau 10 phút', async () => {
    const state = await oauth.createState();
    assert.match(state, /^[a-f0-9]{32,64}$/);
    assert.equal(await oauth.consumeState(state), true);
    assert.equal(await oauth.consumeState(state), false);

    const expired = await oauth.createState();
    await db.setKv(oauth.STATE_PREFIX + expired, JSON.stringify({ at: Date.now() - oauth.STATE_TTL_MS - 1 }));
    assert.equal(await oauth.consumeState(expired), false);

    assert.equal(await oauth.consumeState('khong-ton-tai'), false);
    assert.equal(await oauth.consumeState('not-hex!!!'), false);
});

test('sanitizeUsername: bỏ dấu/tiếng Việt, 3-24 ký tự, fallback google_<id>', () => {
    const name = oauth.sanitizeUsername('Nguyễn Văn A', '1234567890123456');
    assert.match(name, /^[a-zA-Z0-9_]{3,24}$/);
    assert.equal(name, 'Nguyen_Van_A');
    const fallback = oauth.sanitizeUsername('...', '1234567890123456');
    assert.match(fallback, /^google_\d{6}$/);
});

test('fetchUser: trả sub/name/email/picture, lỗi nếu thiếu sub', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ sub: 'google-sub-1', name: 'Nguyễn Văn A', email: 'a@example.com', picture: 'https://x.test/p.png' }),
    });
    try {
        const profile = await oauth.fetchUser('access-token');
        assert.equal(profile.id, 'google-sub-1');
        assert.equal(profile.email, 'a@example.com');
        assert.equal(profile.name, 'Nguyễn Văn A');
    } finally {
        global.fetch = originalFetch;
    }
    global.fetch = async () => ({ ok: true, json: async () => ({ name: 'x' }) });
    try {
        await assert.rejects(() => oauth.fetchUser('access-token'), /Google không trả user/);
    } finally {
        global.fetch = originalFetch;
    }
});
