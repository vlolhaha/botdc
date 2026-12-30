/**
 * Quản lý kho hàng của shop.
 *
 * - Có DATABASE_URL -> kho lưu trong PostgreSQL (bảng shop_stock), mỗi sản phẩm 1 dòng;
 *   lấy hàng dùng transaction + SELECT ... FOR UPDATE nên nhiều instance không bán trùng.
 * - Không có        -> lưu trong cột stock_content của bảng shop_items (dev/test),
 *   giữ nguyên hành vi cũ. Không còn đọc/ghi GitHub Gist lúc chạy.
 */
const crypto = require('crypto');
const github = require('./github');
const db = require('./database');
const store = require('./sql-store');

const LOCAL_GIST = 'local';

/**
 * Giữ tên cũ cho web/plugin: true khi kho nằm ngoài DB chính (nay là PostgreSQL).
 * UI dùng cờ này để hiện nguồn kho "Postgres" thay vì "Gist".
 */
function useGist() {
    return store.useSql();
}

function linesFromText(text) {
    return github.parseLines(text);
}

/** Tạo kho cho item mới. `itemId` bắt buộc khi lưu SQL để key ổn định. */
async function createStock(name, accountsText, itemId) {
    const lines = linesFromText(accountsText);
    if (!lines.length) throw new Error('Danh sách tài khoản trống.');
    if (store.useSql()) {
        const id = String(itemId || '').trim();
        if (!id) throw new Error('Thiếu id sản phẩm để lưu kho.');
        await store.putStockLines(id, lines.join('\n'));
        // Shop hệ thống đọc stock, User Shop đọc line_count -> luôn cập nhật cả hai.
        return { stock: lines.length, line_count: lines.length };
    }
    return {
        gist_id: LOCAL_GIST, gist_filename: null,
        stock: lines.length, line_count: lines.length, stock_content: lines.join('\n'),
    };
}

/** Thêm tài khoản vào kho hiện có. Trả về field tồn kho để cập nhật DB. */
async function addStock(item, accountsText) {
    const added = linesFromText(accountsText);
    if (!added.length) throw new Error('Danh sách tài khoản trống.');

    if (store.useSql()) {
        return await withStockLock(item.id, async () => {
            await seedStock(item);
            const count = await store.addStockLines(item.id, added);
            return { stock: count, line_count: count };
        });
    }

    const current = linesFromText(item.stock_content || '');
    const merged = [...current, ...added];
    return {
        stock: merged.length, line_count: merged.length,
        stock_content: merged.join('\n'), gist_id: LOCAL_GIST, gist_filename: null,
    };
}

/**
 * Tự đối chiếu `stock` / `line_count` với nguồn thật (shop_stock.lines) để sửa
 * các dòng cũ bị lệch sau khi nhập acc mà chỉ cập nhật được `stock` -> mua báo "còn 0".
 */
async function reconcileStock(item) {
    if (!item || !item.id) return item;
    try {
        if (store.useSql()) {
            // Nếu item có stock_content nhưng shop_stock chưa có dòng (hoặc dòng rỗng),
            // seed từ stock_content trước khi đối chiếu, tránh mất dữ liệu khi migrate từ non-SQL.
            if (item.stock_content) await seedStock(item);
            const lines = await store.getStockLines(item.id);
            if (lines === null) return item; // chưa có hàng trong shop_stock: không động vào shop_items
            const contentCount = linesFromText(lines).length;
            // Nếu shop_stock dòng rỗng ('') nhưng shop_items vẫn có stock/line_count > 0,
            // có nghĩa là dữ liệu chưa được migrate/sync sang shop_stock (hoặc takeStockLines
            // vừa tạo hàng trống). KHÔNG được xóa sạch về 0 chỉ vì shop_stock trống.
            if (contentCount === 0 && (Number(item.stock || 0) > 0 || Number(item.line_count || 0) > 0)) {
                return item;
            }
            return applyReconciledCount(item, contentCount);
        }
        // Không dùng SQL store (dev/test/Supabase REST):
        // - stock_content có dòng tài khoản -> dùng số đó làm nguồn chính.
        // - stock_content null/rỗng (sản phẩm cũ, nhập qua đường khác) -> GIỮ NGUYÊN
        //   stock/line_count hiện có, KHÔNG được xóa sạch về 0 chỉ vì thiếu cột này.
        // - stock_content là dấu "# HẾT HÀNG" (không dòng hợp lệ) -> count = 0 (hết hàng).
        const contentCount = linesFromText(item.stock_content || '').length;
        const count =
          item.stock_content == null || item.stock_content === ''
            ? Math.max(Number(item.stock || 0), Number(item.line_count || 0))
            : contentCount;
        return applyReconciledCount(item, count);
    } catch (e) {
        console.error('[shop] đối chiếu tồn thất bại:', e.message);
        return item;
    }
}

async function applyReconciledCount(item, count) {
    if (Number(item.stock) === count && Number(item.line_count) === count) return item;
    const patch = { stock: count, line_count: count };
    const updated = await db.updateShopItem(item.id, patch).catch(() => null);
    return updated ? { ...item, ...updated } : { ...item, ...patch };
}

