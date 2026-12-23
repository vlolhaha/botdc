const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `cloud-stock-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const services = require('../services');
const stock = require('../public/cloud-stock');

const originalPeek = services.peekCloudStatus;
const originalBuyMeows = services.buyMeows;
const user = { id: 'stock-user', username: 'StockUser' };
const key = `web_${user.id}`;

after(() => {
    services.peekCloudStatus = originalPeek;
    services.buyMeows = originalBuyMeows;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

const STATUS = {
    vmos: { hasMachine: true },
    vsphone: { hasMachine: false },
    ugphone: { hasMachine: false, retryable: true },
    umocloud: { hasMachine: false, unconfigured: true },
};

test('map provider -> trạng thái chấm xanh/đỏ', () => {
    assert.equal(stock.dotState(STATUS, 'vm'), 'on');
    assert.equal(stock.dotState(STATUS, 'vmos'), 'on');
    assert.equal(stock.dotState(STATUS, 'vs'), 'off');
    assert.equal(stock.dotState(STATUS, 'VSVIP'), 'off');
    assert.equal(stock.dotState(STATUS, 'vs11h'), 'off');
    // Lỗi tạm thời / chưa cấu hình: chưa biết, không tô đỏ.
    assert.equal(stock.dotState(STATUS, 'ug'), 'unknown');
    assert.equal(stock.dotState(STATUS, 'ug2'), 'unknown');
    assert.equal(stock.dotState(STATUS, 'umo'), 'unknown');
    // CirroPlay chưa có nguồn status: chấm trung tính, không chặn mua.
    assert.equal(stock.dotState(STATUS, 'cp'), 'unknown');
    assert.equal(stock.isOutOfStock(STATUS, 'cp'), false);
    // Chưa có dữ liệu / provider lạ.
    assert.equal(stock.dotState(null, 'vm'), 'unknown');
    assert.equal(stock.dotState(STATUS, 'khong-ton-tai'), 'unknown');
});

test('isOutOfStock chỉ chặn khi chắc chắn hết máy', () => {
    assert.equal(stock.isOutOfStock(STATUS, 'vs'), true);
    assert.equal(stock.isOutOfStock(STATUS, 'vm'), false);
    assert.equal(stock.isOutOfStock(STATUS, 'ug'), false);
    assert.equal(stock.isOutOfStock(null, 'vs'), false);
});

test('thông điệp đúng đúng câu quy ước', () => {
    assert.equal(stock.outOfStockMessage('vs'), 'VSPhone hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status');
    assert.equal(stock.outOfStockMessage('UG2'), 'UGPhone hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status');
    assert.equal(stock.outOfStockMessage('umo'), 'UmoCloud hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status');
    assert.equal(stock.outOfStockMessage('cp'), 'CirroPlay hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status');
});

test('mua device (Meows): hết máy thì chặn, KHÔNG gọi provider', async () => {
    services.peekCloudStatus = () => ({ vsphone: { hasMachine: false } });
    let called = false;
    services.buyMeows = async () => { called = true; throw new Error('không được gọi'); };
    await db.updateCoins(key, 1000);

    await assert.rejects(
        () => web.invokeApi('post', '/api/device/meows', { webUser: user, body: { provider: 'VSVIP' } }),
        err => err.status === 400
            && err.message === 'VSPhone hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status',
    );
    assert.equal(called, false);
    assert.equal(await db.getCoins(key), 1000);
});

test('mua account (AutoBuy): hết máy thì chặn, KHÔNG gọi provider', async () => {
    services.peekCloudStatus = () => ({ vmos: { hasMachine: false } });
    const autobuy = require('../autobuy');
    const originalTake = autobuy.takeAccount;
    let called = false;
    autobuy.takeAccount = async () => { called = true; throw new Error('không được gọi'); };
    try {
        await assert.rejects(
            () => web.invokeApi('post', '/api/device/autobuy', { webUser: user, body: { provider: 'vm' } }),
            err => err.status === 400
                && err.message === 'VMOS hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status',
        );
        assert.equal(called, false);
    } finally {
        autobuy.takeAccount = originalTake;
    }
});

test('mua cloud (Buy Device): hết máy thì chặn trước khi trừ xu', async () => {
    services.peekCloudStatus = () => ({ vmos: { hasMachine: false } });
    const before = await db.getCoins(key);
    await assert.rejects(
        () => web.invokeApi('post', '/api/device/buycloud', {
            webUser: user,
            body: { provider: 'VM', backend: 'hanami', inputData: 'a|b' },
        }),
        err => err.status === 400
            && err.message === 'VMOS hiện đang hết máy trial vui lòng thử lại sau, xem trong cloud status',
    );
    assert.equal(await db.getCoins(key), before);
});

test('trạng thái lỗi tạm thời: không chặn mua', () => {
    assert.equal(stock.isOutOfStock({ vsphone: { hasMachine: false, retryable: true } }, 'vs'), false);
    assert.equal(stock.isOutOfStock({ vsphone: { hasMachine: false, unconfigured: true } }, 'vs'), false);
});
