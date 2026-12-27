'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

function runWithFakeSupabase(handlerSource) {
    const source = `
      const calls = [];
      global.fetch = async (url, options = {}) => {
        const result = await (${handlerSource})(String(url), options, calls);
        return {
          ok: result.status >= 200 && result.status < 300,
          status: result.status,
          statusText: result.statusText || '',
          text: async () => result.body,
        };
      };
      const db = require('./database');
      db.updateCoins('user-1', 7).then(balance => {
        console.log(JSON.stringify({ balance, calls }));
      }).catch(error => { console.error(error.stack || error); process.exitCode = 1; });
    `;
    const child = spawnSync(process.execPath, ['-e', source], {
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
        env: {
            ...process.env,
            SUPABASE_URL: 'https://fake-project.supabase.co',
            SUPABASE_KEY: 'test-service-role-key',
            LOCAL_DB_FILE: `/tmp/opencode/coin-rpc-${process.pid}.json`,
        },
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

test('remote updateCoins uses database-atomic increment RPC', () => {
    const out = runWithFakeSupabase(`async (url, options, calls) => {
      calls.push({ url, method: options.method, body: options.body || null });
      if (url.endsWith('/rpc/increment_user_coins')) return { status: 200, body: '107' };
      if (url.includes('/kv?key=eq.coin_version')) return { status: 200, body: '[]' };
      if (url.endsWith('/kv')) return { status: 201, body: '[]' };
      throw new Error('unexpected request ' + url);
    }`);
    assert.equal(out.balance, 107);
    assert.equal(out.calls[0].url, 'https://fake-project.supabase.co/rest/v1/rpc/increment_user_coins');
    assert.deepEqual(JSON.parse(out.calls[0].body), { p_user_id: 'user-1', p_delta: 7 });
    assert.equal(out.calls.some(call => call.url.includes('/user_coins?')), false);
});

test('remote updateCoins retains compatibility when RPC migration has not been applied', () => {
    const out = runWithFakeSupabase(`async (url, options, calls) => {
      calls.push({ url, method: options.method, body: options.body || null });
      if (url.endsWith('/rpc/increment_user_coins')) {
        return { status: 404, statusText: 'Not Found', body: JSON.stringify({ code: 'PGRST202', message: 'Could not find function increment_user_coins in schema cache' }) };
      }
      if (url.includes('/user_coins?user_id=eq.')) {
        if (options.method === 'PATCH') return { status: 200, body: JSON.stringify([{ user_id: 'user-1', balance: 107 }]) };
        return { status: 200, body: JSON.stringify([{ user_id: 'user-1', balance: 100 }]) };
      }
      if (url.includes('/kv?key=eq.coin_version')) return { status: 200, body: '[]' };
      if (url.endsWith('/kv')) return { status: 201, body: '[]' };
      throw new Error('unexpected request ' + url);
    }`);
    assert.equal(out.balance, 107);
    assert.equal(out.calls.some(call => call.method === 'PATCH' && call.url.includes('/user_coins?')), true);
});
