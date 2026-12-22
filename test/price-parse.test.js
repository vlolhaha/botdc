const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `price-parse-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const { parsePrice } = require('../marketplace');

after(() => { try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ } });

test('parsePrice: một định dạng duy nhất, không silently under-price', () => {
    assert.deepEqual(parsePrice('10000'), { currency: 'coin', price: 10000 });
    // Dấu chấm/phẩy là phân tách hàng nghìn, không phải thập phân.
    assert.deepEqual(parsePrice('10.000'), { currency: 'coin', price: 10000 });
    assert.deepEqual(parsePrice('1.000'), { currency: 'coin', price: 1000 });
    assert.deepEqual(parsePrice('10,000'), { currency: 'coin', price: 10000 });
    assert.deepEqual(parsePrice('$1.500'), { currency: 'acoin', price: 1500 });
    assert.deepEqual(parsePrice('  '), { currency: 'coin', price: 0 });
    // Mơ hồ / sai định dạng: báo lỗi thay vì đoán thành 10 hay 1.
    assert.throws(() => parsePrice('10.5'), err => err.status === 400);
    assert.throws(() => parsePrice('1.50'), err => err.status === 400);
    assert.throws(() => parsePrice('abc'), err => err.status === 400);
});
