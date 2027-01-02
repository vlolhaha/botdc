const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `ai-router-pricing-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const ai = require('../ai-router');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('costForTokens: mặc định 1000 xu / 2M token, hỗ trợ giá tuỳ chỉnh và miễn phí', () => {
    assert.equal(ai.costForTokens(2000), 1);
    assert.equal(ai.costForTokens(2_000_000), 1000);
    assert.equal(ai.costForTokens(2_000_000, 1000), 1000);
    assert.equal(ai.costForTokens(2_000_000, 500), 500);
    assert.equal(ai.costForTokens(2_000_000, 0), 0);      // giá 0 = miễn phí
    assert.equal(ai.costForTokens(2_000_000, 100), 100);
    assert.equal(ai.costForTokens(1500, 1000), 1);         // làm tròn lên
});

test('effectivePrice: override theo model > giá provider > mặc định', () => {
    assert.equal(ai.effectivePrice({}, 'm'), 1000);                    // không cấu hình -> mặc định
    assert.equal(ai.effectivePrice({ pricePer2M: 250 }, 'm'), 250);    // giá provider
    assert.equal(ai.effectivePrice({ pricePer2M: 250, modelPrices: { m: 77 } }, 'm'), 77); // override
    assert.equal(ai.effectivePrice({ pricePer2M: 250, modelPrices: { other: 77 } }, 'm'), 250);
    assert.equal(ai.effectivePrice({ modelPrices: { m: 0 } }, 'm'), 0); // 0 là hợp lệ (miễn phí)
    // Bản ghi rác không làm sập: về mặc định.
    assert.equal(ai.effectivePrice({ pricePer2M: 'abc' }, 'm'), 1000);
    assert.equal(ai.effectivePrice(null, 'm'), 1000);
});

async function seedProvider(id, extra) {
    await db.setKv('ai:provider:' + id, JSON.stringify({
        id, name: 'Test', baseUrl: 'https://example.com/v1',
        apiKeys: ['sk-aaa111', 'sk-bbb222'],
        createdAt: new Date().toISOString(),
        ...extra,
    }));
}

test('maskProvider: không lộ key, báo số key + đuôi key + giá', async () => {
    await seedProvider('m1', { pricePer2M: 300, modelPrices: { 'gpt-x': 50 } });
    const [p] = await ai.listProviders();
    const masked = ai.maskProvider(p);
    assert.equal(masked.apiKeysCount, 2);
    assert.equal(masked.hasApiKey, true);
    assert.deepEqual(masked.apiKeysTails, ['a111', 'b222']);
    assert.equal(masked.apiKey, undefined);
    assert.equal(masked.pricePer2M, 300);
    assert.deepEqual(masked.modelPrices, { 'gpt-x': 50 });
});

test('normalizeProvider: migration apiKey đơn -> apiKeys[]', async () => {
    await db.setKv('ai:provider:legacy1', JSON.stringify({
        id: 'legacy1', name: 'Legacy', baseUrl: 'https://example.com/v1',
        apiKey: 'sk-legacy9999', models: [], createdAt: new Date().toISOString(),
    }));
    const p = await ai.getProvider('legacy1');
    assert.deepEqual(p.apiKeys, ['sk-legacy9999']);
    assert.equal(p.apiKey, undefined);
    assert.deepEqual(ai.maskProvider(p).apiKeysTails, ['9999']);
});

test('updateProvider: đổi giá provider, xoá giá về mặc định, thay toàn bộ key', async () => {
    await seedProvider('u1', { pricePer2M: 700 });
    const updated = await ai.updateProvider('u1', { pricePer2M: 0 });
    assert.equal(updated.pricePer2M, 0);
    const reset = await ai.updateProvider('u1', { pricePer2M: null });
    assert.equal(reset.pricePer2M, 1000); // về mặc định
    const keyed = await ai.updateProvider('u1', { apiKeys: 'sk-new1\nsk-new2\nsk-new1\n' });
    assert.equal(keyed.apiKeysCount, 2);  // dedupe
    assert.deepEqual(keyed.apiKeysTails, ['new1', 'new2']);
    await assert.rejects(() => ai.updateProvider('u1', { pricePer2M: 'abc' }));
});

test('addManualModel + setModelPrice: giá riêng model và xoá override', async () => {
    await seedProvider('mp1', { pricePer2M: 400 });
    await ai.addManualModel('mp1', 'my-model', 25);
    let p = await ai.getProvider('mp1');
    assert.equal(ai.effectivePrice(p, 'my-model'), 25);
    // Model thêm không kèm giá -> kế thừa giá provider
    await ai.addManualModel('mp1', 'plain-model');
    p = await ai.getProvider('mp1');
    assert.equal(ai.effectivePrice(p, 'plain-model'), 400);
    // Đặt rồi xoá giá riêng
    await ai.setModelPrice('mp1', 'plain-model', 0);
    p = await ai.getProvider('mp1');
    assert.equal(ai.effectivePrice(p, 'plain-model'), 0);
    await ai.setModelPrice('mp1', 'plain-model', null);
    p = await ai.getProvider('mp1');
    assert.equal(ai.effectivePrice(p, 'plain-model'), 400);
});
