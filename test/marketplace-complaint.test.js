const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = path.join(os.tmpdir(), `complaint-test-${process.pid}-${Date.now()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = path.join(TMP_DIR, 'local-db.json');
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;

const db = require('../database');
const marketplace = require('../marketplace');

after(() => { try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ } });

test('decideComplaint bác bỏ: seller chỉ được trả tiền 1 lần dù xử lý 2 lần', async () => {
    await db.createWebUser({ id: 'seller-1', username: 'Seller1', password_hash: 'x', link_token: 'token-s1' });
    await db.createOrder({
        id: 'order-1', buyer_id: 'buyer-1', seller_id: 'seller-1', shop_id: 'shop-1',
        item_name: 'Sản phẩm', quantity: 1, total: 100, currency: 'coin',
        status: 'completed', payout_state: 'complained', seller_amount: 90, accounts: 'a|b',
    });
    await db.createComplaint({
        id: 'cp-1', order_id: 'order-1', shop_id: 'shop-1',
        seller_id: 'seller-1', buyer_id: 'buyer-1', reason: 'test',
    });

    await marketplace.decideComplaint('cp-1', false);
    await marketplace.decideComplaint('cp-1', false);

    assert.equal(await db.getCoins('web_seller-1'), 90);
    const order = await db.getOrder('order-1');
    assert.equal(order.payout_state, 'released');
});
