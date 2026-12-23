#!/usr/bin/env node
/**
 * Áp dụng schema SQL idempotent (migrations/001_gist_to_postgres.sql) vào DATABASE_URL.
 * Dùng: npm run sql:schema
 */
require('dotenv').config();

const storage = require('../sql-store');

(async () => {
    if (!storage.useSql()) {
        console.error('Thiếu DATABASE_URL.');
        process.exitCode = 1;
        return;
    }
    await storage.applySchema();
    console.log('Đã áp dụng schema SQL (idempotent).');
})().catch(e => {
    console.error('Lỗi schema:', storage.maskSecrets(e && e.message));
    process.exitCode = 1;
}).finally(() => storage.close().catch(() => {}));
