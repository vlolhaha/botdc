const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `notepad-lock-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const notepad = require('../notepad');

after(() => { try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ } });

test('withNoteLock: 2 lần lưu cùng ghi chú chạy tuần tự, không chồng nhau', async () => {
    const events = [];
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    await Promise.all([
        notepad._withNoteLock('owner-1', 'note-1', async () => {
            events.push('a-start');
            await wait(20);
            events.push('a-end');
        }),
        notepad._withNoteLock('owner-1', 'note-1', async () => {
            events.push('b-start');
            events.push('b-end');
        }),
    ]);
    assert.deepEqual(events, ['a-start', 'a-end', 'b-start', 'b-end']);
});
