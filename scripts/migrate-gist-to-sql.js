#!/usr/bin/env node
/**
 * Migrate một lần: GitHub Gist -> PostgreSQL (TiDB Cloud).
 *
 * Chỉ chạy khi có ĐỦ GITHUB_TOKEN và DATABASE_URL. Idempotent:
 * - Namespace gist-store: đánh dấu trong store_migrations, chạy lại sẽ bỏ qua.
 *   Muốn migrate lại 1 namespace: xoá dòng store_migrations tương ứng
 *   (hoặc gọi sqlStore.clearMigration('gist-namespace:<kind>')).
 * - Notepad/shop/plugin: ON CONFLICT/kiểm tra key, không đè dữ liệu đã có trong SQL.
 *
 * Không in nội dung chat/order/note, không in DSN/mật khẩu.
 * Dùng: npm run migrate:gist   (hoặc node scripts/migrate-gist-to-sql.js)
 */
require('dotenv').config();

const db = require('../database');
const github = require('../github');
const storage = require('../sql-store');

const NAME_MAP = {
    gist_chat: 'chat',
    gist_orders: 'orders',
    gist_links: 'links',
    gist_cloud_status: 'cloudstatus',
};

function parseMeta(raw) {
    try {
        const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return row && row.id && row.ownerId ? row : null;
    } catch (e) { return null; }
}

async function alreadyDone(store, marker) {
    return store.useSql() ? await store.migrationDone(marker) : false;
}

async function markDone(store, marker) {
    if (store.useSql()) await store.markMigration(marker);
}

/** Chuyển toàn bộ namespace gist-store (chat/orders/links/cloudstatus/...). */
async function migrateNamespaces({ dbLayer, gh, store, log, summary }) {
    let rows = [];
    try { rows = await dbLayer.listKv('gist_'); } catch (e) {
        summary.errors.push(`đọc KV gist_*: ${e.message}`);
        return;
    }
    for (const kv of rows || []) {
        const key = String((kv && kv.key) || '');
        if (!key.startsWith('gist_') || !kv.value) continue;
        const kind = NAME_MAP[key] || key.slice('gist_'.length);
        const marker = `gist-namespace:${kind}`;
        if (await alreadyDone(store, marker)) { summary.skipped++; continue; }

        const filename = kind === 'cloudstatus' ? 'asynctas-cloud-status.json' : `asynctas-${kind}.json`;
        let data;
        try {
            const raw = await gh.readGistAnyFile(String(kv.value), filename);
            data = JSON.parse(raw || '{}');
        } catch (e) {
            summary.errors.push(`namespace ${kind}: ${e.message}`);
            continue;
        }
        await store.write(kind, data);
        await markDone(store, marker);
        summary.namespaces++;
        log(`  namespace ${kind}: đã chuyển`);
    }
}

/** Notepad: metadata KV + nội dung Gist -> bảng notepad_notes. */
async function migrateNotepad({ dbLayer, gh, store, summary }) {
    if (!store.useSql()) return;
    let rows = [];
    try { rows = await dbLayer.listKv('notepad:'); } catch (e) {
        summary.errors.push(`đọc KV notepad: ${e.message}`);
        return;
    }
    for (const kv of rows || []) {
        const meta = parseMeta(kv && kv.value);
        if (!meta) continue;
        if (await store.getNoteMeta(meta.ownerId, meta.id)) { summary.skipped++; continue; }
        let content;
        try {
            content = meta.gistId
                ? await gh.readGistAnyFile(meta.gistId, `note-${meta.id}.txt`)
                : String(await dbLayer.getKv(`notepad_content:${meta.id}`) || '');
        } catch (e) {
            summary.errors.push(`notepad ${meta.id}: ${e.message}`);
            continue;
        }
        if (await store.importNote(meta, content)) summary.notepad++;
        else summary.skipped++;
    }
}

