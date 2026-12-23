/**
 * @deprecated Giữ tên cũ cho call site/test cũ.
 * Kho thật đã chuyển sang `sql-store` (PostgreSQL khi có DATABASE_URL,
 * file JSON local khi không) — xem migrations/001_gist_to_postgres.sql.
 */
'use strict';
module.exports = require('./sql-store');
