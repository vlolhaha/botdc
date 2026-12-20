const test = require('node:test');
const assert = require('node:assert/strict');
const utils = require('../public/cloud-manager-utils');

test('normalizeCookieObject: fill alias access-token/login-id và public key từ MQTT', () => {
    const cookie = utils.normalizeCookieObject({
        'access-token': 'tok',
        'login-id': 'uid',
        'UGPHONE-MQTT': JSON.stringify({ public_key: 'pk-1' }),
    });
    assert.equal(cookie['UGPHONE-Token'], 'tok');
    assert.equal(cookie['UGPHONE-ID'], 'uid');
    assert.equal(cookie['UGPHONE-PUBLICKEY'], 'pk-1');
});

test('hasUgCookieValue: cần đủ token + id + public key', () => {
    assert.equal(utils.hasUgCookieValue({ 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' }), true);
    assert.equal(utils.hasUgCookieValue({ 'access-token': 't', 'login-id': 'i', 'UGPHONE-PUBLICKEY': 'p' }), true);
    assert.equal(utils.hasUgCookieValue({ 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i' }), false);
    assert.equal(utils.hasUgCookieValue(null), false);
});

test('isFreshResponse: bỏ response nếu cookie đã đổi trong lúc chờ', () => {
    const sent = utils.cookieFingerprint({ 'UGPHONE-Token': 't1', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' });
    // Không đổi (kể cả thứ tự key) -> còn áp được.
    assert.equal(utils.isFreshResponse(sent, { 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p', 'UGPHONE-Token': 't1' }), true);
    // Đổi token -> bỏ.
    assert.equal(utils.isFreshResponse(sent, { 'UGPHONE-Token': 't2', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' }), false);
    assert.equal(utils.isFreshResponse(sent, null), false);
});
