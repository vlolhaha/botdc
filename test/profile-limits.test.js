const { test } = require('node:test');
const assert = require('node:assert/strict');

const limits = require('../profile-limits');

test('displayNameChangeState: tối đa 2 lần đổi tên hiển thị mỗi tuần', () => {
    assert.deepEqual(limits.displayNameChangeState(0), { allowed: true, used: 0, remaining: 2, limit: 2 });
    assert.deepEqual(limits.displayNameChangeState(1), { allowed: true, used: 1, remaining: 1, limit: 2 });
    assert.deepEqual(limits.displayNameChangeState(2), { allowed: false, used: 2, remaining: 0, limit: 2 });
    // Giá trị rác/quá lớn không mở thêm lượt.
    assert.equal(limits.displayNameChangeState(99).allowed, false);
    assert.equal(limits.displayNameChangeState('x').allowed, true);
    assert.equal(limits.displayNameChangeState(-5).used, 0);
});

test('validateDisplayName: 2-24 ký tự, có ít nhất 1 chữ cái', () => {
    assert.equal(limits.validateDisplayName('  Sub Q  '), 'Sub Q');
    assert.equal(limits.validateDisplayName('Tên Việt'), 'Tên Việt');
    assert.throws(() => limits.validateDisplayName('a'), /2-24/);
    assert.throws(() => limits.validateDisplayName('x'.repeat(25)), /2-24/);
    assert.throws(() => limits.validateDisplayName('12345'), /chữ cái/);
    assert.throws(() => limits.validateDisplayName(''), /2-24/);
});

test('giá đổi tên đăng nhập là 10.000 coin', () => {
    assert.equal(limits.USERNAME_CHANGE_COST, 10000);
});
