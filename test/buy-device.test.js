const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `buy-device-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const services = require('../services');
const autobuy = require('../autobuy');
const economy = require('../economy');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('Buy Device: backend hợp lệ theo provider; CirroPlay/UMO/BB không còn', () => {
    assert.deepEqual([...services.BUY_CLOUD_BACKENDS.VM], ['hanami', 'ctvm']);
    assert.deepEqual([...services.BUY_CLOUD_BACKENDS.VS], ['hanami']);
    assert.deepEqual([...services.BUY_CLOUD_BACKENDS.UG], ['hanami', 'ug']);
    assert.equal(services.BUY_CLOUD_BACKENDS.UMO, undefined);
    assert.equal(services.BUY_CLOUD_BACKENDS.BB, undefined);

    assert.equal(services.parseBuyCloudChoice('UG', 'hanami').provider, 'UG');
    assert.equal(services.parseBuyCloudChoice('UG', 'hanami').backend, 'hanami');
    assert.equal(services.parseBuyCloudChoice('UG', 'kingdev').backend, '');
    assert.equal(services.parseBuyCloudChoice('UMO', 'autobuy'), null);
    assert.equal(services.parseBuyCloudChoice('BB', 'autobuy'), null);
    assert.equal(services.parseBuyCloudChoice('', ''), null);

    // CirroPlay đã bị bỏ khỏi Buy Device.
    assert.equal(services.BUY_CLOUD_BACKENDS.CP, undefined);
    assert.equal(services.parseBuyCloudChoice('CP', 'autobuy'), null);
    assert.equal(services.CLOUD_NAMES.CP, undefined);

    const vm = services.parseBuyCloudChoice('vm', 'HANAMI');
    assert.equal(vm.provider, 'VM');
    assert.equal(vm.backend, 'hanami');

    const vs = services.parseBuyCloudChoice('VS', 'hanami');
    assert.equal(vs.backend, 'hanami');

    // CTVM chỉ được chọn riêng cho VMOS; backend ngoài danh sách vẫn bị từ chối.
    assert.equal(services.parseBuyCloudChoice('VM', 'ctvm').backend, 'ctvm');
    assert.equal(services.parseBuyCloudChoice('VM', 'autobuy').backend, '');
    assert.equal(services.parseBuyCloudChoice('VS', 'autobuy').backend, '');

    assert.equal(services.hanamiCloudId('VM'), 'VM');
    assert.equal(services.hanamiCloudId('VS'), 'VS');
    // UG cũng dùng Hanami ở Buy Device (cloud_id "UG").
    assert.equal(services.hanamiCloudId('UG'), 'UG');
    assert.equal(services.hanamiCloudId('UMO'), null);
    assert.equal(services.hanamiCloudId('BB'), null);

    // UGPhone bắt buộc server hợp lệ; provider khác không cần.
    assert.equal(services.cloudServerFor('UG', 'SG'), 'SG');
    assert.equal(services.cloudServerFor('UG', 'US'), 'US');
    assert.equal(services.cloudServerFor('UG', ''), '');
    assert.equal(services.cloudServerFor('UG', 'XX'), '');
    assert.equal(services.cloudServerFor('VM', 'SG'), null);
});

test('autobuy module vẫn hỗ trợ vm/vs/bb/umo (bb/umo không còn đường UI), bỏ cp', () => {
    for (const provider of ['vm', 'vs', 'bb', 'umo']) {
        assert.equal(autobuy.normalizeProvider(provider), provider);
    }
    assert.equal(autobuy.POOL_PATHS.vm, '/reg_vm');
    assert.equal(autobuy.POOL_PATHS.vs, '/reg_vs');
    assert.equal(autobuy.POOL_PATHS.bb, '/reg_bb');
    assert.equal(autobuy.POOL_PATHS.cp, undefined);
    assert.equal(autobuy.providerCost('bb', {}), 150);
    assert.equal(autobuy.providerCost('cp', {}), null);
});

test('Mua nhanh UI không còn BBCloud/CirroPlay; card Get Share Link tách riêng', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.equal(html.includes('data-autobuy="bb"'), false);
    assert.equal(html.includes('data-device-cost="BB"'), false);
    assert.equal(html.includes('admin-cost-bb'), false);
    assert.equal(html.includes('data-autobuy="cp"'), false);
    assert.equal(html.includes('data-device-cost="CP"'), false);
    assert.equal(html.includes('data-cloud-provider="CP"'), false);
    assert.equal(html.includes('admin-cost-cp'), false);
    assert.equal(html.includes('CirroPlay'), false);
    assert.equal('CP' in economy.DEFAULTS.deviceCosts, false);
    assert.equal(html.includes('id="getShareCard"'), true);
    assert.equal(html.includes('id="shareSelectedBtn"'), true);
});

test('giá buy device dùng chung 10 xu cho mọi provider', () => {
    assert.equal(autobuy.cloudBuyCost({}), 10);
    assert.equal(autobuy.cloudBuyCost({ BUYCLOUD: 12 }), 12);
});

test('parse response Hanami: code 0 là thành công, lỗi/hết máy là thất bại', () => {
    assert.equal(services.hanamiLooksSuccess({ code: 0 }), true);
    assert.equal(services.hanamiLooksSuccess({ code: '0' }), true);
    assert.equal(services.hanamiLooksSuccess({ success: true }), true);
    assert.equal(services.hanamiLooksSuccess({ ok: true }), true);
    assert.equal(services.hanamiLooksSuccess({ data: { account: 'a|b' } }), true);

    assert.equal(services.hanamiLooksSuccess({ code: 1, message: 'lỗi' }), false);
    assert.equal(services.hanamiLooksSuccess(null), false);
    assert.equal(services.hanamiLooksSuccess({ message: services.HANAMI_OUT_OF_STOCK }), false);
});
