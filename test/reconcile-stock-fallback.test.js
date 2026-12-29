'use strict';
/**
 * reconcileStock khi không dùng SQL store (dev/test/Supabase REST) phải lấy nguồn
 * từ stock_content, sửa drift stock=1/line_count=0 khi kho thực tế hết.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `reconcile-fallback-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const shop = require('../shop');

test('reconcileStock: kho hết (stock_content rỗng) -> stock/line_count về 0', async () => {
    const item = { id: 'p_reconcile_1', name: 'A', stock: 1, line_count: 0, stock_content: '' };
    const updated = await shop.reconcileStock(item);
    assert.equal(Number(updated.stock), 0);
    assert.equal(Number(updated.line_count), 0);
});

test('reconcileStock: stock_content có 2 dòng -> stock/line_count = 2', async () => {
    const item = { id: 'p_reconcile_2', name: 'B', stock: 99, line_count: 0, stock_content: 'a@x\nb@x' };
    const updated = await shop.reconcileStock(item);
    assert.equal(Number(updated.stock), 2);
    assert.equal(Number(updated.line_count), 2);
});
