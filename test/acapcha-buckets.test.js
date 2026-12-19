const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `acapcha-buckets-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const web = require('../web');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

function fakeReq(overrides = {}) {
    return {
        ip: '198.51.100.9',
        body: {},
        get: () => '',
        ...overrides,
    };
}

test('acapcha: 8 lần sai của 1 device không khoá device khác cùng IP/username', () => {
    web._acapchaFailBuckets.clear();
    const attacker = fakeReq({ body: { deviceId: 'dev-a', username: 'chung' } });
    for (let i = 0; i < 8; i++) web._acapchaRecordFailure(attacker, 'login');
    assert.equal(web._acapchaBlocked(attacker, 'login'), true);

    // Cùng IP + cùng username nhưng device khác: không bị chặn.
    const otherDevice = fakeReq({ body: { deviceId: 'dev-b', username: 'chung' } });
    assert.equal(web._acapchaBlocked(otherDevice, 'login'), false);

    // Cùng IP, username khác, không device: cũng không bị chặn.
    const otherUserSameIp = fakeReq({ body: { username: 'khac' } });
    assert.equal(web._acapchaBlocked(otherUserSameIp, 'login'), false);
});

test('acapcha: IP dùng chung đầy bucket không chặn ai', () => {
    web._acapchaFailBuckets.clear();
    for (let i = 0; i < 8; i++) web._acapchaRecordFailure(fakeReq({ body: {} }), 'register');
    // IP bucket đã đầy nhưng IP không phải khoá chặn.
    assert.equal(web._acapchaBlocked(fakeReq({ body: { deviceId: 'dev-c' } }), 'register'), false);
    assert.equal(web._acapchaBlocked(fakeReq({ body: {} }), 'register'), false);
});

test('acapcha: không có device thì khoá theo username; xác minh đúng xoá bucket', () => {
    web._acapchaFailBuckets.clear();
    const req = fakeReq({ body: { username: 'User1' } });
    for (let i = 0; i < 8; i++) web._acapchaRecordFailure(req, 'login');
    assert.equal(web._acapchaBlocked(req, 'login'), true);
    // Username khác không bị ảnh hưởng.
    assert.equal(web._acapchaBlocked(fakeReq({ body: { username: 'user2' } }), 'login'), false);

    web._acapchaClearFailures(req, 'login');
    assert.equal(web._acapchaBlocked(req, 'login'), false);
});
