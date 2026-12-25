const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB + thư mục dữ liệu tạm: không có DATABASE_URL thì sql-store dùng file local.
const TMP_DIR = path.join(os.tmpdir(), `invites-link-test-${process.pid}-${Date.now()}`);
const TMP_DB = path.join(TMP_DIR, 'local-db.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = TMP_DIR;
const SAVED_DATABASE_URL = process.env.DATABASE_URL;
delete process.env.DATABASE_URL;

const db = require('../database');
const storage = require('../sql-store');
const invites = require('../invites');

after(async () => {
    await storage.close().catch(() => {});
    if (SAVED_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = SAVED_DATABASE_URL;
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

function binding({ inviteeKey, inviterKey, counted = true, ageMs = 0 }) {
    const at = new Date(Date.now() - ageMs).toISOString();
    return {
        id: `bind-${inviteeKey}`,
        code: 'MW-TEST0001',
        inviterId: inviterKey,
        inviterKey,
        inviterName: 'Inviter',
        inviteeId: inviteeKey,
        inviteeKey,
        inviteeName: 'Invitee',
        counted,
        reason: counted ? '' : 'duplicate_ip_fingerprint',
        boundAt: at,
        eligibleAt: at,
        createdAt: at,
    };
}

test('link task: người mời nhận 6% hoa hồng, người được mời không bị trừ', async () => {
    await storage.appendJson(invites.BIND_KIND, binding({ inviteeKey: 'invitee-link-1', inviterKey: 'inviter-link-1' }));
    await db.updateCoins('inviter-link-1', 100);
    await db.updateCoins('invitee-link-1', 500);

    // Vừa bind xong (chưa qua 24h) vẫn tính hoa hồng link task.
    const result = await invites.creditLinkCommission({
        sourceId: 'link:sid-commission-1', inviteeKey: 'invitee-link-1', coins: 250,
    });
    assert.equal(result.commission, 15); // floor(250 * 6%)
    assert.equal(result.inviterKey, 'inviter-link-1');
    assert.equal(result.type, 'link_task');
    assert.equal(await db.getCoins('inviter-link-1'), 115);
    // Tiền hoa hồng là cộng thêm, không trừ của người được mời.
    assert.equal(await db.getCoins('invitee-link-1'), 500);
});

test('link task: cùng 1 phiên link chỉ cộng hoa hồng 1 lần (idempotent)', async () => {
    const before = await db.getCoins('inviter-link-1');
    const again = await invites.creditLinkCommission({
        sourceId: 'link:sid-commission-1', inviteeKey: 'invitee-link-1', coins: 250,
    });
    assert.equal(again.commission, 0);
    assert.equal(await db.getCoins('inviter-link-1'), before);

    // Phiên link khác (259 xu) -> floor(259 * 6%) = 15.
    const second = await invites.creditLinkCommission({
        sourceId: 'link:sid-commission-2', inviteeKey: 'invitee-link-1', coins: 259,
    });
    assert.equal(second.commission, 15);
    assert.equal(await db.getCoins('inviter-link-1'), before + 15);
});

test('chỉ link task: source nạp tiền / Google task không được hoa hồng', async () => {
    const before = await db.getCoins('inviter-link-1');
    for (const sourceId of ['card:order-1', 'bank:dep-1', 'admin-card:order-2', 'gmail:task-1', 'google:task-1']) {
        const result = await invites.creditLinkCommission({
            sourceId, inviteeKey: 'invitee-link-1', coins: 1000,
        });
        assert.equal(result.commission, 0, sourceId);
    }
    // Hàm cũ creditCommission cũng phải tuân luật mới (không còn hoa hồng nạp 5%).
    const legacy = await invites.creditCommission({
        sourceId: 'card:order-legacy', inviteeKey: 'invitee-link-1', coins: 1000,
    });
    assert.equal(legacy.commission, 0);
    assert.equal(await db.getCoins('inviter-link-1'), before);
});

test('bind không hợp lệ (counted=false) hoặc không có bind -> không hoa hồng', async () => {
    await storage.appendJson(invites.BIND_KIND, binding({ inviteeKey: 'invitee-dup-1', inviterKey: 'inviter-dup-1', counted: false }));
    await db.updateCoins('inviter-dup-1', 50);

    const dup = await invites.creditLinkCommission({
        sourceId: 'link:sid-dup-1', inviteeKey: 'invitee-dup-1', coins: 450,
    });
    assert.equal(dup.commission, 0);
    assert.equal(await db.getCoins('inviter-dup-1'), 50);

    const none = await invites.creditLinkCommission({
        sourceId: 'link:sid-none-1', inviteeKey: 'invitee-no-bind', coins: 450,
    });
    assert.equal(none.commission, 0);
});

test('linkRewardFor: người vượt link nhận đủ base, không còn bonus >15 invite', async () => {
    // Tạo 16 invite hợp lệ đã quá 24h cho 1 inviter (điều kiện bonus cũ).
    for (let i = 0; i < 16; i++) {
        await storage.appendJson(invites.BIND_KIND, binding({
            inviteeKey: `invitee-big-${i}`, inviterKey: 'big-inviter', ageMs: 2 * 86400000,
        }));
    }
    const reward = await invites.linkRewardFor('big-inviter', 250);
    assert.equal(reward.reward, 250);
    assert.equal(reward.base, 250);
    assert.equal(reward.bonus, 0);
    assert.equal(reward.rate, 0);
    assert.equal(reward.count, 16);

    const plain = await invites.linkRewardFor('inviter-link-1', 450);
    assert.equal(plain.reward, 450);
    assert.equal(plain.bonus, 0);
});

test('infoFor: công bố hoa hồng link task 6%, không còn bonus cũ', async () => {
    assert.equal(invites.LINK_COMMISSION_RATE, 0.06);
    assert.equal(invites.COMMISSION_RATE, 0.06);
    const info = await invites.infoFor({ id: 'inviter-info', username: 'InviterInfo', discord_id: 'inviter-info' });
    assert.equal(info.commissionRate, 0.06);
    assert.equal(info.linkCommissionRate, 0.06);
    assert.equal(info.commissionType, 'link_task');
    assert.equal(info.bonusActive, false);
    assert.equal(info.bonusRate, 0);
});
