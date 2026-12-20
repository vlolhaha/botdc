const test = require('node:test');
const assert = require('node:assert/strict');
const trial = require('../cloud-manager/trial');

const noSleep = async () => {};

test('deviceListOutcome: code 200 chuẩn hoá thiết bị và bỏ field lạ', () => {
    const outcome = trial.deviceListOutcome({
        code: '200',
        data: { list: [{ service_id: 's1', device_id: 'd1', status: 1, alias_name: 'Máy 1', secret: 'x' }] },
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.error, '');
    assert.equal(outcome.devices.length, 1);
    assert.equal(outcome.devices[0].service_id, 's1');
    assert.equal(outcome.devices[0].alias_name, 'Máy 1');
    assert.equal(outcome.devices[0].secret, undefined);
});

test('deviceListOutcome: 401 là lỗi phiên, hiện rõ cookie hết hạn', () => {
    const outcome = trial.deviceListOutcome({ code: '401', msg: 'token expired' });
    assert.equal(outcome.ok, false);
    assert.deepEqual(outcome.devices, []);
    assert.match(outcome.error, /401/);
    assert.match(outcome.error, /Cookie/);
    assert.match(outcome.error, /token expired/);
});

test('deviceListOutcome: mã lạ giữ message upstream', () => {
    const outcome = trial.deviceListOutcome({ code: '500', msg: 'upstream lỗi' });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error, 'upstream lỗi');
});

test('pollDevices: máy xuất hiện sau N lần -> thành công, dừng poll', async () => {
    let calls = 0;
    const result = await trial.pollDevices({
        orderId: 'CA123',
        schedule: [10, 20, 30, 40],
        sleep: noSleep,
        listDevices: async () => {
            calls += 1;
            return calls < 3
                ? { code: '200', data: { list: [] } }
                : { code: '200', data: { list: [{ service_id: 's1' }] } };
        },
    });
    assert.equal(result.ok, true);
    assert.equal(result.pending, false);
    assert.equal(result.orderId, 'CA123');
    assert.equal(result.devices.length, 1);
    assert.equal(result.devices[0].service_id, 's1');
    assert.equal(calls, 3);
});

test('pollDevices: không bao giờ có máy -> pending kèm order id', async () => {
    const result = await trial.pollDevices({
        orderId: 'CA9',
        schedule: [1, 1],
        sleep: noSleep,
        listDevices: async () => ({ code: '200', data: { list: [] } }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.pending, true);
    assert.equal(result.orderId, 'CA9');
    assert.equal(result.devices.length, 0);
    assert.equal(result.attempts, 2);
});

test('pollDevices: lỗi phiên -> pending nhưng giữ lỗi cuối để UI hiển thị', async () => {
    const result = await trial.pollDevices({
        orderId: 'CA7',
        schedule: [1],
        sleep: noSleep,
        listDevices: async () => ({ code: '401', msg: 'token expired' }),
    });
    assert.equal(result.pending, true);
    assert.match(result.lastError, /401/);
});

test('pollDevices: listDevices ném lỗi lần đầu rồi có máy -> thành công', async () => {
    let calls = 0;
    const result = await trial.pollDevices({
        schedule: [1, 1],
        sleep: noSleep,
        listDevices: async () => {
            calls += 1;
            if (calls === 1) throw new Error('mạng lỗi');
            return { code: '200', data: { list: [{ service_id: 's2' }] } };
        },
    });
    assert.equal(result.ok, true);
    assert.equal(result.devices[0].service_id, 's2');
    assert.equal(calls, 2);
});

test('nextPendingDelay: tăng theo số lần kiểm tra và có trần', () => {
    assert.equal(trial.nextPendingDelay(1), 10000);
    assert.equal(trial.nextPendingDelay(2), 20000);
    assert.equal(trial.nextPendingDelay(3), 40000);
    assert.equal(trial.nextPendingDelay(9), trial.PENDING_DELAY_MAX_MS);
});

test('pollDevices: nghỉ đúng lịch giữa các lần thử, không nghỉ sau lần cuối', async () => {
    const sleeps = [];
    await trial.pollDevices({
        schedule: [10, 20, 30],
        sleep: async (ms) => { sleeps.push(ms); },
        listDevices: async () => ({ code: '200', data: { list: [] } }),
    });
    assert.deepEqual(sleeps, [10, 20]);
});