/** Shop: mỗi item 1 gist (hoặc stock_content local) -> bảng shop_stock. */
async function migrateShop({ dbLayer, gh, store, summary }) {
    if (!store.useSql() || typeof dbLayer.getShopItems !== 'function') return;
    let items = [];
    try { items = await dbLayer.getShopItems(false); } catch (e) {
        summary.errors.push(`đọc shop_items: ${e.message}`);
        return;
    }
    for (const item of items || []) {
        if (!item || !item.id) continue;
        if (await store.getStockLines(item.id) !== null) { summary.skipped++; continue; }
        let text = '';
        try {
            if (item.gist_id && item.gist_id !== 'local' && item.gist_filename) {
                text = await gh.readGistAnyFile(item.gist_id, item.gist_filename);
            } else if (item.stock_content) {
                text = String(item.stock_content);
            }
        } catch (e) {
            summary.errors.push(`shop item ${item.id}: ${e.message}`);
            continue;
        }
        if (!String(text || '').trim()) continue;
        await store.putStockLines(item.id, text);
        summary.shop++;
    }
}

/** Plugin: source code trong gist -> bảng plugin_sources. */
async function migratePlugins({ dbLayer, gh, store, summary }) {
    if (!store.useSql() || typeof dbLayer.getPlugins !== 'function') return;
    let plugins = [];
    try { plugins = await dbLayer.getPlugins(); } catch (e) {
        summary.errors.push(`đọc plugins: ${e.message}`);
        return;
    }
    for (const row of plugins || []) {
        if (!row || !row.id || !row.gist_id) continue;
        if (await store.getPluginSource(row.id)) { summary.skipped++; continue; }
        try {
            const code = await gh.readGistAnyFile(row.gist_id, row.gist_filename);
            await store.putPluginSource(row.id, row.gist_filename, code);
            summary.plugins++;
        } catch (e) {
            summary.errors.push(`plugin ${row.id}: ${e.message}`);
        }
    }
}

/**
 * Chạy migrate với dependency có thể inject (test không cần Gist/DB thật).
 * allowLocal=true chỉ dùng cho test fallback file local.
 */
async function migrate({ dbLayer = db, github: gh = github, store = storage, log = console.log, allowLocal = false } = {}) {
    const summary = { namespaces: 0, notepad: 0, shop: 0, plugins: 0, skipped: 0, errors: [] };
    if (!gh.hasToken || !gh.hasToken()) {
        log('Bỏ qua migrate Gist -> SQL: chưa có GITHUB_TOKEN.');
        return summary;
    }
    if (!store.useSql() && !allowLocal) {
        log('Bỏ qua migrate Gist -> SQL: chưa có DATABASE_URL.');
        return summary;
    }
    await migrateNamespaces({ dbLayer, gh, store, log, summary });
    await migrateNotepad({ dbLayer, gh, store, summary });
    await migrateShop({ dbLayer, gh, store, summary });
    await migratePlugins({ dbLayer, gh, store, summary });
    return summary;
}

async function main() {
    if (!process.env.GITHUB_TOKEN || !process.env.DATABASE_URL) {
        console.log('Bỏ qua migrate Gist -> SQL: cần đủ GITHUB_TOKEN và DATABASE_URL.');
        return;
    }
    await storage.applySchema();
    const summary = await migrate();
    console.log(`Migrate xong: namespace=${summary.namespaces}, notepad=${summary.notepad}, `
        + `shop=${summary.shop}, plugin=${summary.plugins}, bỏ qua=${summary.skipped}, lỗi=${summary.errors.length}`);
    for (const err of summary.errors.slice(0, 50)) {
        console.error('  -', storage.maskSecrets(err).slice(0, 300));
    }
    if (summary.errors.length) process.exitCode = 1;
}

if (require.main === module) {
    main()
        .catch(e => {
            console.error('Migrate lỗi:', storage.maskSecrets(e && e.message));
            process.exitCode = 1;
        })
        .finally(() => storage.close().catch(() => {}));
}

module.exports = { migrate, NAME_MAP };
