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
