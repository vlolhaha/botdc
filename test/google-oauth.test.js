const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `gis-oauth-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.NODE_ENV = 'test';

const oauth = require('../google-oauth');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

function clearEnv() {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_TOKENINFO_URL;
}

test('mặc định: client id công khai, enabled = true (GIS không cần secret)', () => {
    clearEnv();
    const cfg = oauth.config();
    assert.equal(cfg.clientId, oauth.DEFAULT_CLIENT_ID);
    assert.equal(cfg.enabled, true);
    assert.equal(oauth.isEnabled(), true);
});

test('verifyIdToken: hợp lệ -> profile', async () => {
    clearEnv();
    const originalFetch = global.fetch;
    let calledUrl = '';
    global.fetch = async (url) => {
        calledUrl = String(url);
        return {
            ok: true,
            json: async () => ({
                sub: 'google-sub-1', email: 'a@example.com', email_verified: 'true',
                name: 'Nguyễn Văn A', picture: '', aud: oauth.DEFAULT_CLIENT_ID,
            }),
        };
    };
    try {
        const profile = await oauth.verifyIdToken('fake-token');
        assert.equal(profile.id, 'google-sub-1');
        assert.equal(profile.email, 'a@example.com');
        assert.equal(profile.name, 'Nguyễn Văn A');
        assert.match(calledUrl, /id_token=fake-token/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('verifyIdToken: aud sai -> throw', async () => {
    clearEnv();
    const originalFetch = global.fetch;
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ sub: 'x', email: 'x@example.com', email_verified: 'true', aud: 'other-client' }),
    });
    try {
        await assert.rejects(() => oauth.verifyIdToken('t'), /không dành cho ứng dụng/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('verifyIdToken: HTTP lỗi -> throw', async () => {
    clearEnv();
    const originalFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({}) });
    try {
        await assert.rejects(() => oauth.verifyIdToken('t'), /không hợp lệ/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('verifyIdToken: email chưa verify -> throw', async () => {
    clearEnv();
    const originalFetch = global.fetch;
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ sub: 'x', email: 'x@example.com', email_verified: 'false', aud: oauth.DEFAULT_CLIENT_ID }),
    });
    try {
        await assert.rejects(() => oauth.verifyIdToken('t'), /chưa được xác minh/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('verifyIdToken: thiếu sub -> throw', async () => {
    clearEnv();
    const originalFetch = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => ({ aud: oauth.DEFAULT_CLIENT_ID }) });
    try {
        await assert.rejects(() => oauth.verifyIdToken('t'), /không hợp lệ/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('verifyIdToken: thiếu credential -> throw', async () => {
    clearEnv();
    await assert.rejects(() => oauth.verifyIdToken(''), /Thiếu credential/);
});

test('sanitizeUsername: bỏ dấu/tiếng Việt, 3-24 ký tự, fallback google_<id>', () => {
    const name = oauth.sanitizeUsername('Nguyễn Văn A', '1234567890123456');
    assert.match(name, /^[a-zA-Z0-9_]{3,24}$/);
    assert.equal(name, 'Nguyen_Van_A');
    const fallback = oauth.sanitizeUsername('...', '1234567890123456');
    assert.match(fallback, /^google_\d{6}$/);
});
