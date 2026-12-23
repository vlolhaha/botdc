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
--   notepad (metadata + nội dung) -> notepad_notes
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

-- Notepad: metadata + nội dung trong cùng 1 bảng. List không đọc cột content.
-- CHECK 5MB là lớp bảo vệ thứ 2; notepad.js vẫn validate và trả lỗi 413 rõ ràng.
CREATE TABLE IF NOT EXISTS notepad_notes (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL,
    title       TEXT NOT NULL,
    size        BIGINT NOT NULL DEFAULT 0,
    content     TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ,
    updated_at  TIMESTAMPTZ,
    CONSTRAINT notepad_notes_content_max_5mb
        CHECK (octet_length(content) <= 5242880)
);
CREATE INDEX IF NOT EXISTS notepad_notes_owner_updated_idx
    ON notepad_notes (owner_id, updated_at DESC);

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
