'use strict';
/**
 * reconcileStock / takeStock ở nhánh SQL (PostgreSQL/Supabase):
 * - Sản phẩm có stock_content nhưng shop_stock chưa có dòng (chưa migrate/sync)
 *   -> seed từ stock_content, sau đó lấy acc và giảm tồn chính xác.
 * - Sản phẩm thực sự không có tài khoản (không stock_content, không dòng shop_stock)
 *   -> takeStock ném 'Sản phẩm chưa có tài khoản trong kho.' thay vì để takeStockLines
 *   tự tạo hàng trống.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const shop = require('../shop');
const db = require('../database');
const store = require('../sql-store');

test('reconcileStock (SQL): stock_content có sẵn, shop_stock trống -> seed rồi đồng bộ tồn', async () => {
    const origUseSql = store.useSql;
    const origGetLines = store.getStockLines;
    const origPutLines = store.putStockLines;
    const origUpdate = db.updateShopItem;
    let savedPatch = null;
    let seededText = null;
    let stockRow = null; // null = shop_stock chưa có dòng cho item này
    store.useSql = () => true;
    store.getStockLines = async () => stockRow;
    store.putStockLines = async (_id, text) => { seededText = text; stockRow = String(text); };
    db.updateShopItem = async (_id, patch) => { savedPatch = patch; return { ...patch }; };
    try {
        const item = { id: 'p_sql_1', name: 'A', stock: 99, line_count: 0, stock_content: 'a@x|1\nb@x|2\nc@x|3' };
        const updated = await shop.reconcileStock(item);
        assert.equal(seededText, 'a@x|1\nb@x|2\nc@x|3', 'phải seed stock_content vào shop_stock');
        assert.deepEqual(savedPatch, { stock: 3, line_count: 3 });
        assert.equal(updated.stock, 3);
        assert.equal(updated.line_count, 3);
    } finally {
        store.useSql = origUseSql;
        store.getStockLines = origGetLines;
        store.putStockLines = origPutLines;
        db.updateShopItem = origUpdate;
    }
});

test('takeStock (SQL): seed từ stock_content khi shop_stock trống, lấy acc và giảm tồn', async () => {
    const origUseSql = store.useSql;
    const origGetLines = store.getStockLines;
    const origPutLines = store.putStockLines;
    const origTakeLines = store.takeStockLines;
    const origUpdate = db.updateShopItem;
    let savedPatch = null;
    let stockRow = null; // null = shop_stock chưa có dòng
    store.useSql = () => true;
    store.getStockLines = async () => stockRow;
    store.putStockLines = async (_id, text) => { stockRow = String(text); };
    store.takeStockLines = async (_id, qty) => ({ accounts: ['a@x|1', 'b@x|2'], remaining: 1 });
    db.updateShopItem = async (_id, patch) => { savedPatch = patch; return { ...patch }; };
    try {
        const item = { id: 'p_sql_2', stock: 99, line_count: 99, stock_content: 'a@x|1\nb@x|2\nc@x|3' };
        const taken = await shop.takeStock(item, 2);
        assert.equal(stockRow && stockRow.split('\n').length, 3, 'shop_stock đã được seed 3 dòng');
        assert.equal(taken.accounts.length, 2);
        assert.equal(taken.remaining, 1);
        assert.deepEqual(taken.stockFields, { stock: 1, line_count: 1 });
        assert.deepEqual(savedPatch, { stock: 3, line_count: 3 });
    } finally {
        store.useSql = origUseSql;
        store.getStockLines = origGetLines;
        store.putStockLines = origPutLines;
        store.takeStockLines = origTakeLines;
        db.updateShopItem = origUpdate;
    }
});

test('takeStock (SQL): không stock_content và không dòng shop_stock -> ném chưa có tk trong kho', async () => {
    const origUseSql = store.useSql;
    const origGetLines = store.getStockLines;
    const origPutLines = store.putStockLines;
    store.useSql = () => true;
    store.getStockLines = async () => null; // shop_stock không có dòng
    store.putStockLines = async () => {};
    try {
        const item = { id: 'p_sql_3', stock: 5, line_count: 5, stock_content: null };
        await assert.rejects(
            () => shop.takeStock(item, 1),
            (e) => e instanceof Error && e.message.includes('chưa có tài khoản trong kho'),
            'phải ném lỗi chưa có tài khoản trong kho'
        );
    } finally {
        store.useSql = origUseSql;
        store.getStockLines = origGetLines;
        store.putStockLines = origPutLines;
    }
});
