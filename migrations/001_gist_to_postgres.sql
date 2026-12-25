-- ============================================================================
-- Chuyển kho GitHub Gist sang PostgreSQL (TiDB Cloud).
--
-- Chạy idempotent nhiều lần được: chỉ CREATE TABLE/INDEX IF NOT EXISTS.
-- Không xoá, không sửa dữ liệu cũ.
--
-- Ánh xạ namespace Gist -> bảng SQL:
--   chat                -> store_entries (namespace = 'chat')
--   orders              -> store_entries (namespace = 'orders')
--   links               -> store_entries (namespace = 'links')
--   invites             -> store_entries (namespace = 'invites')
--   invite_bindings     -> store_entries (namespace = 'invite_bindings')
--   invite_commissions  -> store_entries (namespace = 'invite_commissions')
--   user_notices        -> store_entries (namespace = 'user_notices')
--   <namespace khác>    -> store_entries (namespace = '<namespace>')
--   cloudstatus         -> store_docs    (namespace = 'cloudstatus')
--   shop stock (mỗi item 1 gist) -> shop_stock
--   plugin source (mỗi plugin 1 gist) -> plugin_sources
--   script UGPhone tạm (mỗi lần mua 1 gist) -> ug_snippets
-- ============================================================================

-- Mỗi dòng là 1 phần tử JSON của namespace (chat message, order, invite binding, notice...).
-- created_at/expires_at được tách sẵn để prune và dọn hết hạn bằng index,
-- trong khi data vẫn giữ nguyên object gốc mà code cũ đọc/ghi.
CREATE TABLE IF NOT EXISTS store_entries (
    id          BIGSERIAL PRIMARY KEY,
    namespace   TEXT NOT NULL,
    data        JSONB NOT NULL,
    created_at  TIMESTAMPTZ,
    expires_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS store_entries_namespace_id_idx
    ON store_entries (namespace, id);
CREATE INDEX IF NOT EXISTS store_entries_namespace_created_idx
    ON store_entries (namespace, created_at);
CREATE INDEX IF NOT EXISTS store_entries_expires_idx
    ON store_entries (expires_at) WHERE expires_at IS NOT NULL;

-- Tài liệu đơn (không phải mảng): cloud status, state của job nền...
CREATE TABLE IF NOT EXISTS store_docs (
    namespace   TEXT PRIMARY KEY,
    doc         JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Khoá tuần tự theo namespace giữa nhiều process/instance (SELECT ... FOR UPDATE).
CREATE TABLE IF NOT EXISTS store_locks (
    namespace TEXT PRIMARY KEY
);

-- Đánh dấu đã chạy xong từng bước migrate Gist -> SQL (script scripts/migrate-gist-to-sql.js).
CREATE TABLE IF NOT EXISTS store_migrations (
    name        TEXT PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kho shop: mỗi sản phẩm 1 dòng, lines = danh sách tài khoản (mỗi dòng 1 tài khoản).
CREATE TABLE IF NOT EXISTS shop_stock (
    item_id     TEXT PRIMARY KEY,
    lines       TEXT NOT NULL DEFAULT '',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Source code plugin: mỗi plugin 1 dòng, thay cho gist_id/gist_filename.
CREATE TABLE IF NOT EXISTS plugin_sources (
    plugin_id   TEXT PRIMARY KEY,
    filename    TEXT,
    code        TEXT NOT NULL DEFAULT '',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Script nạp localStorage UGPhone sinh mỗi lần mua: thay cho gist tạo rồi trả raw URL.
-- id là chuỗi hex ngẫu nhiên 128-bit, không đoán được; hết hạn thì job ghi mới dọn.
CREATE TABLE IF NOT EXISTS ug_snippets (
    id          TEXT PRIMARY KEY,
    content     TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ug_snippets_expires_idx
    ON ug_snippets (expires_at) WHERE expires_at IS NOT NULL;

-- Vcoin: chỉ phát sinh từ nạp tiền, giá trị 1:1 với coin, tiêu được như coin
-- nhưng không chuyển sang coin/ACOIN và không rút được.
CREATE TABLE IF NOT EXISTS vcoin_balances (
    user_id     TEXT PRIMARY KEY,
    balance     BIGINT NOT NULL DEFAULT 0,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

/* Advertisers tasks: publisher link tasks + traffic count, TTL 1-15 days. */
CREATE TABLE IF NOT EXISTS advertisers_tasks (
    id          TEXT PRIMARY KEY,
    user_key    TEXT NOT NULL,
    target_url  TEXT NOT NULL DEFAULT '',
    image_url   TEXT NOT NULL DEFAULT '',
    user_limit  INTEGER NOT NULL DEFAULT 1,
    completed   INTEGER NOT NULL DEFAULT 0,
    total_traffic INTEGER NOT NULL DEFAULT 0,
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS advertisers_tasks_expires_idx
    ON advertisers_tasks (expires_at) WHERE expires_at IS NOT NULL;

/* Acapcha challenges: server-generated challenges for pick mode, TTL 90s. */
CREATE TABLE IF NOT EXISTS acapcha_challenges (
    token       TEXT PRIMARY KEY,
    purpose     TEXT NOT NULL,
    width       INTEGER NOT NULL DEFAULT 300,
    height      INTEGER NOT NULL DEFAULT 120,
    prompt      TEXT NOT NULL DEFAULT '',
    image_data  TEXT NOT NULL DEFAULT '',
    mode        TEXT NOT NULL DEFAULT 'pick',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS acapcha_challenges_expires_idx
    ON acapcha_challenges (expires_at) WHERE expires_at IS NOT NULL;
