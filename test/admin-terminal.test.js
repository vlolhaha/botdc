'use strict';
/**
 * Terminal admin: runCommand không được ném "runBotTerminal is not defined"
 * khi server.js được require (RUN_AS_MAIN=false) — phải trả lời được rõ ràng.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `admin-terminal-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.DISABLE_BOT = '1';
process.env.DISABLE_CLOUD_STATUS_PROBE = '1';
process.env.ADMIN_DISCORD_ID = '900000000000000001';

require('../server');
const web = require('../web');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('POST /api/admin/terminal: không lỗi ReferenceError, có output rõ ràng', async () => {
    const adminUser = { id: 'u-term', username: 'admin', discord_id: '900000000000000001' };
    const result = await web.invokeApi('post', '/api/admin/terminal', {
        webUser: adminUser,
        body: { command: 'help' },
    });
    assert.equal(typeof result.output, 'string');
    assert.ok(result.output.length > 0);
    assert.ok(!/is not defined/i.test(result.output));
});
