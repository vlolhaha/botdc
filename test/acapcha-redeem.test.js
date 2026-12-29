const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `acapcha-redeem-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
delete process.env.CAPTCHA_HMAC_KEY;
delete process.env.CAPTCHA_PROOF_ENFORCE;
// server.js chỉ dựng app HTTP khi import, không listen/bật bot/đụng mạng.
process.env.DISABLE_BOT = '1';
process.env.DISABLE_CLOUD_STATUS_PROBE = '1';

const express = require('express');
const acapcha = require('../acapcha');
const db = require('../database');
const invites = require('../invites');
const { app: serverApp } = require('../server');

let server = null;
let baseUrl = '';

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

async function startServer() {
    if (server) return baseUrl;
    const app = express();
    // server.js dùng chung express app có sẵn middleware; ở đây chỉ cần router của nó.
    app.use(serverApp);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    return baseUrl;
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function makeKeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    return {
        privateKey,
        publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    };
}

/** Ký như WebCrypto: ECDSA SHA-256, chữ ký IEEE P1363 (r||s). */
function sign(privateKey, message) {
    return crypto.sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
}

async function post(routePath, body, cookie = '') {
    const res = await fetch(baseUrl + routePath, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data, res };
}

async function readRecord(token) {
    const raw = await db.getKv(acapcha.KV_PREFIX + sha256Hex(token));
    return raw ? JSON.parse(raw) : null;
}

async function setupDevice(deviceId) {
    const keyPair = makeKeyPair();
    const reg = await post('/redeem/acapcha/register', { deviceId, publicKey: keyPair.publicJwk });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.equal(reg.data.ok, true);
    return keyPair;
}

async function newChallenge(deviceId) {
    const res = await post('/redeem/acapcha/challenge', { deviceId });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.ok, true);
    const record = await readRecord(res.data.token);
    assert.ok(record, 'challenge phải được lưu trong KV');
    return { challenge: res.data, record };
}

test('precheck: xác minh đúng nhưng KHÔNG tiêu token, submit thật sau đó vẫn qua', async () => {
    await startServer();
    const deviceId = `redeem-pre-${Date.now()}`;
    const keyPair = await setupDevice(deviceId);
    const { challenge, record } = await newChallenge(deviceId);
    const selection = record.pick.cells;
    const ts = Date.now();
    const signature = sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`);
    const body = { token: challenge.token, deviceId, selection, signature, ts, precheck: true };

    const pre = await post('/redeem/acapcha/verify', body);
    assert.equal(pre.status, 200, JSON.stringify(pre.data));
    assert.equal(pre.data.precheck, true);
    assert.equal((await readRecord(challenge.token)).used, false, 'precheck không được đánh dấu used');

    const real = await post('/redeem/acapcha/verify', { ...body, precheck: false });
    assert.equal(real.status, 200, JSON.stringify(real.data));
    assert.ok(real.data.proof, 'submit thật phải trả proof');
    assert.ok(await acapcha.verifyToken(real.data.proof));
});

