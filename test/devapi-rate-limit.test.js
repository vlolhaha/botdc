const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createWindowLimiter } = require('../rate-window');

test('cho qua dưới ngưỡng, chặn khi vượt trong cùng 1 giây', () => {
    let now = 1000;
    const limiter = createWindowLimiter({ now: () => now });
    for (let i = 0; i < 10; i += 1) assert.equal(limiter.hit('token-a', 10), true, `lần ${i + 1}`);
    assert.equal(limiter.hit('token-a', 10), false);
    // Key khác vẫn còn lượt riêng.
    assert.equal(limiter.hit('token-b', 10), true);
});

test('reset sau 1 giây: đếm lại từ đầu', () => {
    let now = 5000;
    const limiter = createWindowLimiter({ now: () => now });
    assert.equal(limiter.hit('ip', 2), true);
    assert.equal(limiter.hit('ip', 2), true);
    assert.equal(limiter.hit('ip', 2), false);
    now += 999;
    assert.equal(limiter.hit('ip', 2), false);
    now += 1; // sang cửa sổ mới
    assert.equal(limiter.hit('ip', 2), true);
});

test('retryAfterMs đếm ngược và prune dọn bucket hết hạn', () => {
    let now = 0;
    const limiter = createWindowLimiter({ now: () => now, pruneCap: 10 });
    limiter.hit('k', 1);
    assert.equal(limiter.retryAfterMs('k'), 1000);
    now = 400;
    assert.equal(limiter.retryAfterMs('k'), 600);
    now = 1000;
    limiter.prune();
    assert.equal(limiter.size(), 0);
    assert.equal(limiter.retryAfterMs('k'), 0);
});
