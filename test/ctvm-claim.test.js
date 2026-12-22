const test = require('node:test');
const assert = require('node:assert/strict');
const services = require('../services');

/** Fetcher giả: trả đúng status + body, ghi lại request để kiểm tra header/body. */
function mockFetch(status, body, calls = []) {
    const fetcher = async (url, options) => {
        calls.push({ url, options });
        return {
            status,
            ok: status >= 200 && status < 300,
            text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
        };
    };
    return { fetcher, calls };
}

test('claimVmosTrial: claim thành công', async () => {
    const { fetcher, calls } = mockFetch(200, {
        ok: true,
        email: 'a@x.com',
        claimed: true,
        alreadyClaimed: false,
        claimResult: { code: 200, device: 'VM-1' },
    });
    const result = await services.claimVmosTrial('a@x.com|pass1', { apiKey: 'k', fetcher });
    assert.equal(result.ok, true);
    assert.equal(result.claimed, true);
    assert.equal(result.alreadyClaimed, false);
    assert.match(result.message, /Đã claim máy VMOS cho a@x\.com/);
    assert.equal(calls[0].url, 'https://ctvm-production-b44d7b7f.up.railway.app/claim-trial');
    assert.equal(calls[0].options.headers['x-api-key'], 'k');
    assert.deepEqual(JSON.parse(calls[0].options.body), { account: 'a@x.com|pass1' });
});

test('claimVmosTrial: tài khoản đã claim trước đó vẫn là ok', async () => {
    const { fetcher } = mockFetch(200, { ok: true, email: 'a@x.com', claimed: false, alreadyClaimed: true });
    const result = await services.claimVmosTrial('a@x.com|pass1', { apiKey: 'k', fetcher });
    assert.equal(result.ok, true);
    assert.equal(result.claimed, false);
    assert.equal(result.alreadyClaimed, true);
    assert.match(result.message, /đã claim trial VMOS trước đó/);
});

test('claimVmosTrial: sai api key (401) không retry', async () => {
    const { fetcher } = mockFetch(401, { ok: false, error: 'invalid api key' });
    const result = await services.claimVmosTrial('a@x.com|pass1', { apiKey: 'sai', fetcher });
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.match(result.message, /401/);
});

test('claimVmosTrial: lỗi OTP nhắc tài khoản phải >= 10 phút tuổi', async () => {
    const { fetcher } = mockFetch(200, { ok: false, email: 'a@x.com', error: 'OTP login required' });
    const result = await services.claimVmosTrial('a@x.com|pass1', { apiKey: 'k', fetcher });
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
    assert.match(result.message, /10 phút tuổi/);
});

test('claimVmosTrial: thiếu key thì không gọi API', async () => {
    let called = false;
    const fetcher = async () => { called = true; throw new Error('không được gọi'); };
    const result = await services.claimVmosTrial('a@x.com|pass1', { apiKey: '', fetcher });
    assert.equal(result.ok, false);
    assert.equal(called, false);
    assert.match(result.message, /API key VMOS/);
});

test('getCtvmHealth: đọc active/queued/concurrency', async () => {
    const { fetcher, calls } = mockFetch(200, { ok: true, active: 0, queued: 2, concurrency: 1 });
    const result = await services.getCtvmHealth({ fetcher });
    assert.equal(result.ok, true);
    assert.equal(result.data.queued, 2);
    assert.equal(calls[0].url, 'https://ctvm-production-b44d7b7f.up.railway.app/health');
});