test('submit với chữ ký sai bị chặn và token không bị tiêu', async () => {
    await startServer();
    const deviceId = `redeem-badsig-${Date.now()}`;
    const keyPair = await setupDevice(deviceId);
    const other = makeKeyPair();
    const { challenge, record } = await newChallenge(deviceId);
    const ts = Date.now();
    const res = await post('/redeem/acapcha/verify', {
        token: challenge.token,
        deviceId,
        selection: record.pick.cells,
        signature: sign(other.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts,
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /Chữ ký captcha không hợp lệ/);
    assert.equal((await readRecord(challenge.token)).used, false, 'chữ ký sai không được tiêu token');
});

test('submit thiếu chữ ký khi thiết bị đã đăng ký khoá bị chặn', async () => {
    await startServer();
    const deviceId = `redeem-nosig-${Date.now()}`;
    await setupDevice(deviceId);
    const { challenge, record } = await newChallenge(deviceId);
    const res = await post('/redeem/acapcha/verify', {
        token: challenge.token,
        deviceId,
        selection: record.pick.cells,
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /Chữ ký captcha/);
});

test('replay: cùng lựa chọn cho challenge mới bị chặn', async () => {
    await startServer();
    const deviceId = `redeem-replay-${Date.now()}`;
    const keyPair = await setupDevice(deviceId);
    const first = await newChallenge(deviceId);
    const selection = first.record.pick.cells;
    const signWith = (challenge) => {
        const ts = Date.now();
        return { ts, signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`) };
    };

    const ok = await post('/redeem/acapcha/verify', {
        token: first.challenge.token, deviceId, selection, ...signWith(first.challenge),
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));

    // Challenge mới nhưng đáp án giữ nguyên để lựa chọn vẫn hợp lệ về nội dung.
    const second = await newChallenge(deviceId);
    second.record.pick = first.record.pick;
    await db.setKv(acapcha.KV_PREFIX + sha256Hex(second.challenge.token), JSON.stringify(second.record));

    const replayed = await post('/redeem/acapcha/verify', {
        token: second.challenge.token, deviceId, selection, ...signWith(second.challenge),
    });
    assert.equal(replayed.status, 400);
    assert.match(replayed.data.error, /Lựa chọn đã được dùng/);
});

test('token đã tiêu không dùng lại được lần 2', async () => {
    await startServer();
    const deviceId = `redeem-used-${Date.now()}`;
    const keyPair = await setupDevice(deviceId);
    const { challenge, record } = await newChallenge(deviceId);
    const ts = Date.now();
    const body = {
        token: challenge.token, deviceId, selection: record.pick.cells,
        signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`), ts,
    };
    assert.equal((await post('/redeem/acapcha/verify', body)).status, 200);
    const again = await post('/redeem/acapcha/verify', body);
    assert.equal(again.status, 400);
    assert.match(again.data.error, /đã được sử dụng/);
});

// ==================== /api/acapcha/precheck (web.js) ====================

/** Tạo challenge 'login' đúng IP mà request tới server nhìn thấy. */
async function newLoginChallenge(deviceId, keyPair) {
    await acapcha.registerDeviceKey({ deviceId, publicJwk: keyPair.publicJwk });
    const reg = await fetch(baseUrl + '/api/acapcha/precheck', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId, captchaToken: 'probe' }),
    });
    // IP thật của request: đọc từ challenge vừa tạo qua cùng đường HTTP.
    const challengeRes = await post('/api/acapcha/challenge', { deviceId, purpose: 'login' });
    assert.equal(challengeRes.status, 200, JSON.stringify(challengeRes.data));
    assert.equal(challengeRes.data.ok, true);
    void reg;
    const record = await readRecord(challengeRes.data.token);
    assert.ok(record && record.pick, 'challenge login phải là mode pick');
    return { challenge: challengeRes.data, record };
}

test('precheck web: ký đúng thì 200 và không tiêu token (gọi 2 lần vẫn 200)', async () => {
    await startServer();
    const deviceId = `web-pre-${Date.now()}`;
    const keyPair = makeKeyPair();
    const { challenge, record } = await newLoginChallenge(deviceId, keyPair);
    const ts = Date.now();
    const body = {
        deviceId,
        captchaToken: challenge.token,
        captchaSelection: record.pick.cells,
        captchaSignature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        captchaTs: ts,
    };
    const first = await post('/api/acapcha/precheck', body);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.precheck, true);
    assert.equal((await readRecord(challenge.token)).used, false, 'precheck không được đánh dấu used');

    const second = await post('/api/acapcha/precheck', body);
    assert.equal(second.status, 200, JSON.stringify(second.data));
});

