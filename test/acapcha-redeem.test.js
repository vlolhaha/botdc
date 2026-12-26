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

async function post(routePath, body) {
    const res = await fetch(baseUrl + routePath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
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
