'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const services = require('../services');

function mockResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => body,
    };
}

test('regVmosAccount parses the normal get-key response and keeps password delimiters', async () => {
    let requestInfo;
    const result = await services.regVmosAccount({
        apiKey: 'test-key',
        fetcher: async (url, options) => {
            requestInfo = { url, options };
            return mockResponse(200, JSON.stringify({ content: 'vmos@example.com|pass|with|pipes' }));
        },
    });
    assert.match(requestInfo.url, /supabase\.co\/functions\/v1\/get-key$/);
    assert.equal(requestInfo.options.headers.apikey, 'test-key');
    assert.equal(result.account, 'vmos@example.com');
    assert.equal(result.password, 'pass|with|pipes');
    assert.equal(result.copyText, 'vmos@example.com|pass|with|pipes');
});

test('regVmosAccount accepts data.content envelope', async () => {
    const result = await services.regVmosAccount({
        apiKey: 'test-key',
        fetcher: async () => mockResponse(200, JSON.stringify({ data: { content: 'vmos@example.com|secret' } })),
    });
    assert.equal(result.copyText, 'vmos@example.com|secret');
});

test('regVmosAccount explains non-JSON responses without leaking the API key', async () => {
    await assert.rejects(
        () => services.regVmosAccount({
            apiKey: 'do-not-leak',
            fetcher: async () => mockResponse(502, '<html><body>Bad Gateway</body></html>'),
        }),
        error => {
            assert.match(error.message, /dữ liệu không hợp lệ \(HTTP 502\)/);
            assert.match(error.message, /Bad Gateway/);
            assert.doesNotMatch(error.message, /do-not-leak/);
            assert.equal(error.expose, true);
            return true;
        },
    );
});

test('regVmosAccount rejects an invalid or empty account payload clearly', async () => {
    await assert.rejects(
        () => services.regVmosAccount({
            apiKey: 'test-key',
            fetcher: async () => mockResponse(200, JSON.stringify({ content: 'no-separator' })),
        }),
        /sai định dạng tài khoản VMOS/,
    );
});

test('regVmosAccount reports provider errors from JSON', async () => {
    await assert.rejects(
        () => services.regVmosAccount({
            apiKey: 'test-key',
            fetcher: async () => mockResponse(401, JSON.stringify({ message: 'invalid key' })),
        }),
        /HTTP 401: invalid key/,
    );
});
