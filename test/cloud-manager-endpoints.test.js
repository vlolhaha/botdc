const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `cm-endpoints-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const { ENDPOINTS, LEGACY_ACTION_PATH, pathFor, actionForPath, registeredPaths } = require('../cloud-manager/endpoints');
const router = require('../cloud-manager/router');
const UG = require('../cloud-manager/ugphone');
const { deviceAction } = router._test;

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

function registeredRoutes() {
    const out = new Set();
    for (const layer of router.stack) {
        if (!layer.route) continue;
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const method of Object.keys(layer.route.methods)) {
            for (const p of paths) out.add(`${method}:${p}`);
        }
    }
    return out;
}

function fakeRes() {
    const out = [];
    return { out, json(value) { out.push(value); return value; } };
}

test('endpoint map: mỗi path chính + alias đều được router đăng ký', () => {
    const routes = registeredRoutes();
    for (const [name, entry] of Object.entries(ENDPOINTS)) {
        assert.ok(routes.has(`${entry.method}:${entry.path}`), `thiếu route ${name} ${entry.method} ${entry.path}`);
    }
    assert.ok(routes.has(`post:${LEGACY_ACTION_PATH}`), 'alias /action cũ phải còn');
    assert.deepEqual(registeredPaths().includes(LEGACY_ACTION_PATH), true);
});

test('endpoint map: pathFor/actionForPath và alias cũ', () => {
    assert.equal(pathFor('deviceApply'), '/cloud-manager/api/device/apply');
    assert.equal(pathFor('deviceReplace'), '/cloud-manager/api/device/replace');
    assert.equal(pathFor('khong-co'), '');
    assert.equal(actionForPath('/cloud-manager/api/device/replace'), 'deviceReplace');
    assert.equal(actionForPath('/cloud-manager/api/device/apply'), 'deviceApply');
    // Alias gộp cũ vẫn do handler cũ đọc body.action.
    assert.equal(actionForPath(LEGACY_ACTION_PATH), 'deviceApply');
    assert.equal(actionForPath('/khong-co'), '');
});

test('deviceAction: route replace gọi replaceDevice; route apply gọi actionDevice', async () => {
    const calls = [];
    const originals = { replaceDevice: UG.replaceDevice, actionDevice: UG.actionDevice };
    UG.replaceDevice = async (cookie, sid, reason) => { calls.push(['replace', sid, reason]); return { ok: true }; };
    UG.actionDevice = async (cookie, sid, action) => { calls.push(['apply', sid, action]); return { ok: true }; };
    try {
        const cookie = { 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' };

        const replaceRes = fakeRes();
        await deviceAction({ body: { cookie, service_id: 's1', reason: 'hết hạn' } }, replaceRes, 'replace');
        assert.equal(replaceRes.out[0].ok, true);
        assert.equal(replaceRes.out[0].action, 'replace');

        const applyRes = fakeRes();
        await deviceAction({ body: { cookie, service_id: 's2' } }, applyRes, 'device_apply');
        assert.equal(applyRes.out[0].action, 'device_apply');

        // Alias cũ: body.action quyết định như trước khi tách route.
        const legacyRes = fakeRes();
        await deviceAction({ body: { cookie, service_id: 's3', action: 'replace' } }, legacyRes);
        assert.deepEqual(calls, [['replace', 's1', 'hết hạn'], ['apply', 's2', 'device_apply'], ['replace', 's3', undefined]]);
    } finally {
        UG.replaceDevice = originals.replaceDevice;
        UG.actionDevice = originals.actionDevice;
    }
});

test('deviceAction: thiếu service_id trả ok:false như alias cũ', async () => {
    const res = fakeRes();
    await deviceAction({ body: { cookie: { 'UGPHONE-Token': 't' } } }, res);
    assert.equal(res.out[0].ok, false);
    assert.match(res.out[0].error, /service_id/);
});
