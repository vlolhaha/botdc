'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFunction(name, asyncPrefix = '') {
    const signature = `${asyncPrefix}function ${name}(`;
    const start = serverSource.indexOf(signature);
    assert.notEqual(start, -1, `missing ${signature}`);
    const open = serverSource.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < serverSource.length; i++) {
        if (serverSource[i] === '{') depth++;
        else if (serverSource[i] === '}' && --depth === 0) return serverSource.slice(start, i + 1);
    }
    throw new Error(`unclosed function ${name}`);
}

function makeContext({ storageBlocked = false, existingId = '' } = {}) {
    let nextId = 0;
    const localStorage = {
        getItem() {
            if (storageBlocked) throw new Error('storage blocked');
            return existingId;
        },
        setItem() {
            if (storageBlocked) throw new Error('storage blocked');
        },
    };
    const webCrypto = { randomUUID: () => `volatile-${++nextId}` };
    const context = vm.createContext({
        DEVICE_ID_KEY: 'asynctas_device_id',
        KID_KEY: 'asynctas_acapcha_kid',
        keyKid: '',
        volatileDeviceId: '',
        localStorage,
        window: { crypto: webCrypto },
        crypto: webCrypto,
        Date,
        Math,
        capDeviceKeys: async () => null,
        capLocalKid: async () => '',
        capRegisterKey: async () => '',
    });
    vm.runInContext([
        extractFunction('newCapDeviceId'),
        extractFunction('capDeviceId'),
        extractFunction('capEnsureRegistered', 'async '),
    ].join('\n'), context);
    return context;
}

test('redeem device id stays stable for the whole page when localStorage is blocked', async () => {
    const context = makeContext({ storageBlocked: true });
    await vm.runInContext('capEnsureRegistered()', context);
    const ids = vm.runInContext('[capDeviceId(), capDeviceId()]', context);
    assert.equal(ids[0], ids[1]);
    assert.match(ids[0], /^volatile-/);
});

test('redeem uses an ephemeral id when IndexedDB/WebCrypto key storage is unavailable', async () => {
    const context = makeContext({ existingId: 'old-persistent-device' });
    await vm.runInContext('capEnsureRegistered()', context);
    const ids = vm.runInContext('[capDeviceId(), capDeviceId()]', context);
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[0], 'old-persistent-device');
});
