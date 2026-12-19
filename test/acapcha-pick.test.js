const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `acapcha-pick-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
delete process.env.CAPTCHA_HMAC_KEY;

const acapcha = require('../acapcha');
const db = require('../database');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

async function pickChallenge(deviceId, ip = '203.0.113.7') {
    const challenge = await acapcha.createChallenge({ purpose: 'login', ip, deviceId });
    const record = JSON.parse(await db.getKv(acapcha.KV_PREFIX + sha256Hex(challenge.token)));
    return { challenge, record };
}

test('mode pick: cấu trúc challenge, prompt và 2-4 ô đúng, không lộ đáp án', async () => {
    const { challenge, record } = await pickChallenge('pick-dev-1');
    assert.equal(challenge.mode, 'pick');
    assert.equal(challenge.width, acapcha.PICK_WIDTH);
    assert.equal(challenge.height, acapcha.PICK_HEIGHT);
    assert.match(challenge.prompt, /^Chọn tất cả hình (tròn|vuông|tam giác|sao)$/);
    assert.ok(String(challenge.image).startsWith('data:image/png;base64,'));

    // Đáp án chỉ ở server: response không có pick/cells/shape.
    assert.equal(challenge.pick, undefined);
    assert.equal(challenge.cells, undefined);
    const wire = JSON.stringify(challenge);
    assert.equal(wire.includes('"cells"'), false);
    assert.equal(wire.includes('"shape"'), false);

    const pick = record.pick;
    assert.ok(Array.isArray(pick.cells));
    assert.ok(pick.count >= 2 && pick.count <= 4);
    assert.equal(pick.cells.length, pick.count);
    assert.equal(new Set(pick.cells).size, pick.cells.length);
    assert.ok(pick.cells.every(i => Number.isInteger(i) && i >= 0 && i < 9));
});

test('pickReason: đúng / thiếu / thừa / rỗng / dữ liệu xấu', () => {
    const answer = { cells: [1, 4, 7], count: 3 };
    assert.equal(acapcha._pickReason([1, 4, 7], answer), null);
    assert.equal(acapcha._pickReason([7, 1, 4], answer), null); // không phụ thuộc thứ tự
    assert.match(acapcha._pickReason([1, 4], answer), /thiếu 1 ô/);
    assert.match(acapcha._pickReason([1, 4, 7, 8], answer), /1 ô không đúng/);
    assert.match(acapcha._pickReason([], answer), /chưa chọn ô nào/);
    assert.match(acapcha._pickReason(null, answer), /không hợp lệ/);
    assert.match(acapcha._pickReason('abc', answer), /không hợp lệ/);
    assert.match(acapcha._pickReason([9], answer), /không hợp lệ/);
    assert.match(acapcha._pickReason([1, 1], answer), /không hợp lệ/);
    assert.match(acapcha._pickReason([0, 1, 2, 3, 4, 5, 6, 7, 8, 0], answer), /không hợp lệ/);
});

test('selectionHash: ổn định và không phụ thuộc thứ tự', () => {
    assert.equal(acapcha._selectionHash([2, 0, 2]), acapcha._selectionHash([0, 2]));
    assert.notEqual(acapcha._selectionHash([0, 2]), acapcha._selectionHash([0, 3]));
    assert.equal(acapcha._selectionHash([]), '');
});

test('selectionHash: scope theo device/challenge, không dùng chung khoá toàn cục', () => {
    assert.equal(acapcha._selectionHash([0, 2], 'dev-a'), acapcha._selectionHash([2, 0], 'dev-a'));
    assert.notEqual(acapcha._selectionHash([0, 2], 'dev-a'), acapcha._selectionHash([0, 2], 'dev-b'));
    assert.notEqual(acapcha._selectionHash([0, 2]), acapcha._selectionHash([0, 2], 'dev-a'));
});

test('verify pick: đúng đáp án thì ok + có proof', async () => {
    const { challenge, record } = await pickChallenge('pick-dev-2');
    const result = await acapcha.verifyChallenge({
        token: challenge.token, purpose: 'login', ip: '203.0.113.7', deviceId: 'pick-dev-2',
        selection: record.pick.cells,
    });
    assert.equal(result.ok, true, result.reason);
    assert.ok(await acapcha.verifyToken(result.proof));
});

test('verify pick: sai / thiếu / thừa / rỗng đều bị từ chối', async () => {
    const cases = [
        { name: 'rỗng', selection: [], pattern: /chưa chọn/ },
        { name: 'thiếu', selection: record => record.pick.cells.slice(0, 1), pattern: /thiếu/ },
        { name: 'thừa', selection: record => {
            const extra = [...Array(9).keys()].find(i => !record.pick.cells.includes(i));
            return [...record.pick.cells, extra];
        }, pattern: /không đúng/ },
        { name: 'sai hoàn toàn', selection: record => {
            const wrong = [...Array(9).keys()].filter(i => !record.pick.cells.includes(i)).slice(0, 1);
            return wrong;
        }, pattern: /thiếu/ },
    ];
    for (let i = 0; i < cases.length; i++) {
        const deviceId = `pick-dev-wrong-${i}`;
        const { challenge, record } = await pickChallenge(deviceId);
        const selection = typeof cases[i].selection === 'function' ? cases[i].selection(record) : cases[i].selection;
        const result = await acapcha.verifyChallenge({
            token: challenge.token, purpose: 'login', ip: '203.0.113.7', deviceId, selection,
        });
        assert.equal(result.ok, false, cases[i].name);
        assert.match(result.reason, cases[i].pattern, cases[i].name);
    }
});

test('verify pick: lựa chọn đã dùng bị chặn replay', async () => {
    const first = await pickChallenge('pick-dev-replay');
    const ok = await acapcha.verifyChallenge({
        token: first.challenge.token, purpose: 'login', ip: '203.0.113.7', deviceId: 'pick-dev-replay',
        selection: first.record.pick.cells,
    });
    assert.equal(ok.ok, true, ok.reason);

    // Challenge mới, ghi đè đáp án giống lần đầu để lựa chọn vẫn "đúng" nhưng là replay.
    const second = await pickChallenge('pick-dev-replay');
    second.record.pick.cells = first.record.pick.cells;
    second.record.pick.count = first.record.pick.cells.length;
    await db.setKv(acapcha.KV_PREFIX + sha256Hex(second.challenge.token), JSON.stringify(second.record));
    const replayed = await acapcha.verifyChallenge({
        token: second.challenge.token, purpose: 'login', ip: '203.0.113.7', deviceId: 'pick-dev-replay',
        selection: first.record.pick.cells,
    });
    assert.equal(replayed.ok, false);
    assert.match(replayed.reason, /Lựa chọn đã được dùng/);
});

test('verify pick: cùng lựa chọn ở device khác không bị chặn replay', async () => {
    const first = await pickChallenge('pick-dev-scope-a');
    const ok = await acapcha.verifyChallenge({
        token: first.challenge.token, purpose: 'login', ip: '203.0.113.7', deviceId: 'pick-dev-scope-a',
        selection: first.record.pick.cells,
    });
    assert.equal(ok.ok, true, ok.reason);

    // Device khác gặp đúng tập đáp án đã dùng: phải được qua, không chặn oan.
    const second = await pickChallenge('pick-dev-scope-b');
    second.record.pick.cells = first.record.pick.cells;
    second.record.pick.count = first.record.pick.cells.length;
    await db.setKv(acapcha.KV_PREFIX + sha256Hex(second.challenge.token), JSON.stringify(second.record));
    const other = await acapcha.verifyChallenge({
        token: second.challenge.token, purpose: 'login', ip: '203.0.113.7', deviceId: 'pick-dev-scope-b',
        selection: first.record.pick.cells,
    });
    assert.equal(other.ok, true, other.reason);
});

test('verify: 2 request đồng thời cùng token chỉ 1 thành công', async () => {
    const { challenge, record } = await pickChallenge('pick-dev-concurrent');
    const options = {
        token: challenge.token, purpose: 'login', ip: '203.0.113.7',
        deviceId: 'pick-dev-concurrent', selection: record.pick.cells,
    };
    const results = await Promise.all([acapcha.verifyChallenge(options), acapcha.verifyChallenge(options)]);
    assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results.map(r => r.reason || 'ok')));
});
