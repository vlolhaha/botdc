const { test } = require('node:test');
const assert = require('node:assert/strict');

const utils = require('../public/cloud-manager-utils');

test('saveJson: ghi được thì true, storage đầy thì false (không nuốt lỗi)', () => {
    const store = new Map();
    const storage = { setItem: (key, value) => store.set(key, value) };
    assert.equal(utils.saveJson(storage, 'links', [{ id: '1' }]), true);
    assert.equal(store.get('links'), '[{"id":"1"}]');

    const full = { setItem: () => { throw new Error('QuotaExceededError'); } };
    assert.equal(utils.saveJson(full, 'links', [{ id: '2' }]), false);
});
