const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `acapcha-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
delete process.env.CAPTCHA_HMAC_KEY;

const acapcha = require('../acapcha');
const db = require('../database');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

const IP = '203.0.113.9';
const FP = {
    screen: '1920x1080x24',
    timezone: 'Asia/Ho_Chi_Minh',
    language: 'vi-VN',
    cores: '8',
    memory: '8',
    platform: 'Linux x86_64',
};
const FP_OTHER = {
    screen: '800x600x16',
    timezone: 'America/New_York',
    language: 'en-US',
    cores: '2',
    memory: '2',
    platform: 'Win32',
};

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

async function challengeFor(deviceId, purpose = 'login') {
    const challenge = await acapcha.createChallenge({ purpose, ip: IP, deviceId, mode: 'drag' });
    const raw = await db.getKv(acapcha.KV_PREFIX + sha256Hex(challenge.token));
    const record = JSON.parse(raw);
    return { challenge, record };
}

/** Đường kéo mượt kết thúc đúng tâm lỗ để dragReason chấp nhận. */
function dragTraceTo(target) {
    const clamp = (value, max) => Math.max(0, Math.min(max, value));
    // Xuất phát từ phía đối diện để đường kéo luôn đủ dài, bất kể lỗ nằm đâu.
    const start = {
        x: clamp(target.x < 150 ? target.x + 150 : target.x - 150, 300),
        y: clamp(target.y < 60 ? target.y + 90 : target.y - 90, 120),
    };
    const steps = 24;
    const points = [];
    for (let i = 0; i <= steps; i++) {
        const ratio = i / steps;
        points.push({
            x: clamp(start.x + (target.x - start.x) * ratio + Math.sin(i) * 1.5, 300),
            y: clamp(start.y + (target.y - start.y) * ratio + Math.cos(i) * 1.2, 120),
            t: i * 35,
        });
    }
    const last = points[points.length - 1];
    last.x = target.x;
    last.y = target.y;
    return points;
}

async function registerAndChallenge(deviceId, keyPair, fingerprint = FP) {
    const registered = await acapcha.registerDeviceKey({ deviceId, publicJwk: keyPair.publicJwk, fingerprint });
    assert.equal(registered.ok, true, registered.reason);
    return challengeFor(deviceId);
}

test('đăng ký khoá + ký đúng thì xác minh thành công và cấp proof HMAC', async () => {
    const deviceId = `dev-ok-${Date.now()}`;
    const keyPair = makeKeyPair();
    const { challenge, record } = await registerAndChallenge(deviceId, keyPair);
    assert.ok(challenge.nonce, 'challenge phải trả nonce');
    assert.ok(Number.isFinite(challenge.serverNow));

    const ts = Date.now();
    const result = await acapcha.verifyChallenge({
        token: challenge.token,
        purpose: 'login',
        ip: IP,
        deviceId,
        trace: dragTraceTo(record.targets[0]),
        signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts,
        fingerprint: FP,
    });
    assert.equal(result.ok, true, result.reason);

    const payload = await acapcha.verifyToken(result.proof);
    assert.ok(payload, 'proof phải hợp lệ');
    assert.equal(payload.act, 'login');
    assert.equal(payload.sub, sha256Hex(deviceId));
    assert.ok(payload.exp > Date.now());
});

test('chữ ký bằng khoá khác bị từ chối', async () => {
    const deviceId = `dev-wrong-${Date.now()}`;
    const keyPair = makeKeyPair();
    const other = makeKeyPair();
    const { challenge, record } = await registerAndChallenge(deviceId, keyPair);
    const ts = Date.now();
    const result = await acapcha.verifyChallenge({
        token: challenge.token,
        purpose: 'login',
        ip: IP,
        deviceId,
        trace: dragTraceTo(record.targets[0]),
        signature: sign(other.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts,
        fingerprint: FP,
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Chữ ký captcha không hợp lệ/);
});

test('ts quá cũ (ngoài 60 giây) bị từ chối', async () => {
    const deviceId = `dev-exp-${Date.now()}`;
    const keyPair = makeKeyPair();
    const { challenge, record } = await registerAndChallenge(deviceId, keyPair);
    const ts = Date.now() - 120000;
    const result = await acapcha.verifyChallenge({
        token: challenge.token,
        purpose: 'login',
        ip: IP,
        deviceId,
        trace: dragTraceTo(record.targets[0]),
        signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts,
        fingerprint: FP,
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Chữ ký captcha đã hết hạn/);
});

test('fingerprint khác nhiều thì bị từ chối, khác 1 trường vẫn qua', async () => {
    const deviceId = `dev-fp-${Date.now()}`;
    const keyPair = makeKeyPair();
    const { challenge, record } = await registerAndChallenge(deviceId, keyPair);
    const ts = Date.now();
    const result = await acapcha.verifyChallenge({
        token: challenge.token,
        purpose: 'login',
        ip: IP,
        deviceId,
        trace: dragTraceTo(record.targets[0]),
        signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts,
        fingerprint: FP_OTHER,
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Dấu vết trình duyệt không khớp/);

    // Hàm thuần: 5/6 trường khớp = 0.83 >= 0.7.
    const saved = { screen: sha256Hex(FP.screen), timezone: sha256Hex(FP.timezone), language: sha256Hex(FP.language), cores: sha256Hex(FP.cores), memory: sha256Hex(FP.memory), platform: sha256Hex(FP.platform) };
    assert.equal(acapcha._fingerprintSimilarity(saved, FP), 1);
    assert.ok(acapcha._fingerprintSimilarity(saved, { ...FP, language: 'en-US' }) >= acapcha.FP_MATCH_MIN);
    assert.equal(acapcha._fingerprintSimilarity(saved, FP_OTHER), 0);
});

test('chống replay: cùng đường kéo không dùng được lần 2 trong 24h', async () => {
    const deviceId = `dev-replay-${Date.now()}`;
    const keyPair = makeKeyPair();
    const first = await registerAndChallenge(deviceId, keyPair);
    const trace = dragTraceTo(first.record.targets[0]);
    const signFirst = (challenge, nonce) => {
        const ts = Date.now();
        return { ts, signature: sign(keyPair.privateKey, `${challenge.token}.${nonce}.${ts}`) };
    };
    const ok = await acapcha.verifyChallenge({
        token: first.challenge.token, purpose: 'login', ip: IP, deviceId, trace,
        ...signFirst(first.challenge, first.challenge.nonce), fingerprint: FP,
    });
    assert.equal(ok.ok, true, ok.reason);

    // Challenge mới nhưng mục tiêu giữ nguyên để cùng đường kéo vẫn "hợp lệ về hình dạng".
    const second = await challengeFor(deviceId);
    second.record.targets = first.record.targets;
    await db.setKv(acapcha.KV_PREFIX + sha256Hex(second.challenge.token), JSON.stringify(second.record));
    const replayed = await acapcha.verifyChallenge({
        token: second.challenge.token, purpose: 'login', ip: IP, deviceId, trace,
        ...signFirst(second.challenge, second.challenge.nonce), fingerprint: FP,
    });
    assert.equal(replayed.ok, false);
    assert.match(replayed.reason, /Đường vẽ đã được dùng/);
});

test('thiết bị chưa đăng ký khoá: vẫn xác minh như cũ (backward compatible)', async () => {
    const deviceId = `dev-nokey-${Date.now()}`;
    const { challenge, record } = await challengeFor(deviceId);
    const result = await acapcha.verifyChallenge({
        token: challenge.token, purpose: 'login', ip: IP, deviceId,
        trace: dragTraceTo(record.targets[0]),
    });
    assert.equal(result.ok, true, result.reason);
});

test('proof HMAC: sửa chữ ký thì verifyToken trả null', async () => {
    const deviceId = `dev-hmac-${Date.now()}`;
    const keyPair = makeKeyPair();
    const { challenge, record } = await registerAndChallenge(deviceId, keyPair);
    const ts = Date.now();
    const result = await acapcha.verifyChallenge({
        token: challenge.token, purpose: 'login', ip: IP, deviceId,
        trace: dragTraceTo(record.targets[0]),
        signature: sign(keyPair.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts, fingerprint: FP,
    });
    assert.equal(result.ok, true, result.reason);
    assert.ok(await acapcha.verifyToken(result.proof));
    const parts = result.proof.split('.');
    const tampered = `${parts[0]}.${parts[1].slice(0, -2)}AA`;
    assert.equal(await acapcha.verifyToken(tampered), null);
    assert.equal(await acapcha.verifyToken('không-phải-token'), null);
});

test('trust score: chấm điểm và chia mức đúng ngưỡng', () => {
    // Trung tính (không tín hiệu) = 50 -> standard.
    assert.equal(acapcha.computeTrust({}), 50);
    assert.equal(acapcha.challengeLevel(50), 'standard');

    // Đầy đủ tín hiệu tốt: 50 + 20 + 7 + 8 + 10 + 10 = 105 -> kẹp 100 -> light.
    const trusted = acapcha.computeTrust({
        accountAgeDays: 365, emailVerified: true, phoneVerified: true, passkey: true,
        ipType: 'residential', accountsOnIp: 1, accountsOnKey: 1, fpSimilarity: 0.95, failures7d: 0,
    });
    assert.equal(trusted, 100);
    assert.equal(acapcha.challengeLevel(trusted), 'light');

    // 50 + 14 + 7 + 8 - 12 = 67 -> standard.
    const mid = acapcha.computeTrust({ accountAgeDays: 30, emailVerified: true, ipType: 'mobile', failures7d: 3 });
    assert.equal(mid, 67);
    assert.equal(acapcha.challengeLevel(mid), 'standard');

    // Tín hiệu xấu dồn dập -> 0 -> deny.
    const bad = acapcha.computeTrust({
        abuseFlags: ['spam', 'multi-account'], failures7d: 20, ipType: 'tor',
        accountsOnIp: 12, accountsOnKey: 7, accountAgeDays: 0,
    });
    assert.equal(bad, 0);
    assert.equal(acapcha.challengeLevel(bad), 'deny');

    // Biên mức: 49/50, 79/80.
    assert.equal(acapcha.challengeLevel(49), 'strict');
    assert.equal(acapcha.challengeLevel(50), 'standard');
    assert.equal(acapcha.challengeLevel(79), 'standard');
    assert.equal(acapcha.challengeLevel(80), 'light');
    assert.equal(acapcha.challengeLevel(89), 'light');
    assert.equal(acapcha.challengeLevel(90), 'light');
});

test('đăng ký khoá khác bị chặn, nhưng rotate=true thì thay được và chữ ký mới hợp lệ', async () => {
    const deviceId = `dev-rotate-${Date.now()}`;
    const first = makeKeyPair();
    const second = makeKeyPair();

    const registered = await acapcha.registerDeviceKey({ deviceId, publicJwk: first.publicJwk });
    assert.equal(registered.ok, true, registered.reason);

    // Mặc định: không cho đổi khoá (chống chiếm thiết bị).
    const blocked = await acapcha.registerDeviceKey({ deviceId, publicJwk: second.publicJwk });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /đã đăng ký khoá khác/);

    // Client mất private key (xoá IndexedDB) -> được phép rotate.
    const rotated = await acapcha.registerDeviceKey({ deviceId, publicJwk: second.publicJwk, rotate: true });
    assert.equal(rotated.ok, true, rotated.reason);
    assert.ok(rotated.kid, 'rotate phải trả kid của khoá mới');

    // Sau khi rotate, chữ ký của khoá mới phải qua và khoá cũ bị từ chối.
    const { challenge, record } = await challengeFor(deviceId);
    const ts = Date.now();
    const fresh = await acapcha.verifyChallenge({
        token: challenge.token, purpose: 'login', ip: IP, deviceId,
        trace: dragTraceTo(record.targets[0]),
        signature: sign(second.privateKey, `${challenge.token}.${challenge.nonce}.${ts}`),
        ts, fingerprint: FP,
    });
    assert.equal(fresh.ok, true, fresh.reason);

    const second2 = await challengeFor(deviceId);
    const ts2 = Date.now();
    const old = await acapcha.verifyChallenge({
        token: second2.challenge.token, purpose: 'login', ip: IP, deviceId,
        trace: dragTraceTo(second2.record.targets[0]),
        signature: sign(first.privateKey, `${second2.challenge.token}.${second2.challenge.nonce}.${ts2}`),
        ts: ts2, fingerprint: FP,
    });
    assert.equal(old.ok, false);
    assert.match(old.reason, /Chữ ký captcha không hợp lệ/);
});
