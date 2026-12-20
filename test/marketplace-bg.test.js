const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `marketplace-bg-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const marketplace = require('../marketplace');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('safeBackgroundUrl: chỉ nhận http(s), chặn ký tự phá CSS url()', () => {
    assert.equal(marketplace.safeBackgroundUrl('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png');
    assert.equal(marketplace.safeBackgroundUrl('  https://cdn.example.com/a.png  '), 'https://cdn.example.com/a.png');
    // Thoát khỏi url('...') để chèn CSS/property khác.
    assert.equal(marketplace.safeBackgroundUrl("https://x/a.png');background:url(javascript:alert(1)"), '');
    assert.equal(marketplace.safeBackgroundUrl('https://x/a.png");color:red'), '');
    assert.equal(marketplace.safeBackgroundUrl('https://x/a\\b.png'), '');
    assert.equal(marketplace.safeBackgroundUrl('https://x/a(b).png'), '');
    assert.equal(marketplace.safeBackgroundUrl('https://x/a b.png'), '');
    // Scheme lạ.
    assert.equal(marketplace.safeBackgroundUrl('javascript:alert(1)'), '');
    assert.equal(marketplace.safeBackgroundUrl(''), '');
});

test('publicReview: badge người mua chỉ là metadata, không kèm dữ liệu nhạy cảm', () => {
    const out = marketplace.publicReview({
        id: 'r1', buyer_id: 'u1', buyer_name: 'Alice', content: 'ok',
        buyer_badge: { type: 'topup', tier: 'gold', color: '#ffc107', label: 'Vàng' },
    });
    assert.equal(out.buyer, 'Alice');
    assert.deepEqual(out.buyerBadge, { type: 'topup', tier: 'gold', color: '#ffc107', label: 'Vàng' });
    assert.equal('buyer_id' in out, false);
    assert.equal('buyer_id' in out.buyerBadge, false);
});
