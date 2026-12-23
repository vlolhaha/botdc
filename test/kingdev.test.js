const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `kingdev-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const kingdev = require('../kingdev');
const services = require('../services');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

/** Request giả: trả JSON như server KingDev. */
function fakeRequest(payload, { status = 200, ok = true } = {}) {
    const calls = [];
    const request = async (url, options) => {
        calls.push({ url, options });
        return { ok, status, text: typeof payload === 'string' ? payload : JSON.stringify(payload) };
    };
    request.calls = calls;
    return request;
}

test('profile: parse username/money/email từ envelope KingDev', async () => {
    const request = fakeRequest({ status: 'success', data: { username: 'admin', money: 10, email: 'a@b.c' } });
    const result = await kingdev.profile({ apiKey: 'k', request });
    assert.equal(result.username, 'admin');
    assert.equal(result.money, 10);
    assert.equal(result.email, 'a@b.c');
    // Key đi qua header, KHÔNG nằm trong URL (tránh node-fetch nhét key vào error.message).
    assert.equal(request.calls[0].url.includes('api_key'), false);
    assert.equal(request.calls[0].options.headers['X-API-Key'], 'k');
});

test('products + productDetail: parse dữ liệu và gửi đúng product id', async () => {
    const productsRequest = fakeRequest({ status: 'success', data: { categories: [{ id: 1, name: 'UGPHONE' }] } });
    const products = await kingdev.products({ apiKey: 'k', request: productsRequest });
    assert.equal(products.data.categories[0].name, 'UGPHONE');

    const detailRequest = fakeRequest({ status: 'success', data: { id: 'sp-87', name: 'UGPHONE TRIAL' } });
    const detail = await kingdev.productDetail('sp-87', { apiKey: 'k', request: detailRequest });
    assert.equal(detail.data.id, 'sp-87');
    assert.match(detailRequest.calls[0].url, /product=sp-87/);
});

test('buyProduct: gửi form action/id/amount và parse trans_id + accounts', async () => {
    const request = fakeRequest({ status: 'success', msg: 'Mua thành công', trans_id: 'T1', data: ['a|b', 'c|d'] });
    const result = await kingdev.buyProduct({ id: 'sp-87', amount: 2 }, { apiKey: 'k', request });
    assert.equal(result.transId, 'T1');
    assert.deepEqual(result.accounts, ['a|b', 'c|d']);
    const body = new URLSearchParams(request.calls[0].options.body);
    assert.equal(body.get('action'), 'buyProduct');
    assert.equal(body.get('id'), 'sp-87');
    assert.equal(body.get('amount'), '2');
    assert.equal(body.get('api_key'), 'k');
});

test('buyCloud: gửi JSON mode/server/localstorage và parse cloud_request_id', async () => {
    const request = fakeRequest({
        success: true,
        code: 200,
        message: 'Đã tạo máy',
        data: { cloud_request_id: 'CR9', server: 'SG', mode: 'device', purchase_confirmed: true },
    });
    const result = await kingdev.buyCloud({ mode: 'device', server: 'SG', localstorage: '{"UGPHONE-ID":"1"}' }, { apiKey: 'k', request });
    assert.equal(result.requestId, 'CR9');
    assert.equal(result.confirmed, true);
    assert.match(request.calls[0].url, /v2\/buy-cloud\.php/);
    const sent = JSON.parse(request.calls[0].options.body);
    assert.deepEqual(sent, {
        mode: 'device',
        server: 'SG',
        localstorage: '{"UGPHONE-ID":"1"}',
        api_key: 'k',
    });
});

test('buyCloud: chặn server sai và thiếu dữ liệu Local Storage', async () => {
    await assert.rejects(
        () => kingdev.buyCloud({ server: 'XX', localstorage: 'x' }, { apiKey: 'k', request: fakeRequest({}) }),
        (error) => error instanceof kingdev.KingDevError && error.kind === 'bad_request',
    );
    await assert.rejects(
        () => kingdev.buyCloud({ server: 'SG' }, { apiKey: 'k', request: fakeRequest({}) }),
        (error) => error instanceof kingdev.KingDevError && error.kind === 'bad_request',
    );
});

test('lỗi thiếu key: báo rõ cần cấu hình KV/env', async () => {
    await assert.rejects(
        () => kingdev.profile({ apiKey: '', request: fakeRequest({}) }),
        (error) => error.kind === 'missing_key'
            && /API key UGPhone/.test(kingdev.userMessage(error)),
    );
});

test('lỗi 401: phân loại unauthorized, không lẫn với hết tiền', async () => {
    const request = fakeRequest({ message: 'Unauthorized' }, { status: 401, ok: false });
    await assert.rejects(
        () => kingdev.buyCloud({ localstorage: 'x' }, { apiKey: 'k', request }),
        (error) => error.kind === 'unauthorized' && error.status === 401,
    );
});

test('lỗi số dư (tài khoản chỉ còn 10đ): báo provider hết tiền, không phải lỗi bot', async () => {
    const request = fakeRequest({ success: false, code: 400, message: 'Số dư không đủ để mua' });
    await assert.rejects(
        () => kingdev.buyCloud({ localstorage: 'x' }, { apiKey: 'k', request }),
        (error) => {
            assert.equal(error.kind, 'balance');
            assert.match(kingdev.userMessage(error), /provider hết tiền/);
            assert.match(kingdev.userMessage(error), /không phải lỗi bot/);
            return true;
        },
    );
});

test('lỗi IP không whitelist: phân loại ip', async () => {
    const request = fakeRequest({ message: 'IP của bạn không nằm trong whitelist' }, { status: 403, ok: false });
    await assert.rejects(
        () => kingdev.profile({ apiKey: 'k', request }),
        (error) => error.kind === 'ip'
            && /whitelist/.test(kingdev.userMessage(error)),
    );
});

test('fallback stream: không bịa endpoint, chỉ trả hướng dẫn kèm mã đơn', () => {    const guidance = kingdev.streamGuidance({ orderId: 'CR9' });
    assert.equal(guidance.provider, 'kingdev');
    assert.equal(guidance.available, false);
    assert.equal(guidance.orderId, 'CR9');
    assert.equal(guidance.url, kingdev.DEVICE_CONTROL_URL);
    assert.match(guidance.message, /CR9/);
    assert.match(guidance.message, /chưa có API/);
});

test('mua TÀI KHOẢN UG vẫn qua Meows; Buy Device UG dùng Hanami, không còn KingDev', () => {
    // Mua account: giữ nguyên luồng Meows.
    assert.equal(typeof services.buyMeowsUgTrial, 'function');
    assert.equal(services.MEOWS_COSTS.UG, 490);
    // Buy Device: UG chuyển sang Hanami (cloud_id "UG").
    assert.deepEqual([...services.BUY_CLOUD_BACKENDS.UG], ['hanami']);
    assert.equal(services.parseBuyCloudChoice('UG', 'kingdev').backend, '');
    assert.equal(services.hanamiCloudId('UG'), 'UG');
    // Module KingDev vẫn giữ cho code cũ nhưng không còn UI Buy Device.
    assert.equal(typeof kingdev.buyCloud, 'function');
});

test('redact: API key không lọt vào lỗi mạng', async () => {
    const request = async (url) => { throw new Error(`connect ECONNREFUSED ${url} api_key=SECRET-KEY`); };
    await assert.rejects(
        () => kingdev.profile({ apiKey: 'SECRET-KEY', request }),
        (error) => {
            assert.equal(error.kind, 'network');
            assert.equal(error.message.includes('SECRET-KEY'), false);
            assert.match(error.message, /\[redacted\]/);
            assert.equal(kingdev.userMessage(error).includes('SECRET-KEY'), false);
            return true;
        },
    );
});

test('redact: API key không lọt vào lỗi HTTP 401', async () => {
    const request = fakeRequest({ message: 'bad key SECRET-KEY' }, { status: 401, ok: false });
    await assert.rejects(
        () => kingdev.profile({ apiKey: 'SECRET-KEY', request }),
        (error) => {
            assert.equal(error.kind, 'unauthorized');
            assert.equal(error.message.includes('SECRET-KEY'), false);
            return true;
        },
    );
});

test('redact: API key không lọt vào lỗi envelope (HTTP 200)', async () => {
    const request = fakeRequest({ status: false, message: 'key SECRET-KEY hết hạn' });
    await assert.rejects(
        () => kingdev.products({ apiKey: 'SECRET-KEY', request }),
        (error) => {
            assert.equal(error.message.includes('SECRET-KEY'), false);
            assert.match(error.message, /\[redacted\]/);
            return true;
        },
    );
});
