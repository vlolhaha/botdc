const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `cm-ug-proxy-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const UG = require('../cloud-manager/ugphone');
const router = require('../cloud-manager/router');
const utils = require('../public/cloud-manager-utils');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const publicKeyB64 = publicKey.replace(/-----[^-]+-----|\s+/g, '');

const cookie = {
    'UGPHONE-Token': 'tok-123',
    'UGPHONE-ID': 'id-456',
    'UGPHONE-PUBLICKEY': publicKeyB64,
    ugBrowserId: 'browser-1',
};

function encryptCbc(data, secret) {
    const key = crypto.createHash('sha256').update(secret).digest();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, body]).toString('base64');
}

function decryptSentSecret(secretPkey) {
    return crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(secretPkey, 'base64'),
    ).toString('utf8');
}

test('direct: gọi thẳng ugphone.com/api/apiv1 theo đúng giao thức portal (không cần meows)', async () => {
    let captured = null;
    const request = async (targetUrl, options, extra) => {
        captured = { targetUrl, options, extra };
        const sent = JSON.parse(options.body);
        const secret = decryptSentSecret(sent.secret_pkey);
        assert.equal(secret.length, 32);
        assert.equal(sent.nonce.length, 13);
        assert.notEqual(secret, sent.nonce);
        assert.equal(
            sent.sign,
            crypto.createHash('md5')
                .update(`${sent.timestamp}${sent.nonce}id-456tok-123`)
                .digest('hex'),
        );
        assert.equal(options.headers['login-id'], 'id-456');
        assert.equal(options.headers['access-token'], 'tok-123');
        assert.equal(options.headers['terminal'], 'web');
        assert.equal(options.headers['web-fingerprint'], Buffer.from('browser-1').toString('base64'));
        assert.equal(options.headers['update-date'], '1798440836965');
        assert.equal(options.headers.Origin, 'https://www.ugphone.com');
        assert.equal(options.headers.Referer, 'https://www.ugphone.com/toc-portal/');
        assert.equal(options.headers.Cookie, undefined);
        const encrypted = encryptCbc({ list: [{ service_id: 'svc-1' }] }, secret);
        return {
            ok: true,
            status: 200,
            source: 'direct',
            raw: JSON.stringify({ code: 2001, data: encrypted }),
        };
    };

    const res = await UG.deviceList(cookie, { request });

    assert.equal(captured.targetUrl, 'https://www.ugphone.com/api/apiv1/device/deviceList');
    assert.equal(captured.extra.includeWww, false);
    assert.equal(JSON.parse(captured.options.body).limit, 100);
    assert.equal(res.code, 200);
    assert.equal(res.data.list[0].service_id, 'svc-1');
});

test('direct: actionDevice device_apply giải mã 2001 đúng', async () => {
    const request = async (targetUrl, options) => {
        assert.equal(targetUrl, 'https://www.ugphone.com/api/apiv1/device/actionDevice');
        const sent = JSON.parse(options.body);
        assert.equal(sent.action_type, 'device_apply');
        assert.equal(sent.service_id, 'svc-1');
        const secret = decryptSentSecret(sent.secret_pkey);
        return {
            ok: true, status: 200, source: 'direct',
            raw: JSON.stringify({ code: 2001, data: encryptCbc({ code: '200', resultInfo: { sessionId: 's1' } }, secret) }),
        };
    };
    const res = await UG.actionDevice(cookie, 'svc-1', 'device_apply', { request });
    assert.equal(res.data.code, '200');
    assert.equal(res.data.resultInfo.sessionId, 's1');
});

test('direct: thiếu UGPHONE-Token/ID/PUBLICKEY báo đúng nguyên nhân, không gọi mạng', async () => {
    let called = false;
    const request = async () => { called = true; return { ok: true, status: 200, raw: '{}' }; };
    await assert.rejects(
        () => UG.deviceList({ 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i' }, { request }),
        (err) => {
            assert.equal(err.kind, 'ug_cookie');
            assert.match(err.message, /UGPHONE-PUBLICKEY/);
            return true;
        },
    );
    await assert.rejects(
        () => UG.deviceList({}, { request }),
        (err) => {
            assert.equal(err.kind, 'ug_cookie');
            assert.match(err.message, /UGPHONE-Token/);
            return true;
        },
    );
    assert.equal(called, false);
});

test('direct: UGPhone trả mã hết phiên 500506 → kind ug_session', async () => {
    const request = async () => ({
        ok: true, status: 200, source: 'direct',
        raw: JSON.stringify({ code: 500506, msg: 'Đăng nhập đã hết hạn, xin vui lòng đăng nhập lại' }),
    });
    await assert.rejects(
        () => UG.deviceList(cookie, { request }),
        (err) => {
            assert.equal(err.kind, 'ug_session');
            assert.match(err.message, /Đăng nhập lại Cloud Phone/);
            return true;
        },
    );
});

test('direct: defaultFetch đọc đúng ok/status từ Response (không mất do getter trên prototype)', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ code: 500506, msg: 'Đăng nhập đã hết hạn' }),
    });
    try {
        await assert.rejects(
            () => UG.deviceList(cookie),
            (err) => {
                assert.equal(err.kind, 'ug_session');
                return true;
            },
        );
    } finally {
        global.fetch = originalFetch;
    }
});

test('direct: HTTP 403 là lỗi chặn nguồn, không phải cookie hết phiên', async () => {
    const request = async () => ({ ok: false, status: 403, source: 'direct', raw: '{"code":502,"msg":"Hoạt động không hợp lệ"}' });
    await assert.rejects(
        () => UG.deviceList(cookie, { request }),
        (err) => {
            assert.equal(err.kind, 'proxy_blocked');
            assert.match(err.message, /UGPHONE_API_PROXY/);
            return true;
        },
    );
});

test('direct: HTTP 401 phân loại là lỗi phiên UGPhone', async () => {
    const request = async () => ({ ok: false, status: 401, source: 'direct', raw: '{"error":"unauthorized"}' });
    await assert.rejects(
        () => UG.deviceList(cookie, { request }),
        (err) => {
            assert.equal(err.kind, 'ug_session');
            return true;
        },
    );
});

test('tuỳ chọn viaMeows: vẫn dùng được proxy meows.vn khi bật', async () => {
    let captured = null;
    const request = async (targetUrl, options, extra) => {
        captured = { targetUrl, options, extra };
        return { ok: true, status: 200, source: 'direct', raw: '{"code":200,"data":{"list":[]}}' };
    };
    const res = await UG.deviceList(cookie, { viaMeows: true, meowsCookie: 'meows-session=abc', request });
    assert.equal(captured.targetUrl, 'https://meows.vn/api/ugphone/proxy');
    assert.equal(captured.options.headers.Cookie, 'meows-session=abc');
    assert.equal(res.code, 200);
});

test('tuỳ chọn viaMeows: thiếu cookie Meows thì báo rõ', async () => {
    await assert.rejects(
        () => UG.deviceList(cookie, { viaMeows: true, meowsCookie: '' }),
        (err) => {
            assert.equal(err.kind, 'meows_cookie');
            return true;
        },
    );
});

test('errorKindOf phân loại đúng lỗi để UI không bắt dán lại cookie UGPhone', () => {
    assert.equal(router._test.errorKindOf(new Error('Proxy ugphone không khả dụng (HTTP 403)')), 'proxy_blocked');
    assert.equal(router._test.errorKindOf(new Error('Server chưa lưu cookie Meows')), 'meows_cookie');
    assert.equal(router._test.errorKindOf(new Error('UGPhone từ chối phiên đăng nhập (code 401)')), 'ug_session');
    assert.equal(router._test.errorKindOf(new Error('Phiên UGPhone đã hết hạn (code 500506)')), 'ug_session');
    assert.equal(router._test.errorKindOf(new Error('Thiếu UGPHONE-PUBLICKEY')), 'ug_cookie');
    assert.equal(router._test.errorKindOf(new Error('Gọi meows.vn quá thời gian chờ')), 'network');
});

test('getSession: đợi máy khởi tạo (700710) rồi lấy được webControlList', async () => {
    const originals = { deviceList: UG.deviceList, actionDevice: UG.actionDevice };
    const calls = [];
    UG.actionDevice = async (c, sid, action) => {
        calls.push([sid, action]);
        if (calls.length === 1) return { code: 200, data: { code: '700710', msg: 'Thiết bị đang khởi tạo' } };
        return {
            code: 200,
            data: {
                code: '200',
                resultInfo: {
                    sessionId: 'sess-1',
                    webControlList: [{ webControlInfoList: [{ controlIp: '10.0.0.1', controlPort: 443 }] }],
                },
            },
        };
    };
    try {
        const res = await UG.getSession(cookie, 'svc-1', { sleep: async () => {} });
        assert.equal(calls.length, 2);
        assert.equal(res.data.service_id, 'svc-1');
        assert.equal(res.data.resultInfo.webControlList[0].webControlInfoList[0].controlIp, '10.0.0.1');
    } finally {
        UG.deviceList = originals.deviceList;
        UG.actionDevice = originals.actionDevice;
    }
});

test('getSession: 700702 lấy lại service_id mới từ deviceList', async () => {
    const originals = { deviceList: UG.deviceList, actionDevice: UG.actionDevice };
    const calls = [];
    UG.deviceList = async () => ({ code: 200, data: { list: [{ service_id: 'svc-new' }] } });
    UG.actionDevice = async (c, sid) => {
        calls.push(sid);
        if (calls.length === 1) return { code: 200, data: { code: '700702', msg: 'device not found' } };
        return {
            code: 200,
            data: {
                code: '200',
                resultInfo: {
                    webControlList: [{ webControlInfoList: [{ controlIp: '10.0.0.2', controlPort: 443 }] }],
                },
            },
        };
    };
    try {
        const res = await UG.getSession(cookie, 'svc-old', { sleep: async () => {} });
        assert.deepEqual(calls, ['svc-old', 'svc-new']);
        assert.equal(res.data.service_id, 'svc-new');
    } finally {
        UG.deviceList = originals.deviceList;
        UG.actionDevice = originals.actionDevice;
    }
});

test('cloud-manager-utils: gợi ý và chặn auto-trial khi lỗi dịch vụ', () => {
    assert.equal(utils.isServiceBlockedError('Proxy ugphone không khả dụng (HTTP 403)'), true);
    assert.equal(utils.isServiceBlockedError('UGPhone từ chối phiên đăng nhập (code 401)'), true);
    assert.equal(utils.isServiceBlockedError(''), false);
    assert.match(utils.errorHint('proxy_blocked', ''), /không phải lỗi cookie/);
    assert.match(utils.errorHint('meows_cookie', ''), /Mua trial cần cookie Meows/);
    assert.match(utils.errorHint('ug_session', ''), /Đăng nhập lại Cloud Phone/);
    assert.equal(utils.errorHint('', 'Đã mua tài khoản, đang chờ máy'), '');
});