test('precheck web: chữ ký bằng khoá khác bị chặn với acapchaRequired', async () => {
    await startServer();
    const deviceId = `web-badsig-${Date.now()}`;
    const keyPair = makeKeyPair();
    const other = makeKeyPair();
    const { challenge, record } = await newLoginChallenge(deviceId, keyPair);
    const ts = Date.now();
    const res = await post('/api/acapcha/precheck', {
        deviceId,
        captchaToken: challenge.token,
        captchaSelection: record.pick.cells,
        captchaSignature: sign(other.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        captchaTs: ts,
    });
    assert.equal(res.status, 400, JSON.stringify(res.data));
    assert.equal(res.data.acapchaRequired, true);
    assert.match(res.data.error, /Chữ ký captcha không hợp lệ/);
    assert.equal((await readRecord(challenge.token)).used, false);
});

// ==================== rotate khoá khi mất private key ====================

test('register: khoá khác bị chặn, rotate=true thì thay được (cả /api và /redeem)', async () => {
    await startServer();
    const deviceId = `rotate-${Date.now()}`;
    const first = makeKeyPair();
    const second = makeKeyPair();

    // /api/acapcha/register: đăng ký lần đầu rồi thử đổi khoá.
    const initial = await post('/api/acapcha/register', { deviceId, publicKey: first.publicJwk });
    assert.equal(initial.status, 200, JSON.stringify(initial.data));
    const blocked = await post('/api/acapcha/register', { deviceId, publicKey: second.publicJwk });
    assert.equal(blocked.status, 400, JSON.stringify(blocked.data));
    assert.match(blocked.data.error, /đã đăng ký khoá khác/);

    // /redeem/acapcha/register: rotate rõ ràng thì thay khoá và ký được ngay.
    const rotated = await post('/redeem/acapcha/register', { deviceId, publicKey: second.publicJwk, rotate: true });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
    assert.ok(rotated.data.kid);

    const { challenge, record } = await newChallenge(deviceId);
    const ts = Date.now();
    const signed = await post('/redeem/acapcha/verify', {
        token: challenge.token,
        deviceId,
        selection: record.pick.cells,
        signature: sign(second.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts,
    });
    assert.equal(signed.status, 200, JSON.stringify(signed.data));
    assert.ok(signed.data.proof);
});

test('rotate giữ nguyên khi không gửi cờ: client cũ không tự thay khoá', async () => {
    await startServer();
    const deviceId = `rotate-strict-${Date.now()}`;
    const first = makeKeyPair();
    const second = makeKeyPair();
    assert.equal((await post('/redeem/acapcha/register', { deviceId, publicKey: first.publicJwk })).status, 200);
    const again = await post('/redeem/acapcha/register', { deviceId, publicKey: first.publicJwk });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.equal(again.data.kid, (await post('/api/acapcha/register', { deviceId, publicKey: first.publicJwk })).data.kid);
    const blocked = await post('/redeem/acapcha/register', { deviceId, publicKey: second.publicJwk, rotate: '0' });
    assert.equal(blocked.status, 400, JSON.stringify(blocked.data));
});

// ==================== Xác minh trình duyệt trên /redeem ====================

async function createRedeemSession(provider = 'link4m') {
    const sid = crypto.randomBytes(8).toString('hex');
    const userId = `u-browser-${sid}`;
    await db.createSession(sid, userId, provider);
    await db.setKv(`redeem_meta:${sid}`, JSON.stringify({ browserId: null, theme: 'bubble', webUrl: baseUrl }));
    return { sid, userId };
}

function browserCookieFrom(res) {
    const cookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie') || ''];
    const hit = cookies.find(c => c.startsWith('asynctas_browser='));
    return hit ? hit.split(';')[0] : '';
}

async function twoProofs(deviceId) {
    const keyPair = await setupDevice(deviceId);
    const proofs = [];
    for (let i = 0; i < 2; i++) {
        const { challenge, record } = await newChallenge(deviceId);
        const ts = Date.now();
        const sig = sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`);
        const res = await post('/redeem/acapcha/verify', {
            token: challenge.token, deviceId, selection: record.pick.cells,
            signature: sig, ts, fingerprint: {
                screen: '390x844x24', timezone: 'Asia/Ho_Chi_Minh|420',
                language: 'vi-VN', cores: '8', memory: '0', platform: 'Linux armv8l',
            },
        });
        assert.equal(res.status, 200, JSON.stringify(res.data));
        proofs.push(res.data.proof);
    }
    return proofs;
}

test('trang /redeem inline script parse được (không lỗi regex làm nút vô hứng)', async () => {
    await startServer();
    const { sid } = await createRedeemSession();
    const html = await (await fetch(`${baseUrl}/redeem?sid=${sid}`)).text();
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
    assert.ok(scripts.length >= 2, 'phải có script chủ động + script xử lý nút');
    const { Script } = require('node:vm');
    for (const body of scripts) {
        assert.doesNotThrow(() => new Script(body), 'inline script trên /redeem phải parse được');
    }
    assert.match(scripts[scripts.length - 1], /capLocalKid/, 'phải giữ hàm tính kid trên trang redeem');
});

test('bot xem trước link gán browserId khác: người thật vẫn xác minh và nhận xu được', async () => {
    await startServer();
    const { sid, userId } = await createRedeemSession();
    // Giả lập link bị Discord/Telegram preview mở trước với cookie/browserId lạ.
    await db.setKv(`redeem_meta:${sid}`, JSON.stringify({
        browserId: 'preview-bot-browser', theme: 'bubble', webUrl: baseUrl,
    }));
    const before = await db.getCoins(userId);

    const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
    assert.equal(page.status, 200);
    const cookie = browserCookieFrom(page);
    assert.ok(cookie, '/redeem phải gắn cookie trình duyệt');
    assert.notEqual(cookie, 'asynctas_browser=preview-bot-browser');

    const verify = await post('/redeem/verify', { sid }, cookie);
    assert.equal(verify.status, 200, JSON.stringify(verify.data));

    const proofs = await twoProofs(`browser-recover-${Date.now()}`);
    const claim = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
    assert.equal(claim.status, 200, JSON.stringify(claim.data));
    assert.ok(claim.data.newBalance > before);
});

test('chưa xác minh trình duyệt thì không claim; sau /redeem/verify thì claim được', async () => {
    await startServer();
    const { sid } = await createRedeemSession();
    const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
    const cookie = browserCookieFrom(page);
    const proofs = await twoProofs(`browser-lock-${Date.now()}`);

    const blocked = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
    assert.equal(blocked.status, 403);
    assert.match(blocked.data.error, /Xác minh trình duyệt thất bại/);

    const verify = await post('/redeem/verify', { sid }, cookie);
    assert.equal(verify.status, 200);
    const claim = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
    assert.equal(claim.status, 200, JSON.stringify(claim.data));
});

test('publisher redeem page renders its task without throwing on an undefined browser id', async () => {
    await startServer();
    const { sid } = await createRedeemSession('publisher');
    const original = db.listAdvertisersTasks;
    db.listAdvertisersTasks = async () => [{
        id: 'task-redeem-test', target_url: 'https://example.com', image_url: '',
        user_limit: 0, completed: 0, created_at: new Date().toISOString(),
    }];
    try {
        const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Mở nhiệm vụ quảng cáo/);
    } finally { db.listAdvertisersTasks = original; }
});

test('xác minh trình duyệt báo lưu thất bại thay vì thành công giả', async () => {
    await startServer();
    const { sid } = await createRedeemSession();
    const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
    const cookie = browserCookieFrom(page);
    const originalSetKv = db.setKv;
    db.setKv = async (key, value) => {
        if (key === `redeem_meta:${sid}`) throw new Error('test KV failure');
        return originalSetKv(key, value);
    };
    try {
        const verify = await post('/redeem/verify', { sid }, cookie);
        assert.equal(verify.status, 503);
        assert.match(verify.data.error, /Không lưu được xác minh trình duyệt/);
    } finally { db.setKv = originalSetKv; }
});

test('hai claim đồng thời cùng link chỉ cộng xu một lần', async () => {
    await startServer();
    const { sid, userId } = await createRedeemSession();
    const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
    const cookie = browserCookieFrom(page);
    const verify = await post('/redeem/verify', { sid }, cookie);
    assert.equal(verify.status, 200);
    const before = await db.getCoins(userId);
    const [proofsA, proofsB] = await Promise.all([
        twoProofs(`browser-race-a-${Date.now()}`),
        twoProofs(`browser-race-b-${Date.now()}`),
    ]);
    const results = await Promise.all([
        post('/redeem/claim', { sid, captchaProofs: proofsA }, cookie),
        post('/redeem/claim', { sid, captchaProofs: proofsB }, cookie),
    ]);
    assert.equal(results.filter(result => result.status === 200).length, 1, JSON.stringify(results.map(r => r.data)));
    assert.equal(await db.getCoins(userId), before + 409);
});

test('reward lookup lỗi tạm thời không tiêu proof hoặc link session', async () => {
    await startServer();
    const { sid, userId } = await createRedeemSession();
    const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
    const cookie = browserCookieFrom(page);
    const verify = await post('/redeem/verify', { sid }, cookie);
    assert.equal(verify.status, 200);
    const proofs = await twoProofs(`browser-retry-${Date.now()}`);
    const before = await db.getCoins(userId);

    const original = invites.linkRewardFor;
    invites.linkRewardFor = async () => { throw new Error('temporary reward lookup failure'); };
    try {
        const failed = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
        assert.equal(failed.status, 500);
    } finally { invites.linkRewardFor = original; }

    const payload = await acapcha.verifyToken(proofs[0]);
    assert.ok(payload);
    assert.equal(await db.getKv('acapcha:proof:jti:' + sha256Hex(payload.jti)), null, 'lookup failure must happen before proof consumption');
    assert.ok(await db.getSession(sid), 'failed lookup must leave the redeem session available');

    const retry = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(retry.data.newBalance, before + 409);
});

test('cộng xu lỗi tạm thời không tiêu proof, thử lại vẫn nhận xu', async () => {
    await startServer();
    const { sid, userId } = await createRedeemSession();
    const page = await fetch(`${baseUrl}/redeem?sid=${sid}`);
    const cookie = browserCookieFrom(page);
    const verify = await post('/redeem/verify', { sid }, cookie);
    assert.equal(verify.status, 200);
    const proofs = await twoProofs(`browser-credit-fail-${Date.now()}`);
    const before = await db.getCoins(userId);

    const original = db.updateCoins;
    let failedOnce = false;
    db.updateCoins = async (...args) => {
        if (!failedOnce) { failedOnce = true; throw new Error('temporary coin credit failure'); }
        return original(...args);
    };
    try {
        const failed = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
        assert.equal(failed.status, 500);
    } finally { db.updateCoins = original; }

    const payload = await acapcha.verifyToken(proofs[0]);
    assert.ok(payload);
    assert.equal(await db.getKv('acapcha:proof:jti:' + sha256Hex(payload.jti)), null, 'credit failure must leave proofs usable');
    assert.ok(await db.getSession(sid), 'credit failure must restore the redeem session');

    const retry = await post('/redeem/claim', { sid, captchaProofs: proofs }, cookie);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(retry.data.newBalance, before + 409);
});

test('cookie trình duyệt bị encode sai không làm lỗi 500', async () => {
    await startServer();
    const { sid } = await createRedeemSession();
    const res = await fetch(`${baseUrl}/redeem?sid=${sid}`, {
        headers: { cookie: 'asynctas_browser=%E0%A4%A' },
    });
    assert.equal(res.status, 200);
});

test('redeem captcha: đổi IP giữa lúc tạo và lúc xác minh vẫn qua', async () => {
    await startServer();
    const deviceId = `redeem-ip-${Date.now()}`;
    const keyPair = await setupDevice(deviceId);
    const { challenge, record } = await newChallenge(deviceId); // IP 127.0.0.1 từ post()
    const ts = Date.now();
    const res = await fetch(`${baseUrl}/redeem/acapcha/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.99' },
        body: JSON.stringify({
            token: challenge.token, deviceId, selection: record.pick.cells,
            signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`), ts,
        }),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.ok(data.proof);
});
