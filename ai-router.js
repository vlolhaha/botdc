'use strict';
/**
 * AI API gateway - OpenAI-compatible router cho ASYNCTAS.
 *
 * User gọi:  POST /v1/chat/completions   (Authorization: Bearer ask-...)
 *            GET  /v1/models
 *
 * - Model ở client là "A/<model-id>"; router gỡ tiền tố "A/" và tìm provider sở hữu model đó.
 * - Provider quản lý trong admin (KV): name, baseUrl (OpenAI-compatible), apiKeys[] (nhiều key,
 *   xoay vòng + tự thử key khác khi key lỗi), pricePer2M, modelPrices{}, models[],
 *   hidden[], manual[]. Xoá model => ẩn khỏi /v1/models và không dùng được.
 * - Tính phí: mặc định 1000 xu / 2.000.000 token, admin chỉnh được theo provider
 *   và override theo từng model.
 * - Usage theo ownerKey (discord_id hoặc web_<id>): input/output/cache/total/requests/toolCalls.
 * - Lỗi trả về dạng dễ hiểu của router, KHÔNG trả lỗi gốc của provider.
 */
const crypto = require('crypto');
const db = require('./database');

const PROVIDER_PREFIX = 'ai:provider:';
const KEY_PREFIX = 'ai:key:';
const KEYHASH_PREFIX = 'ai:keyhash:';
const USER_KEYS_PREFIX = 'ai:userkeys:';
const OWNER_USAGE_PREFIX = 'ai:usage:';
const TODAY_USAGE_PREFIX = 'ai:usage:day:';
const KEY_USAGE_PREFIX = 'ai:keyusage:';

const MAX_KEYS_PER_USER = 10;
const DEFAULT_PRICE_PER_2M = 1000;  // xu / 2.000.000 token (mặc định, admin chỉnh được)
const COST_TOKEN_TOKENS = 2_000_000;
const MAX_PROVIDER_KEYS = 20;   // tối đa 20 API key/provider
const MAX_PRICE_PER_2M = 1_000_000_000;
const COST_TOKEN_DIVISOR = 2000; // 1000 xu / 2000 token (giữ cho tương thích ngược)
const MIN_BALANCE_TO_CALL = 1;   // cần >= 1 xu để gọi
const UPSTREAM_TIMEOUT_MS = 120 * 1000;
const FETCH_MODELS_TIMEOUT_MS = 15 * 1000;
const RATE_LIMIT_PER_MINUTE = 60;

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function balanceKey(user) {
    return user && user.discord_id ? String(user.discord_id) : `web_${user && user.id}`;
}

function randomKey() {
    const bytes = crypto.randomBytes(44);
    let out = '';
    for (let i = 0; i < 44; i++) out += B62[bytes[i] % B62.length];
    return `ask-${out}`;
}

function keyHash(key) {
    return crypto.createHash('sha256').update(String(key)).digest('hex');
}

function nowIso() {
    return new Date().toISOString();
}

/** Giá xu / 2M token: số nguyên 0..MAX_PRICE_PER_2M; null/'' => mặc định. */
function sanitizePrice(value, { allowDefault = false } = {}) {
    if (value === undefined) return allowDefault ? DEFAULT_PRICE_PER_2M : undefined;
    if (value === null || String(value).trim() === '') {
        return allowDefault ? DEFAULT_PRICE_PER_2M : null; // null = xoá override
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE_PER_2M) {
        throw new Error(`Giá phải là số từ 0 đến ${MAX_PRICE_PER_2M} xu.`);
    }
    return Math.floor(n);
}

/** Chuẩn hoá danh sách API key: trim, bỏ rỗng, dedupe, giới hạn số lượng + độ dài. */
function sanitizeApiKeys(value) {
    let list = Array.isArray(value) ? value : (value === undefined || value === null ? [] : String(value).split(/\r?\n/));
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        const k = String(raw || '').trim().slice(0, 2048);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(k);
        if (out.length >= MAX_PROVIDER_KEYS) break;
    }
    return out;
}

function sanitizeModelPrices(value) {
    const out = {};
    if (!value || typeof value !== 'object') return out;
    for (const [modelId, price] of Object.entries(value)) {
        const id = String(modelId || '').trim().slice(0, 200);
        if (!id) continue;
        const p = sanitizePrice(price);
        if (p !== undefined && p !== null) out[id] = p;
    }
    return out;
}

/**
 * Chuẩn hoá bản ghi provider đọc từ KV (migration apiKey đơn -> apiKeys[]).
 * Không ghi lại KV ở đây; lần save kế tiếp sẽ lưu bản đã chuẩn hoá.
 */
