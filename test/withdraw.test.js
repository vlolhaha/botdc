const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `withdraw-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const withdraw = require('../withdraw');
const db = require('../database');
const web = require('../web');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

const user = (id) => ({ id: `u-${id}`, username: `User${id}` });
const key = (id) => `web-u-${id}`;

async function resetWithdraw() {
    await db.setKv(withdraw.REQUESTS_KEY, '[]');
    await db.setKv(withdraw.DENOMINATIONS_KEY, JSON.stringify([50000]));
    await db.setKv(withdraw.MAX_SLOTS_KEY, '10');
}

async function fund(id, coins) {
    const current = await db.getCoins(key(id));
    if (coins > current) await db.updateCoins(key(id), coins - current);
    return db.getCoins(key(id));
}

// ==================== QUY ĐỔI / PHÍ ====================

test('quy đổi: coin = ceil(vnd/10000*rate), phí 10% cộng thêm', () => {
    const r = withdraw.computeWithdraw(50000, { rate: 9000, feePercent: 10 });
    assert.equal(r.value, 45000);
    assert.equal(r.fee, 4500);
    assert.equal(r.coins, 49500);

    const r2 = withdraw.computeWithdraw(100000, { rate: 9000, feePercent: 10 });
    assert.equal(r2.value, 90000);
    assert.equal(r2.fee, 9000);
    assert.equal(r2.coins, 99000);

    // Làm tròn lên khi lẻ.
    const r3 = withdraw.computeWithdraw(50000, { rate: 9001, feePercent: 10 });
    assert.equal(r3.value, Math.ceil(5 * 9001));
    assert.equal(r3.fee, Math.ceil(r3.value * 0.1));
});

test('email: chuẩn hoá lowercase và kiểm tra hợp lệ', () => {
    assert.equal(withdraw.normalizeEmail('  A@B.COM '), 'a@b.com');
    assert.equal(withdraw.validEmail('a@b.com'), true);
    assert.equal(withdraw.validEmail('khong-phai-email'), false);
    assert.equal(withdraw.validEmail(''), false);
});

// ==================== TẠO YÊU CẦU ====================

test('tạo yêu cầu: email sai bị chặn', async () => {
    await resetWithdraw();
    await fund('1', 100000);
    await assert.rejects(() => withdraw.createRequest({ webUser: user(1), userKey: key(1), amountVnd: 50000, email: 'sai-email' }), /Email không hợp lệ/);
});

test('tạo yêu cầu: dưới mức tối thiểu bị chặn', async () => {
    await resetWithdraw();
    await fund('2', 100000);
    await assert.rejects(() => withdraw.createRequest({ webUser: user(2), userKey: key(2), amountVnd: 10000, email: 'a@b.com' }), /tối thiểu 20.000đ/);
});

test('tạo yêu cầu: mệnh giá không bật bị chặn', async () => {
    await resetWithdraw();
    await fund('3', 200000);
    await assert.rejects(() => withdraw.createRequest({ webUser: user(3), userKey: key(3), amountVnd: 60000, email: 'a@b.com' }), /Mệnh giá không hợp lệ/);
});

test('tạo yêu cầu: thiếu coin bị chặn', async () => {
    await resetWithdraw();
    await fund('4', 1000);
    await assert.rejects(() => withdraw.createRequest({ webUser: user(4), userKey: key(4), amountVnd: 50000, email: 'a@b.com' }), /không đủ coin/);
});

test('tạo yêu cầu: quá slot bị chặn', async () => {
    await resetWithdraw();
    await withdraw.setMaxSlots(1);
    await fund('5', 100000);
    await fund('6', 100000);
    await withdraw.createRequest({ webUser: user(5), userKey: key(5), amountVnd: 50000, email: 'a@b.com' });
    await assert.rejects(
        () => withdraw.createRequest({ webUser: user(6), userKey: key(6), amountVnd: 50000, email: 'b@b.com' }),
        /đủ slot rút tiền/,
    );
    await withdraw.setMaxSlots(10);
});

test('tạo yêu cầu: giữ coin ngay và lưu pending', async () => {
    await resetWithdraw();
    await fund('7', 60000);
    const before = await db.getCoins(key(7));
    const result = await withdraw.createRequest({ webUser: user(7), userKey: key(7), amountVnd: 50000, email: 'a@b.com' });
    assert.equal(result.request.status, 'pending');
    assert.equal(result.request.coins, 55000);
    assert.equal(await db.getCoins(key(7)), before - 55000);
    assert.equal((await withdraw.listRequests()).length, 1);
});

// ==================== ADMIN: TỪ CHỐI / PAID ====================

test('admin từ chối: hoàn coin và đổi trạng thái', async () => {
    await resetWithdraw();
    await fund('8', 60000);
    const { request } = await withdraw.createRequest({ webUser: user(8), userKey: key(8), amountVnd: 50000, email: 'a@b.com' });
    const held = await db.getCoins(key(8));
    const result = await withdraw.rejectRequest(request.id, 'admin-1', 'sai email');
    assert.equal(result.request.status, 'rejected');
    assert.equal(result.request.by, 'admin-1');
    assert.equal(await db.getCoins(key(8)), held + 55000);
});

test('admin xác nhận paid: không hoàn coin, không xử lý lại được', async () => {
    await resetWithdraw();
    await fund('9', 60000);
    const { request } = await withdraw.createRequest({ webUser: user(9), userKey: key(9), amountVnd: 50000, email: 'a@b.com' });
    const held = await db.getCoins(key(9));
    const paid = await withdraw.markPaid(request.id, 'admin-2');
    assert.equal(paid.status, 'paid');
    assert.ok(paid.paidAt);
    assert.equal(await db.getCoins(key(9)), held);
    await assert.rejects(() => withdraw.markPaid(request.id, 'admin-2'), /đã được xử lý/);
    await assert.rejects(() => withdraw.rejectRequest(request.id, 'admin-2'), /đã được xử lý/);
});

// ==================== MỆNH GIÁ ====================

test('mệnh giá: mặc định 20.000đ, lọc < 20.000đ và bỏ trùng', async () => {
    await db.setKv(withdraw.DENOMINATIONS_KEY, '');
    assert.deepEqual(await withdraw.getDenominations(), [20000]);
    await resetWithdraw();
    const saved = await withdraw.setDenominations([100000, 50000, 20000, 10000]);
    assert.deepEqual(saved, [20000, 50000, 100000]);
    assert.deepEqual(await withdraw.getDenominations(), [20000, 50000, 100000]);
    await assert.rejects(() => withdraw.setDenominations([10000, 15000]), /ít nhất 1 mệnh giá >= 20\.000đ/);
});

test('chặn admin rút tiền: cả admin env và admin /op', async () => {
    await resetWithdraw();
    process.env.ADMIN_DISCORD_ID = '900000000000000001';
    try {
        await db.addAdmin('800000000000000002', 'test');
        assert.equal(await web.isDiscordAdmin('900000000000000001'), true); // env
        assert.equal(await web.isDiscordAdmin('800000000000000002'), true); // /op

        await fund('admin-1', 100000);
        await assert.rejects(
            () => withdraw.createRequest({
                webUser: user('admin-1'), userKey: key('admin-1'),
                amountVnd: 50000, email: 'a@b.com', isAdmin: true,
            }),
            /admin không được/,
        );
        assert.equal(await db.getCoins(key('admin-1')), 100000, 'admin bị chặn thì không trừ coin');

        // User thường vẫn tạo được trong cùng điều kiện.
        await fund('normal', 100000);
        const normal = await withdraw.createRequest({
            webUser: user('normal'), userKey: key('normal'),
            amountVnd: 50000, email: 'a@b.com', isAdmin: false,
        });
        assert.equal(normal.request.status, 'pending');
    } finally {
        delete process.env.ADMIN_DISCORD_ID;
    }
});

test('markPaid: yêu cầu rời danh sách chờ sang trạng thái done', async () => {
    await resetWithdraw();
    await fund('done-1', 60000);
    const { request } = await withdraw.createRequest({
        webUser: user('done-1'), userKey: key('done-1'), amountVnd: 50000, email: 'a@b.com',
    });
    const paid = await withdraw.markPaid(request.id, 'admin-3');
    assert.equal(paid.status, 'paid');
    assert.ok(paid.paidAt);
    const rows = await withdraw.listRequests();
    assert.equal(rows.find(r => r.id === request.id).status, 'paid');
});

test('slot rút: chỉ đếm user pending; paid/rejected giải phóng slot', async () => {
    await resetWithdraw();
    await withdraw.setMaxSlots(2);

    const make = async (name) => {
        await fund(name, 100000);
        return withdraw.createRequest({ webUser: user(name), userKey: key(name), amountVnd: 50000, email: `${name}@b.com` });
    };

    const a = await make('slot-a'); // pending 1
    const b = await make('slot-b'); // pending 2
    await withdraw.markPaid(b.request.id, 'admin'); // paid -> không chiếm slot
    const c = await make('slot-c'); // pending 2 (a, c)
    await withdraw.rejectRequest(c.request.id, 'admin'); // rejected -> không chiếm slot

    // Chỉ còn a pending -> vẫn còn slot cho d.
    const d = await make('slot-d');
    assert.equal(d.request.status, 'pending');

    // a + d = 2 pending -> e bị chặn.
    await fund('slot-e', 100000);
    await assert.rejects(
        () => withdraw.createRequest({ webUser: user('slot-e'), userKey: key('slot-e'), amountVnd: 50000, email: 'e@b.com' }),
        /đủ slot/,
    );

    // Từ chối a -> giải phóng slot, f tạo được.
    await withdraw.rejectRequest(a.request.id, 'admin');
    const f = await make('slot-f');
    assert.equal(f.request.status, 'pending');
    await withdraw.setMaxSlots(10);
});

test('phí rút quản lý chưa vượt link: 20-30%; có link hoặc không phải manager: 10%', async () => {
    const weekly = require('../weekly');
    const original = weekly.userLinkCount;
    try {
        weekly.userLinkCount = async () => 0;
        const noLinks = await withdraw.resolveFeePercent({ isManager: true, userKey: 'web-m' });
        assert.equal(noLinks.managerNoLinks, true);
        assert.ok(noLinks.feePercent >= 20 && noLinks.feePercent <= 30, String(noLinks.feePercent));

        weekly.userLinkCount = async () => 3;
        const hasLinks = await withdraw.resolveFeePercent({ isManager: true, userKey: 'web-m' });
        assert.equal(hasLinks.feePercent, 10);
        assert.equal(hasLinks.managerNoLinks, false);

        weekly.userLinkCount = async () => 0;
        const normal = await withdraw.resolveFeePercent({ isManager: false, userKey: 'web-n' });
        assert.equal(normal.feePercent, 10);
    } finally {
        weekly.userLinkCount = original;
    }
});

test('request lưu feePercent khi manager chưa vượt link', async () => {
    await resetWithdraw();
    const weekly = require('../weekly');
    const original = weekly.userLinkCount;
    weekly.userLinkCount = async () => 0;
    try {
        await fund('man-1', 200000);
        const { request } = await withdraw.createRequest({
            webUser: user('man-1'), userKey: key('man-1'), amountVnd: 50000, email: 'a@b.com', isManager: true,
        });
        assert.ok(request.feePercent >= 20 && request.feePercent <= 30);
        assert.equal(request.fee, Math.ceil(request.value * request.feePercent / 100));
    } finally {
        weekly.userLinkCount = original;
    }
});
