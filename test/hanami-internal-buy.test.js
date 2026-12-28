'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const services = require('../services');

test('Hanami internal VMOS sends user_token + raw data to official UI endpoint', async () => {
    let sent;
    const result = await services.buyHanamiInternal('VM', null, 'user@example.com|secret', {
        userToken: 'internal-token',
        cookie: 'session_token=session-cookie',
        request: async (url, options, requestOptions) => {
            sent = { url, options, requestOptions };
            return {
                ok: true,
                status: 200,
                source: 'test',
                raw: JSON.stringify({ code: 0, message: 'Tạo máy VMOS thành công.', data: { success: true } }),
            };
        },
    });
    assert.equal(sent.url, 'https://www.hanaminikata.com/api/devices/buy_device_vmos');
    assert.equal(sent.options.method, 'POST');
    assert.equal(sent.options.headers.Cookie, 'session_token=session-cookie');
    assert.deepEqual(JSON.parse(sent.options.body), {
        user_token: 'internal-token', data: 'user@example.com|secret',
    });
    assert.equal(result.ok, true);
    assert.equal(result.message, 'Tạo máy VMOS thành công.');
});

test('Hanami internal VMOS does not retry and preserves login/provider error', async () => {
    let calls = 0;
    const result = await services.buyHanamiInternal('VM', null, 'bad-input', {
        userToken: 'invalid-token',
        cookie: '',
        request: async () => {
            calls++;
            return { ok: true, status: 200, source: 'test', raw: JSON.stringify({ code: 7, message: 'Phiên đăng nhập không hợp lệ' }) };
        },
    });
    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.match(result.message, /Phiên đăng nhập không hợp lệ/);
    assert.equal(result.retryable, false);
});

test('Hanami internal endpoint is limited to VMOS and requires a user token', async () => {
    const unsupported = await services.buyHanamiInternal('UG', 'SG', 'payload', {
        userToken: 'token', request: async () => { throw new Error('must not call API'); },
    });
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.message, /chỉ được kiểm chứng cho VMOS/);

    const missing = await services.buyHanamiInternal('VM', null, 'payload', {
        userToken: '', request: async () => { throw new Error('must not call API'); },
    });
    assert.equal(missing.ok, false);
    assert.match(missing.message, /HANAMI_INTERNAL_USER_TOKEN/);
});

test('Hanami internal endpoint reports malformed upstream response safely', async () => {
    const result = await services.buyHanamiInternal('VM', null, 'payload', {
        userToken: 'internal-token', cookie: '',
        request: async () => ({ ok: false, status: 502, source: 'test', raw: '<html><body>Bad Gateway</body></html>' }),
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /dữ liệu không hợp lệ \(HTTP 502\)/);
    assert.match(result.message, /Bad Gateway/);
    assert.doesNotMatch(result.message, /internal-token/);
});