function normalizeProvider(p) {
    if (!p || typeof p !== 'object') return p;
    if (!Array.isArray(p.apiKeys)) {
        p.apiKeys = p.apiKey ? sanitizeApiKeys([p.apiKey]) : [];
    } else {
        p.apiKeys = sanitizeApiKeys(p.apiKeys);
    }
    delete p.apiKey;
    try {
        p.pricePer2M = sanitizePrice(p.pricePer2M, { allowDefault: false });
        if (p.pricePer2M === undefined) p.pricePer2M = null;
    } catch (e) {
        p.pricePer2M = null; // bản ghi giá hỏng -> về mặc định, không làm chết provider
    }
    try {
        p.modelPrices = sanitizeModelPrices(p.modelPrices);
    } catch (e) {
        p.modelPrices = {};
    }
    return p;
}

function todayStr() {
    return new Date().toISOString().slice(0, 10);
}

async function readKvJson(key) {
    const raw = await db.getKv(key).catch(() => null);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

// ==================== PROVIDERS ====================
async function listProviders() {
    const rows = await db.listKv(PROVIDER_PREFIX).catch(() => []);
    const out = [];
    for (const row of rows || []) {
        if (!row || !row.value) continue;
        try {
            const p = JSON.parse(row.value);
            if (p && p.id) out.push(normalizeProvider(p));
        } catch (e) { /* bỏ qua provider hỏng */ }
    }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

async function getProvider(id) {
    const p = await readKvJson(PROVIDER_PREFIX + String(id));
    return p ? normalizeProvider(p) : null;
}

async function saveProvider(provider) {
    await db.setKv(PROVIDER_PREFIX + provider.id, JSON.stringify(provider));
}

async function deleteProvider(id) {
    await db.deleteKv(PROVIDER_PREFIX + String(id));
}

/** Giá provider (xu / 2M token): provider.pricePer2M nếu hợp lệ, không thì mặc định. */
function providerDefaultPrice(p) {
    const raw = p && p.pricePer2M;
    if (raw === null || raw === undefined || String(raw).trim() === '') return DEFAULT_PRICE_PER_2M;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_PRICE_PER_2M;
}

/** Giá hiệu lực cho 1 model: override theo model -> giá provider -> mặc định. */
function effectivePrice(provider, modelId) {
    const mp = (provider && provider.modelPrices) || {};
    if (Object.prototype.hasOwnProperty.call(mp, modelId)) {
        const n = Number(mp[modelId]);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return providerDefaultPrice(provider);
}

/** Model union của 1 provider: (fetched ∪ manual) − hidden. */
function providerModelIds(p) {
    const fetched = Array.isArray(p.models) ? p.models : [];
    const manual = Array.isArray(p.manual) ? p.manual : [];
    const hidden = new Set(Array.isArray(p.hidden) ? p.hidden : []);
    const set = new Set([...fetched, ...manual]);
    hidden.forEach(id => set.delete(id));
    return [...set];
}

/** Tất cả model khả dụng, dạng "A/<id>". includePricing=true (dashboard) thêm pricePer2M. */
async function aggregatedModels({ includePricing = false } = {}) {
    const providers = await listProviders();
    const out = [];
    for (const p of providers) {
        if (p.enabled === false) continue;
        for (const id of providerModelIds(p)) {
            const model = { id: `A/${id}`, object: 'model', created: Math.floor(new Date(p.createdAt || Date.now()).getTime() / 1000) || 0, owned_by: p.name };
            if (includePricing) model.pricePer2M = effectivePrice(p, id);
            out.push(model);
        }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Tìm provider sở hữu model thuần (không tiền tố). */
async function findProviderForModel(rawModel) {
    const providers = await listProviders();
    for (const p of providers) {
        if (p.enabled === false) continue;
        if (providerModelIds(p).includes(rawModel)) return p;
    }
    return null;
}

async function fetchRemoteModelsOnce(baseUrl, apiKey) {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const url = `${base}/models`;
    const headers = { 'Accept': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_MODELS_TIMEOUT_MS);
    try {
        const res = await fetch(url, { headers, signal: ctrl.signal });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const data = await res.json().catch(() => null);
        const list = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : (data && Array.isArray(data.models) ? data.models : []));
        const ids = list.map(m => String((m && (m.id || m.name)) || '').trim()).filter(Boolean);
        return { ok: true, ids };
    } catch (e) {
        return { ok: false, error: (e && e.name === 'AbortError') ? 'timeout' : 'network' };
    } finally {
        clearTimeout(timer);
    }
}

/** Thử lần lượt các key; key đầu tiên không lỗi HTTP xác thực sẽ dùng kết quả đó. */
async function fetchRemoteModels(baseUrl, apiKeys) {
    const keys = sanitizeApiKeys(apiKeys);
    if (!keys.length) return fetchRemoteModelsOnce(baseUrl, null);
    let last = { ok: false, error: 'HTTP 401' };
    for (const key of keys.slice(0, MAX_PROVIDER_KEYS)) {
        const res = await fetchRemoteModelsOnce(baseUrl, key);
        if (res.ok) return res;
        last = res;
        // Lỗi xác thực/quyền: thử key tiếp theo; lỗi khác (timeout/network/HTTP 5xx) cũng thử key khác cho chắc.
    }
    return last;
}

async function createProvider({ name, baseUrl, apiKey, apiKeys, pricePer2M }) {
    const cleanName = String(name || '').trim().slice(0, 80);
    const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '').slice(0, 500);
    const keys = sanitizeApiKeys(apiKeys !== undefined ? apiKeys : apiKey);
    if (cleanName.length < 2) throw new Error('Tên provider tối thiểu 2 ký tự.');
    if (!/^https?:\/\//i.test(cleanBase)) throw new Error('Base URL phải là http(s).');
    const price = sanitizePrice(pricePer2M !== undefined && pricePer2M !== null && String(pricePer2M).trim() !== '' ? pricePer2M : undefined, { allowDefault: false });
    const id = crypto.randomBytes(8).toString('hex');
    const result = await fetchRemoteModels(cleanBase, keys);
    const provider = {
        id,
        name: cleanName,
        baseUrl: cleanBase,
        apiKeys: keys,
        pricePer2M: price === undefined ? null : price,
        modelPrices: {},
        models: result.ok ? result.ids : [],
        hidden: [],
        manual: [],
        enabled: true,
        createdAt: nowIso(),
        fetchError: result.ok ? null : result.error,
    };
    await saveProvider(provider);
    return { provider: maskProvider(provider), modelCount: providerModelIds(provider).length, fetchError: provider.fetchError };
}

function maskProvider(p, { revealKey = false } = {}) {
    if (!p) return null;
    const keys = sanitizeApiKeys(p.apiKeys);
    const tails = keys.map(k => String(k).slice(-4));
    return {
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        hasApiKey: keys.length > 0,
        apiKeysCount: keys.length,
        apiKeysTails: tails,
        apiKeyTail: tails[0] || '',
        apiKey: revealKey ? keys.join('\n') : undefined,
        pricePer2M: providerDefaultPrice(p),
        priceOverridden: (() => { const raw = p.pricePer2M; if (raw === null || raw === undefined || String(raw).trim() === '') return false; const n = Number(raw); return Number.isFinite(n) && n >= 0; })(),
        modelPrices: { ...(p.modelPrices || {}) },
        models: providerModelIds(p),
        hidden: p.hidden || [],
        manual: p.manual || [],
        enabled: p.enabled !== false,
        createdAt: p.createdAt,
        fetchError: p.fetchError || null,
    };
}

async function updateProvider(id, patch) {
    const p = await getProvider(id);
    if (!p) return null;
    if (patch.name !== undefined) {
        const n = String(patch.name || '').trim().slice(0, 80);
        if (n.length < 2) throw new Error('Tên provider tối thiểu 2 ký tự.');
        p.name = n;
    }
    if (patch.baseUrl !== undefined) {
        const b = String(patch.baseUrl || '').trim().replace(/\/+$/, '').slice(0, 500);
        if (!/^https?:\/\//i.test(b)) throw new Error('Base URL phải là http(s).');
        p.baseUrl = b;
    }
    if (patch.apiKeys !== undefined || patch.apiKey !== undefined) {
        p.apiKeys = sanitizeApiKeys(patch.apiKeys !== undefined ? patch.apiKeys : patch.apiKey);
    }
    if (patch.pricePer2M !== undefined) {
        const raw = patch.pricePer2M;
        if (raw === null || String(raw).trim() === '') {
            p.pricePer2M = null; // xoá override -> về mặc định
        } else {
            p.pricePer2M = sanitizePrice(raw);
        }
    }
    if (patch.modelPrices !== undefined) {
        p.modelPrices = sanitizeModelPrices(patch.modelPrices);
    }
    if (patch.enabled !== undefined) p.enabled = !!patch.enabled;
    await saveProvider(p);
    return maskProvider(p);
}

async function deleteProviderById(id) {
    providerKeyCursor.delete(String(id)); // tránh Map giữ key cũ của provider đã xoá
    await deleteProvider(id);
}

async function refetchProviderModels(id) {
    const p = await getProvider(id);
    if (!p) return { ok: false, error: 'not found' };
    const result = await fetchRemoteModels(p.baseUrl, p.apiKeys);
    p.fetchError = result.ok ? null : result.error;
    if (result.ok) p.models = result.ids;
    await saveProvider(p);
    return { ok: true, provider: maskProvider(p), fetchError: p.fetchError };
}

async function hideProviderModel(id, modelId) {
    const p = await getProvider(id);
    if (!p) return null;
    const target = String(modelId || '').trim();
    p.hidden = [...new Set([...(p.hidden || []), target])];
    p.manual = (p.manual || []).filter(m => m !== target);
    await saveProvider(p);
    return maskProvider(p);
}

async function showProviderModel(id, modelId) {
    const p = await getProvider(id);
    if (!p) return null;
    const target = String(modelId || '').trim();
    p.hidden = (p.hidden || []).filter(m => m !== target);
    await saveProvider(p);
    return maskProvider(p);
}

async function addManualModel(id, modelId, pricePer2M) {
    const p = await getProvider(id);
    if (!p) return null;
    const target = String(modelId || '').trim().slice(0, 200);
    if (target.length < 1) throw new Error('Nhập model id.');
    p.manual = [...new Set([...(p.manual || []), target])];
    p.hidden = (p.hidden || []).filter(m => m !== target);
    if (pricePer2M !== undefined && pricePer2M !== null && String(pricePer2M).trim() !== '') {
        p.modelPrices = { ...(p.modelPrices || {}), [target]: sanitizePrice(pricePer2M) };
    }
    await saveProvider(p);
    return maskProvider(p);
}

/** Đặt/xoá giá riêng cho 1 model (null/'' = xoá override, về giá provider). */
async function setModelPrice(id, modelId, pricePer2M) {
    const p = await getProvider(id);
    if (!p) return null;
    const target = String(modelId || '').trim().slice(0, 200);
    if (target.length < 1) throw new Error('Nhập model id.');
    p.modelPrices = { ...(p.modelPrices || {}) };
    if (pricePer2M === undefined || pricePer2M === null || String(pricePer2M).trim() === '') {
        delete p.modelPrices[target];
    } else {
        p.modelPrices[target] = sanitizePrice(pricePer2M);
    }
    await saveProvider(p);
    return maskProvider(p);
}

// ==================== USER KEYS ====================
async function listUserKeys(user) {
    const idsRaw = await db.getKv(USER_KEYS_PREFIX + user.id).catch(() => null);
    let ids = [];
    try { ids = JSON.parse(idsRaw || '[]'); } catch (e) { ids = []; }
    const out = [];
    for (const id of ids) {
        const k = await readKvJson(KEY_PREFIX + id);
        if (k) out.push(k);
    }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

async function createUserKey(user, name) {
    const existing = await listUserKeys(user);
    if (existing.length >= MAX_KEYS_PER_USER) {
        throw new Error(`Bạn đã tạo tối đa ${MAX_KEYS_PER_USER} API keys.`);
    }
    const raw = randomKey();
    const id = crypto.randomBytes(8).toString('hex');
    const owner = balanceKey(user);
    const record = {
        id,
        userId: String(user.id),
        name: String(name || 'API key').trim().slice(0, 80) || 'API key',
        keyHash: keyHash(raw),
        prefix: raw.slice(0, 12),
        last4: raw.slice(-4),
        ownerKey: owner,
        createdAt: nowIso(),
    };
    await db.setKv(KEY_PREFIX + id, JSON.stringify(record));
    await db.setKv(KEYHASH_PREFIX + record.keyHash, JSON.stringify({ id }));
    const idsRaw = await db.getKv(USER_KEYS_PREFIX + user.id).catch(() => null);
    let ids = [];
    try { ids = JSON.parse(idsRaw || '[]'); } catch (e) { ids = []; }
    ids.push(id);
    await db.setKv(USER_KEYS_PREFIX + user.id, JSON.stringify(ids));
    // Lưu usage khởi tạo 0
    if (!(await db.getKv(OWNER_USAGE_PREFIX + owner))) {
        await db.setKv(OWNER_USAGE_PREFIX + owner, JSON.stringify(emptyUsage()));
    }
    return { id: record.id, name: record.name, createdAt: record.createdAt, key: raw, prefix: record.prefix, last4: record.last4 };
}

async function deleteUserKey(user, keyId) {
    const idsRaw = await db.getKv(USER_KEYS_PREFIX + user.id).catch(() => null);
    let ids = [];
    try { ids = JSON.parse(idsRaw || '[]'); } catch (e) { ids = []; }
    const target = String(keyId);
    const record = await readKvJson(KEY_PREFIX + target);
    if (!record || String(record.userId) !== String(user.id)) {
        throw new Error('API key không tồn tại.');
    }
    ids = ids.filter(id => id !== target);
    await db.setKv(USER_KEYS_PREFIX + user.id, JSON.stringify(ids));
    if (record.keyHash) await db.deleteKv(KEYHASH_PREFIX + record.keyHash).catch(() => {});
    await db.deleteKv(KEY_PREFIX + target);
    await db.deleteKv(KEY_USAGE_PREFIX + target).catch(() => {});
}

async function findKeyByHash(hash) {
    const indexed = await readKvJson(KEYHASH_PREFIX + String(hash));
    if (indexed && indexed.id) {
        const k = await readKvJson(KEY_PREFIX + indexed.id);
        if (k && k.keyHash === hash) return k;
    }
    // Fallback: quét toàn bộ (key tạo trước khi có index)
    const rawKeys = await db.listKv(KEY_PREFIX).catch(() => []);
    for (const row of rawKeys || []) {
        if (!row || !row.value) continue;
        try {
            const k = JSON.parse(row.value);
            if (k && k.keyHash === hash) return k;
        } catch (e) { /* skip */ }
    }
    return null;
}

// ==================== USAGE / BILLING ====================
function emptyUsage() {
    return { inputTokens: 0, outputTokens: 0, cacheTokens: 0, totalTokens: 0, requests: 0, toolCalls: 0, updatedAt: nowIso() };
}

async function bumpUsage(ownerKey, delta, todayDelta) {
    const d = {
        inputTokens: Number(delta.inputTokens) || 0,
        outputTokens: Number(delta.outputTokens) || 0,
        cacheTokens: Number(delta.cacheTokens) || 0,
        totalTokens: Number(delta.totalTokens) || 0,
        requests: Number(delta.requests) || 0,
        toolCalls: Number(delta.toolCalls) || 0,
    };
    const cur = await readKvJson(OWNER_USAGE_PREFIX + ownerKey) || emptyUsage();
    const next = {
        inputTokens: cur.inputTokens + d.inputTokens,
        outputTokens: cur.outputTokens + d.outputTokens,
        cacheTokens: cur.cacheTokens + d.cacheTokens,
        totalTokens: cur.totalTokens + d.totalTokens,
        requests: cur.requests + d.requests,
        toolCalls: cur.toolCalls + d.toolCalls,
        updatedAt: nowIso(),
    };
    await db.setKv(OWNER_USAGE_PREFIX + ownerKey, JSON.stringify(next));
    if (todayDelta) {
        const dayKey = TODAY_USAGE_PREFIX + todayStr() + ':' + ownerKey;
        const curDay = await readKvJson(dayKey) || emptyUsage();
        const nextDay = { ...curDay, ...d, updatedAt: nowIso() };
        nextDay.inputTokens = (curDay.inputTokens || 0) + d.inputTokens;
        nextDay.outputTokens = (curDay.outputTokens || 0) + d.outputTokens;
        nextDay.cacheTokens = (curDay.cacheTokens || 0) + d.cacheTokens;
        nextDay.totalTokens = (curDay.totalTokens || 0) + d.totalTokens;
        nextDay.requests = (curDay.requests || 0) + d.requests;
        nextDay.toolCalls = (curDay.toolCalls || 0) + d.toolCalls;
        await db.setKv(dayKey, JSON.stringify(nextDay));
    }
    return next;
}

async function getUsage(ownerKey) {
    const total = await readKvJson(OWNER_USAGE_PREFIX + ownerKey) || emptyUsage();
    const today = await readKvJson(TODAY_USAGE_PREFIX + todayStr() + ':' + ownerKey) || emptyUsage();
    return { total, today };
}

/** Tính cache token từ phản hồi usage (OpenAI compatible). */
function cacheTokensFromUsage(usage) {
    if (!usage || typeof usage !== 'object') return 0;
    const details = usage.prompt_tokens_details || usage.input_tokens_details || {};
    const cached = Number(details.cached_tokens ?? usage.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0) || 0;
    return cached;
}

function costForTokens(tokens, pricePer2M = DEFAULT_PRICE_PER_2M) {
    const price = Number(pricePer2M);
    const p = Number.isFinite(price) && price >= 0 ? Math.floor(price) : DEFAULT_PRICE_PER_2M;
    return Math.ceil(((Number(tokens) || 0) * p) / COST_TOKEN_TOKENS);
}

const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const MAX_OUTPUT_ESTIMATE = 32000;

/** Ước lượng input token từ messages + tools (khi provider không trả usage). */
function estimateInputTokens(body) {
    let chars = 0;
    try { chars += JSON.stringify(body.messages || []).length; } catch (e) { /* ignore */ }
    try { if (body.tools) chars += JSON.stringify(body.tools).length; } catch (e) { /* ignore */ }
    return Math.max(1, Math.ceil(chars / 4));
}

/** Ước lượng output token theo max_tokens client xin (mặc định 4096, cap 32k). */
function estimateOutputTokens(body) {
    const raw = Number(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens) || DEFAULT_MAX_OUTPUT_TOKENS;
    return Math.min(MAX_OUTPUT_ESTIMATE, Math.max(1, raw));
}

/**
 * Đặt cọc xu TRƯỚC khi gọi provider để tránh gọi tốn kém khi tài khoản gần 0.
 * Dùng tryDebitCoins (atomic); fallback read/modify/write nếu thiếu helper.
 */
async function reserveCoins(ownerKey, reserveCost) {
    const cost = Math.max(1, Math.floor(Number(reserveCost)) || 1);
    try {
        const debit = await db.tryDebitCoins(ownerKey, cost);
        if (debit && typeof debit.ok === 'boolean') return { ok: debit.ok, reserveCost: cost, balance: debit.balance };
    } catch (e) { /* fallback bên dưới */ }
    const bal = await db.getCoins(ownerKey).catch(() => 0);
    if (Number(bal) < cost) return { ok: false, reserveCost: cost, balance: Number(bal) || 0 };
    const after = await db.updateCoins(ownerKey, -cost).catch(() => bal);
    return { ok: true, reserveCost: cost, balance: after };
}

/**
 * Quyết toán sau khi có usage thật: actualCost < cọc => hoàn phần dư;
 * actualCost > cọc => trừ thêm (updateCoins tự floor 0, không bao giờ âm).
 */
async function settleCoins(ownerKey, reserveCost, actualTokens, pricePer2M = DEFAULT_PRICE_PER_2M) {
    const actualCost = costForTokens(actualTokens, pricePer2M);
    const diff = actualCost - reserveCost;
    if (diff !== 0) {
        if (diff > 0) console.error(`[ai-router] thu vượt tiền cọc ${diff} xu (owner ${ownerKey}) — RPC clamp floor-0 có thể nuốt phần này`);
        await db.updateCoins(ownerKey, -diff).catch(() => {});
    }
    return actualCost;
}

/** Hoàn toàn bộ tiền cọc (khi gọi provider lỗi trước khi sinh nội dung). */
async function refundReserve(ownerKey, reserveCost) {
    if (reserveCost > 0) await db.updateCoins(ownerKey, reserveCost).catch(() => {});
}

// ==================== PROXY / CHAT COMPLETIONS ====================
// Xoay vòng key theo từng provider (in-memory): mỗi request bắt đầu từ vị trí kế tiếp.
const providerKeyCursor = new Map();
function rotatedProviderKeys(providerId, keys) {
    if (!keys.length) return [];
    const cur = providerKeyCursor.get(providerId) || 0;
    providerKeyCursor.set(providerId, (cur + 1) % keys.length);
    return keys.map((_, i) => keys[(cur + i) % keys.length]);
}

const rateBuckets = new Map(); // ownerKey -> [timestamps]

function rateLimitOk(ownerKey) {
    const now = Date.now();
    const windowMs = 60 * 1000;
    const bucket = (rateBuckets.get(ownerKey) || []).filter(t => now - t < windowMs);
    if (bucket.length >= RATE_LIMIT_PER_MINUTE) {
        rateBuckets.set(ownerKey, bucket);
        return false;
    }
    bucket.push(now);
    rateBuckets.set(ownerKey, bucket);
    // Dọn key rỗng để Map không phình vô hạn theo số ownerKey.
    if (bucket.length === 0) rateBuckets.delete(ownerKey);
    return true;
}

function upstreamErrorMessage(status) {
    if (status === 400) return 'Yêu cầu không hợp lệ (model/messages/tools bị lỗi định dạng).';
    if (status === 401 || status === 403) return 'API key của provider sai hoặc hết quyền — báo admin kiểm tra.';
    if (status === 404) return 'Model hoặc endpoint không tồn tại trên provider này.';
    if (status === 429) return 'Provider đang quá tải, thử lại sau ít phút.';
    if (status >= 500) return 'Provider đang gặp sự cố, thử lại sau ít phút.';
    if (status === 408) return 'Provider phản hồi quá chậm (timeout), thử lại sau.';
    return `Provider trả về lỗi (mã ${status}), báo admin nếu lặp lại.`;
}

function notFoundMessage() {
    return { error: { message: 'Model không tồn tại hoặc đã bị xoá khỏi quản trị AI — báo admin.', type: 'model_not_found', code: 'model_not_found' } };
}

function authMissingMessage() {
    return { error: { message: 'Thiếu API key. Gửi header "Authorization: Bearer ask-...".', type: 'invalid_api_key', code: 'invalid_api_key' } };
}

function invalidKeyMessage() {
    return { error: { message: 'API key không hợp lệ hoặc đã bị xoá.', type: 'invalid_api_key', code: 'invalid_api_key' } };
}

function insufficientBalanceMessage() {
    return { error: { message: 'Không đủ xu để gọi AI API. Nạp thêm xu rồi thử lại.', type: 'insufficient_quota', code: 'insufficient_quota' } };
}

function rateLimitMessage() {
    return { error: { message: `Vượt quá ${RATE_LIMIT_PER_MINUTE} request/phút. Thử lại sau ít phút.`, type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' } };
}

/** Chuẩn hoá tool_calls sai định dạng của model. */
function fixToolCalls(message) {
    if (!message || !Array.isArray(message.tool_calls)) return message;
    const fixed = [];
    for (const tc of message.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const fn = tc.function && typeof tc.function === 'object' ? tc.function : {};
        let args = fn.arguments;
        if (args !== undefined && typeof args !== 'string') {
            try { args = JSON.stringify(args); } catch (e) { args = '{}'; }
        }
        if (typeof args !== 'string' || args.trim() === '') args = '{}';
        const name = String(fn.name || '').trim();
        if (!name) continue; // không có tên hàm => bỏ qua
        fixed.push({
            id: String(tc.id || `call_${crypto.randomBytes(12).toString('hex')}`),
            type: 'function',
            function: { name, arguments: args },
        });
    }
    message.tool_calls = fixed.length ? fixed : undefined;
    return message;
}

function countToolCalls(message) {
    return message && Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
}

function estimateTokensFromText(text) {
    return Math.max(1, Math.ceil(String(text || '').length / 4));
}

function stripAPrefix(model) {
    const m = String(model || '').trim();
    return m.startsWith('A/') ? m.slice(2) : m;
}

/** Proxy /v1/chat/completions */
async function chatCompletions(req, res) {
    const auth = String(req.headers['authorization'] || '');
    const match = /^Bearer\s+(ask-[A-Za-z0-9]+)$/i.exec(auth.trim());
    if (!match) {
        return res.status(401).json(authMissingMessage());
    }
    const keyRecord = await findKeyByHash(keyHash(match[1]));
    if (!keyRecord) return res.status(401).json(invalidKeyMessage());
    const ownerKey = keyRecord.ownerKey;

    if (!rateLimitOk(ownerKey)) {
        return res.status(429).json(rateLimitMessage());
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawModel = stripAPrefix(body.model);
    if (!rawModel) {
        return res.status(400).json({ error: { message: 'Thiếu "model" (dạng "A/<model-id>").', type: 'invalid_request_error', code: 'missing_model' } });
    }
    const provider = await findProviderForModel(rawModel);
    if (!provider) return res.status(404).json(notFoundMessage());

    const upstreamBody = { ...body, model: rawModel };
    const wantsStream = body.stream === true;
    if (wantsStream && !body.stream_options) {
        upstreamBody.stream_options = { include_usage: true };
    }

    const modelPrice = effectivePrice(provider, rawModel);

    // Đặt cọc theo ước lượng token (input + output tối đa xin phép).
    // Tiền cọc được hoàn lại phần dư sau khi có usage thật; lỗi provider được hoàn đủ.
    const reserveCost = costForTokens(estimateInputTokens(body) + estimateOutputTokens(body), modelPrice);
    const reserve = await reserveCoins(ownerKey, reserveCost);
    if (!reserve.ok) {
        return res.status(402).json({
            error: {
                message: `Không đủ xu cho request này: cần tạm tính khoảng ${reserve.reserveCost} xu (theo độ dài nội dung + max_tokens), tài khoản còn ${reserve.balance} xu. Nạp thêm xu rồi thử lại.`,
                type: 'insufficient_quota', code: 'insufficient_quota',
                requiredCoins: reserve.reserveCost, balance: reserve.balance,
            },
        });
    }

    const baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '');
    const url = `${baseUrl}/chat/completions`;
    const providerKeys = provider.apiKeys || [];
    // Round-robin: thử key bắt đầu từ vị trí xoay vòng; nếu key bị 401/403 thử key kế tiếp (tối đa 3 lượt).
    const keyOrder = rotatedProviderKeys(provider.id, providerKeys);
    const maxAttempts = Math.max(1, Math.min(3, keyOrder.length || 1));

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);

    let upstreamRes = null;
    let lastFailStatus = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const headers = { 'Content-Type': 'application/json', 'Accept': wantsStream ? 'text/event-stream' : 'application/json' };
        const key = keyOrder.length ? keyOrder[attempt % keyOrder.length] : null;
        if (key) headers['Authorization'] = `Bearer ${key}`;
        try {
            upstreamRes = await fetch(url, { method: 'POST', headers, body: JSON.stringify(upstreamBody), signal: ctrl.signal });
        } catch (e) {
            clearTimeout(timer);
            await refundReserve(ownerKey, reserveCost);
            const msg = (e && e.name === 'AbortError')
                ? 'Provider phản hồi quá chậm, thử lại.'
                : 'Không kết nối được tới provider, thử lại sau.';
            return res.status(502).json({ error: { message: msg, type: 'upstream_error', code: 'upstream_unreachable' } });
        }
        if (upstreamRes.ok) break;
        const st = upstreamRes.status;
        if (st !== 401 && st !== 403) break; // lỗi khác: xử lý ở nhánh bên dưới
        lastFailStatus = st;
        const errText = await upstreamRes.text().catch(() => '');
        console.error(`[ai-router] provider ${provider.name} key #${attempt + 1}/${keyOrder.length} bị ${st}: ${errText.slice(0, 200)}`);
        upstreamRes = null; // thử key khác
    }
    if (!upstreamRes) {
        clearTimeout(timer);
        await refundReserve(ownerKey, reserveCost);
        console.error(`[ai-router] provider ${provider.name}: tất cả key đều bị ${lastFailStatus}`);
        return res.status(502).json({ error: { message: upstreamErrorMessage(lastFailStatus || 401), type: 'upstream_error', code: 'upstream_error' } });
    }

    const status = upstreamRes.status;
    if (!upstreamRes.ok) {
        // Đọc body để log lỗi gốc (không trả về client)
        const errText = await upstreamRes.text().catch(() => '');
        clearTimeout(timer);
        await refundReserve(ownerKey, reserveCost);
        console.error(`[ai-router] provider ${provider.name} error ${status}: ${errText.slice(0, 300)}`);
        return res.status(status === 429 ? 429 : 502).json({ error: { message: upstreamErrorMessage(status), type: 'upstream_error', code: 'upstream_error' } });
    }

    if (!wantsStream) {
        let data = null;
        try { data = await upstreamRes.json(); } catch (e) {
            await refundReserve(ownerKey, reserveCost);
            clearTimeout(timer);
            return res.status(502).json({ error: { message: 'Provider trả về dữ liệu không đọc được.', type: 'upstream_error', code: 'upstream_bad_json' } });
        }
        const usage = data && data.usage ? data.usage : null;
        const message = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message : null;
        if (message) fixToolCalls(message);
        const toolCalls = countToolCalls(message);
        const prompt = Number(usage && (usage.prompt_tokens ?? usage.input_tokens)) || 0;
        const completion = Number(usage && (usage.completion_tokens ?? usage.output_tokens)) || 0;
        const cache = cacheTokensFromUsage(usage);
        const total = Number(usage && usage.total_tokens) || (prompt + completion);
        // Quyết toán tiền cọc theo usage thật + ghi nhận số liệu.
        if (total > 0) {
            await settleCoins(ownerKey, reserveCost, total, modelPrice);
            await bumpUsage(ownerKey, { inputTokens: prompt, outputTokens: completion, cacheTokens: cache, totalTokens: total, requests: 1, toolCalls }, true);
        } else {
            await refundReserve(ownerKey, reserveCost);
            await bumpUsage(ownerKey, { requests: 1, toolCalls }, true);
        }
        clearTimeout(timer);
        return res.json(data);
    }

    req.on('close', () => { try { ctrl.abort(); } catch (e) { /* đã đóng */ } });
    // ---- Stream (SSE passthrough + đếm token) ----
    res.status(200);
    res.set('Content-Type', 'text/event-stream; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    res.set('Connection', 'keep-alive');
    res.flushHeaders && res.flushHeaders();

    let outputChars = 0;
    let capturedUsage = null;
    let toolCalls = 0;
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        if (upstreamRes.body && upstreamRes.body.getReader) {
            const reader = upstreamRes.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                outputChars += chunk.length;
                // Trích usage nếu provider gửi kèm (stream_options.include_usage)
                buffer += chunk;
                let idx;
                while ((idx = buffer.indexOf('\n\n')) >= 0) {
                    const eventBlock = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + 2);
                    for (const line of eventBlock.split('\n')) {
                        const m = /^data:\s*(.+)$/.exec(line.trim());
                        if (!m) continue;
                        const payload = m[1].trim();
                        if (payload === '[DONE]') continue;
                        try {
                            const json = JSON.parse(payload);
                            if (json && json.usage) capturedUsage = json.usage;
                            const choice = json && json.choices && json.choices[0];
                            const delta = choice && choice.delta;
                            if (delta && Array.isArray(delta.tool_calls)) {
                                toolCalls += delta.tool_calls.filter(tc => tc && tc.function && tc.function.name).length;
                            }
                        } catch (e) { /* chunk không phải JSON hợp lệ, bỏ qua */ }
                    }
                }
                res.write(chunk);
            }
        } else {
            // Fallback: đọc toàn bộ text rồi ghi ra (không stream thật, vẫn chạy được)
            const text = await upstreamRes.text();
            outputChars += text.length;
            res.write(text);
        }
    } catch (e) {
        console.error('[ai-router] stream error:', e.message);
    } finally {
        try { res.end(); } catch (e) { /* đã đóng */ }
        clearTimeout(timer);
    }

    try {
        const usage = capturedUsage || {};
        const prompt = Number(usage.prompt_tokens ?? usage.input_tokens) || estimateTokensFromText(JSON.stringify(body.messages || []));
        const completion = Number(usage.completion_tokens ?? usage.output_tokens) || Math.max(1, Math.ceil(outputChars / 4));
        const cache = cacheTokensFromUsage(usage);
        const total = Number(usage.total_tokens) || (prompt + completion);
        if (total > 0) {
            await settleCoins(ownerKey, reserveCost, total, modelPrice);
            await bumpUsage(ownerKey, { inputTokens: prompt, outputTokens: completion, cacheTokens: cache, totalTokens: total, requests: 1, toolCalls }, true);
        } else {
            await refundReserve(ownerKey, reserveCost);
            await bumpUsage(ownerKey, { requests: 1, toolCalls }, true);
        }
    } catch (e) {
        console.error('[ai-router] lỗi ghi usage/billing sau stream:', e.message);
    }
}

/** GET /v1/models */
async function v1Models(req, res) {
    const auth = String(req.headers['authorization'] || '');
    const match = /^Bearer\s+(ask-[A-Za-z0-9]+)$/i.exec(auth.trim());
    if (!match) return res.status(401).json(authMissingMessage());
    const keyRecord = await findKeyByHash(keyHash(match[1]));
    if (!keyRecord) return res.status(401).json(invalidKeyMessage());
    const data = await aggregatedModels();
    res.json({ object: 'list', data });
}

module.exports = {
    createProvider, listProviders, getProvider, updateProvider, deleteProviderById,
    refetchProviderModels, hideProviderModel, showProviderModel, addManualModel, setModelPrice,
    maskProvider, aggregatedModels, listUserKeys, createUserKey, deleteUserKey,
    getUsage, balanceKey, chatCompletions, v1Models, COST_TOKEN_DIVISOR, MAX_KEYS_PER_USER,
    DEFAULT_PRICE_PER_2M, effectivePrice, costForTokens,
};
