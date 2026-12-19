const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DIR = path.join(os.tmpdir(), `round2-fixes-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;
delete process.env.GITHUB_TOKEN;

const db = require('../database');
const marketplace = require('../marketplace');
const donate = require('../donate');
const acapcha = require('../acapcha');
const web = require('../web');

after(() => {
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

async function makeComplaint(orderId, payoutState) {
    await db.createOrder({
        id: orderId, buyer_id: 'buyer-1', seller_id: 'seller-1', shop_id: 'sh1',
        product_id: 'p1', item_name: 'X', quantity: 1, total: 100, currency: 'coin',
        status: 'completed', payout_state: payoutState, seller_amount: 50,
    });
    return db.createComplaint({
        id: `c-${orderId}`, order_id: orderId, shop_id: 'sh1', seller_id: 'seller-1',
        buyer_id: 'buyer-1', reason: 'test', status: 'pending',
    });
}

test('#1 complaint: payout released/lost là terminal, bác bỏ không trả seller lần 2', async () => {
    await makeComplaint('order-lost', 'lost');
    await marketplace.decideComplaint('c-order-lost', false);
    assert.equal(await db.getCoins('web_seller-1'), 0, 'lost không được trả thêm');

    await makeComplaint('order-released', 'released');
    await marketplace.decideComplaint('c-order-released', false);
    assert.equal(await db.getCoins('web_seller-1'), 0, 'released không được trả thêm');

    // Đối chứng: pending thì reject complaint vẫn trả đúng 1 lần.
    await makeComplaint('order-pending', 'pending');
    await marketplace.decideComplaint('c-order-pending', false);
    assert.equal(await db.getCoins('web_seller-1'), 50);
});

test('#11 donate: ghi KV lỗi sau khi chuyển coin thì hoàn tác cả hai phía', async () => {
    await db.setKv(donate.REQUESTS_KEY, '[]');
    await db.updateCoins('web-owner-9', 0);
    await db.updateCoins('web-donor-9', 500);
    const row = await donate.createRequest({ webUser: { id: 'owner-9', username: 'Owner9' }, userKey: 'web-owner-9', amount: 100 });

    const original = db.setKv;
    db.setKv = async (key, value) => {
        if (String(key) === donate.REQUESTS_KEY) throw new Error('KV ghi lỗi');
        return original(key, value);
    };
    try {
        await assert.rejects(
            () => donate.donate(row.id, { donorUser: { id: 'donor-9' }, donorKey: 'web-donor-9', amount: 100 }),
            /KV ghi lỗi/,
        );
    } finally {
        db.setKv = original;
    }
    assert.equal(await db.getCoins('web-donor-9'), 500, 'donor được hoàn đủ');
    assert.equal(await db.getCoins('web-owner-9'), 0, 'owner không bị cộng khi ghi lỗi');
});

test('#14 dọn KV hết hạn (acapcha, proof jti, replay cũ, giftcode used cũ, redeem_meta cũ)', async () => {
    const now = Date.now();
    await db.setKv('acapcha:' + 'a'.repeat(64), JSON.stringify({ expiresAt: now - 3600 * 1000 }));
    await db.setKv('acapcha:proof:jti:abc', JSON.stringify({ exp: now - 1000 }));
    await db.setKv(acapcha.REPLAY_PREFIX + 'old', JSON.stringify({ at: now - acapcha.REPLAY_TTL_MS - 1000 }));
    await db.setKv(acapcha.REPLAY_PREFIX + 'fresh', JSON.stringify({ at: now }));
    await db.setKv('giftcode_manager_used:u1:2000-01-01', '50');
    await db.setKv('redeem_meta:old', JSON.stringify({ at: now - 30 * 24 * 3600 * 1000 }));
    await db.setKv('acapcha:' + 'b'.repeat(64), JSON.stringify({ expiresAt: now + 3600 * 1000 }));

    await web._cleanupExpiredKv();
    // Dọn hẳn row (deleteKv) thay vì ghi chuỗi rỗng.
    assert.equal(await db.getKv('acapcha:' + 'a'.repeat(64)), null);
    assert.equal(await db.getKv('acapcha:proof:jti:abc'), null);
    assert.equal(await db.getKv(acapcha.REPLAY_PREFIX + 'old'), null);
    assert.equal(await db.getKv('giftcode_manager_used:u1:2000-01-01'), null);
    assert.equal(await db.getKv('redeem_meta:old'), null);
    assert.notEqual(await db.getKv('acapcha:' + 'b'.repeat(64)), null);
    assert.notEqual(await db.getKv(acapcha.REPLAY_PREFIX + 'fresh'), null);
});