/** Đối chiếu tồn cả danh sách bằng 1 query SQL + cập nhật song song (tránh N+1). */
async function reconcileStocks(items) {
    const list = Array.isArray(items) ? items.filter(i => i && i.id) : [];
    if (!list.length) return list;
    if (!store.useSql()) {
        // Không dùng SQL store: đối chi từng item bằng stock_content.
        return await Promise.all(list.map(item => reconcileStock(item)));
    }
    try {
        const linesMap = await store.getStockLinesMap(list.map(i => i.id));
        // Seed stock_content cho item chưa có trong shop_stock (migrate từ non-SQL).
        await Promise.all(list.filter(i => i.stock_content && !linesMap.has(String(i.id))).map(i => seedStock(i)));
        // Đọc lại linesMap sau khi seed.
        const linesMap2 = await store.getStockLinesMap(list.map(i => i.id));
        return await Promise.all(list.map(async item => {
            if (!linesMap2.has(String(item.id))) return item;
            const contentCount = linesFromText(linesMap2.get(String(item.id))).length;
            // KHÔNG xóa sạch stock/line_count về 0 chỉ vì shop_stock dòng rỗng
            // trong khi shop_items vẫn còn tồn.
            if (contentCount === 0 && (Number(item.stock || 0) > 0 || Number(item.line_count || 0) > 0)) {
                return item;
            }
            return applyReconciledCount(item, contentCount);
        }));
    } catch (e) {
        console.error('[shop] đối chiếu tồn hàng loạt thất bại:', e.message);
        return list;
    }
}

// Hàng đợi theo product: 2 buyer không đọc cùng một tồn kho.
const stockLocks = new Map();
function withStockLock(key, fn) {
    const name = String(key || 'shop');
    const previous = stockLocks.get(name) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    stockLocks.set(name, tail);
    return run.finally(() => {
        if (stockLocks.get(name) === tail) stockLocks.delete(name);
    });
}

/**
 * Item tạo trước migration có thể chỉ có stock_content trong DB:
 * nạp 1 lần vào shop_stock nếu bảng SQL chưa có dòng.
 */
async function seedStock(item) {
    if (!item || !item.id || !item.stock_content) return;
    const existing = await store.getStockLines(item.id);
    // Chưa có hàng trong shop_stock, hoặc hàng tồn tại nhưng lines rỗng -> seed từ stock_content.
    if (existing === null || existing === '') await store.putStockLines(item.id, item.stock_content);
}

/**
 * Lấy ra `quantity` tài khoản và xoá khỏi kho.
 * Trả về { accounts, remaining, stockFields } — stockFields dùng để cập nhật DB.
 * SQL: transaction + row lock của Postgres nên an toàn qua nhiều instance.
 */
async function takeStock(item, quantity) {
    const qty = Math.max(1, parseInt(quantity, 10) || 1);

    if (store.useSql()) {
        return await withStockLock(item.id, async () => {
            await seedStock(item);
            // Sửa dữ liệu cũ bị lệch (nhập acc chỉ cập nhật `stock`, `line_count` vẫn 0)
            // trước khi kiểm tra/ lấy hàng, nếu không buyer bị báo "Kho chỉ còn 0 sản phẩm".
            await reconcileStock(item);
            // Nếu shop_stock vẫn chưa có dòng và không có stock_content để seed,
            // sản phẩm thực sự chưa có tài khoản trong kho — không để takeStockLines
            // tự tạo hàng trống rồi báo sai "Kho chỉ còn 0 tài khoản".
            const existingBeforeTake = await store.getStockLines(item.id);
            if (existingBeforeTake === null && !item.stock_content) {
                throw new Error('Sản phẩm chưa có tài khoản trong kho.');
            }
            const taken = await store.takeStockLines(item.id, qty);
            // User Shop đọc tồn từ line_count, Shop hệ thống đọc từ stock -> cập nhật cả hai.
            item.stock = taken.remaining;
            item.line_count = taken.remaining;
            return {
                accounts: taken.accounts,
                remaining: taken.remaining,
                stockFields: { stock: taken.remaining, line_count: taken.remaining },
            };
        });
    }

    return await withStockLock(item.gist_id || item.id, async () => {
        const current = linesFromText(item.stock_content || '');
        if (current.length < qty) throw new Error(`Kho chỉ còn ${current.length} tài khoản.`);
        const accounts = current.slice(0, qty);
        const remaining = current.slice(qty);
        const stockFields = {
            stock: remaining.length,
            line_count: remaining.length,
            stock_content: remaining.length ? remaining.join('\n') : '# HẾT HÀNG\n',
        };
        // Cập nhật row ngay trong lock để request sau đọc đúng tồn mới.
        Object.assign(item, stockFields);
        return { accounts, remaining: remaining.length, stockFields };
    });
}

/** Trả account về kho; trả field tồn kho mới để caller ghi lại DB (null nếu lỗi). */
async function restoreStock(item, accounts) {
    if (!accounts || !accounts.length) return null;
    try { return await addStock(item, accounts.join('\n')); }
    catch (e) { console.error('[shop] hoàn kho thất bại:', e.message); return null; }
}

/** Cập nhật lại stock trong DB sau khi takeStock. */
async function persistStock(item, stockFields) {
    await db.updateShopItem(item.id, stockFields);
}

/** Xoá kho khi xoá sản phẩm (chỉ có ý nghĩa ở chế độ SQL). */
async function deleteStock(itemId) {
    if (!store.useSql() || !itemId) return;
    await store.deleteStock(itemId);
}

module.exports = {
    useGist,
    createStock,
    addStock,
    reconcileStock,
    reconcileStocks,
    takeStock,
    restoreStock,
    persistStock,
    deleteStock,
    LOCAL_GIST,
    newId: () => crypto.randomUUID(),
};
