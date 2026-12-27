'use strict';
/**
 * Tồn kho user-shop: line_count null/thiếu không được coi là 0 (bug "kho còn 1 báo còn 0").
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `shop-stock-display-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const marketplace = require('../marketplace');

function product(extra = {}) {
    return marketplace.publicProduct({
        id: 'p1', name: 'Acc', price: 100, currency: 'coin', ...extra,
    });
}

test('publicProduct: line_count null thì dùng stock (không bị báo 0)', () => {
    assert.equal(product({ stock: 1, line_count: null }).stock, 1);
    assert.equal(product({ stock: 1, line_count: undefined }).stock, 1);
    assert.equal(product({ stock: 1, line_count: '' }).stock, 1);
});

test('publicProduct: lấy số nhỏ hơn khi cả hai là số hợp lệ', () => {
    assert.equal(product({ stock: 2, line_count: 1 }).stock, 1);
    assert.equal(product({ stock: 1, line_count: 0 }).stock, 0);
    assert.equal(product({ stock: 0, line_count: 5 }).stock, 0);
});

test('publicProduct: thiếu cả hai thì 0', () => {
    assert.equal(product({}).stock, 0);
});
