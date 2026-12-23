const { test } = require('node:test');
const assert = require('node:assert/strict');

const cloudShare = require('../cloud-share');

test('parseShareFlag: checkbox/boolean/string', () => {
    assert.equal(cloudShare.parseShareFlag(true), true);
    assert.equal(cloudShare.parseShareFlag('on'), true);
    assert.equal(cloudShare.parseShareFlag('1'), true);
    assert.equal(cloudShare.parseShareFlag(false), false);
    assert.equal(cloudShare.parseShareFlag('0'), false);
    assert.equal(cloudShare.parseShareFlag(undefined), false);
});

test('buildShareAccount: giữ tài khoản|mật khẩu, mật khẩu có dấu | vẫn đúng', () => {
    assert.equal(cloudShare.buildShareAccount(' a@b.c | pass1 '), 'a@b.c|pass1');
    assert.equal(cloudShare.buildShareAccount('a@b.c|pa|ss'), 'a@b.c|pa|ss');
    assert.equal(cloudShare.buildShareAccount('a@b.c'), '');
    assert.equal(cloudShare.buildShareAccount('|pass'), '');
    assert.equal(cloudShare.buildShareAccount(''), '');
});

test('normalizeShareProvider: VM/VS/CirroPlay', () => {
    assert.equal(cloudShare.normalizeShareProvider('VM'), 'VM');
    assert.equal(cloudShare.normalizeShareProvider('vmos'), 'VM');
    assert.equal(cloudShare.normalizeShareProvider('VSPhone'), 'VS');
    assert.equal(cloudShare.normalizeShareProvider('CP'), 'CP');
    assert.equal(cloudShare.normalizeShareProvider('CirroPlay'), 'CP');
    assert.equal(cloudShare.normalizeShareProvider('UG'), '');
    assert.equal(cloudShare.normalizeShareProvider('UMO'), '');
});

test('shareAfterPurchase: gọi share 12h rồi lưu vào Cloud Manager', async () => {
    const calls = { share: [], save: [] };
    const result = await cloudShare.shareAfterPurchase({
        provider: 'VS',
        account: 'a@b.c|pass',
        shareHours: 12,
        share: async (payload) => {
            calls.share.push(payload);
            return { ok: true, status: 200, link: 'https://share.example/1', message: 'ok' };
        },
        save: async (entry) => {
            calls.save.push(entry);
            return true;
        },
    });
    assert.equal(result.ok, true);
    assert.equal(result.saved, true);
    assert.equal(result.link, 'https://share.example/1');
    assert.deepEqual(calls.share, [{ provider: 'vs', account: 'a@b.c|pass', shareHours: 12 }]);
    assert.equal(calls.save.length, 1);
    assert.equal(calls.save[0].provider, 'VS');
    assert.equal(calls.save[0].url, 'https://share.example/1');
});

test('shareAfterPurchase: share lỗi 502 -> không ném, giữ status + warning, không lưu', async () => {
    let saved = 0;
    const result = await cloudShare.shareAfterPurchase({
        provider: 'VM',
        account: 'a@b.c|pass',
        share: async () => ({ ok: false, status: 502, message: 'AutoBuy: cổng provider trả lỗi 502' }),
        save: async () => { saved += 1; return true; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.match(result.message, /502/);
    assert.equal(result.saved, false);
    assert.equal(saved, 0);
    assert.match(cloudShare.shareWarning(result), /Máy đã mua thành công.*502/);
});

test('shareAfterPurchase: share throw hoặc provider ngoài VM/VS vẫn an toàn', async () => {
    const thrown = await cloudShare.shareAfterPurchase({
        provider: 'VM',
        account: 'a@b.c|pass',
        share: async () => { throw new Error('mạng lỗi'); },
    });
    assert.equal(thrown.ok, false);
    assert.match(thrown.message, /mạng lỗi/);

    const skipped = await cloudShare.shareAfterPurchase({
        provider: 'UG',
        account: 'local-storage',
        share: async () => { throw new Error('không được gọi'); },
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.ok, false);
});

test('shareAfterPurchase: lưu thất bại -> vẫn ok, có saveWarning', async () => {
    const result = await cloudShare.shareAfterPurchase({
        provider: 'VS',
        account: 'a@b.c|pass',
        share: async () => ({ ok: true, link: 'https://share.example/2' }),
        save: async () => { throw new Error('quota'); },
    });
    assert.equal(result.ok, true);
    assert.equal(result.saved, false);
    assert.match(result.saveWarning, /quota/);
});
