import { test } from 'node:test';
import assert from 'node:assert/strict';
import tokenRedeem from '../token-redeem.js';

test('providerFromToken nhận đúng tiền tố vm/vs/ug', async () => {
    assert.strictEqual(tokenRedeem.providerFromToken('vm-ABCDEFGHIJKLMNOPQRSTUVW'), 'vm');
    assert.strictEqual(tokenRedeem.providerFromToken('vs-ABCDEFGHIJKLMNOPQRSTUVW'), 'vs');
    assert.strictEqual(tokenRedeem.providerFromToken('ug-ABCDEFGHIJKLMNOPQRSTUVW'), 'ug');
    assert.strictEqual(tokenRedeem.providerFromToken('ugphone-abc'), null);
    assert.strictEqual(tokenRedeem.providerFromToken('vm-tooshort'), null);
    assert.strictEqual(tokenRedeem.providerFromToken('xx-ABCDEFGHIJKLMNOPQRSTUVW'), null);
});

test('generateToken đúng định dạng <provider>-23 ky tu', () => {
    for (const p of ['vm', 'vs', 'ug']) {
        const token = tokenRedeem.generateToken(p);
        assert.match(token, new RegExp(`^${p}-[A-Za-z0-9]{23}$`));
    }
});

test('token dùng 1 lần: claim lần thứ 2 thất bại', async () => {
    const purchaseId = 'purchase_test_1';
    const userId = 'user_test_1';
    const { token, record } = await tokenRedeem.createTokenRecord({
        provider: 'vm', account: 'a@b.com|pass', purchaseId, userId,
    });

    const got = await tokenRedeem.getTokenRecord(token);
    assert.ok(got);
    assert.strictEqual(got.provider, 'vm');
    assert.strictEqual(got.account, 'a@b.com|pass');
    assert.strictEqual(got.used, false);

    // Lần claim đầu thành công.
    const raw = JSON.stringify(record);
    const first = await tokenRedeem.claimTokenRecord(token, raw);
    assert.ok(first);
    assert.strictEqual(first.used, true);

    // Lần claim thứ 2 với cùng raw bị từ chối (đã dùng).
    const second = await tokenRedeem.claimTokenRecord(token, raw);
    assert.strictEqual(second, null);

    // Raw không khớp (ai đó sửa giữa thời gian) cũng bị từ chối.
    const tampered = JSON.stringify({ ...record, account: 'khac' });
    const third = await tokenRedeem.claimTokenRecord(token, tampered);
    assert.strictEqual(third, null);
});
