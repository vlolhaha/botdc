const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `pin-2fa-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const pin2fa = require('../pin-2fa');
const web = require('../web');
const { hashPassword } = require('../utils');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('validatePin: PIN 8-64 ký tự (đếm theo ký tự, không theo byte)', () => {
    assert.equal(pin2fa.validatePin('12345678'), '12345678');
    assert.equal(pin2fa.validatePin('pin rất dài có dấu cách'), 'pin rất dài có dấu cách');
    assert.equal(pin2fa.validatePin('ế'.repeat(8)).length, 8);
    assert.throws(() => pin2fa.validatePin('1234567'), /8 đến 64/);
    assert.throws(() => pin2fa.validatePin('x'.repeat(65)), /8 đến 64/);
    assert.throws(() => pin2fa.validatePin('        '), /8 đến 64/);
});

test('hashPin: không lưu PIN thô, verify đúng/sai chuẩn', () => {
    const pin = 'mat khau PIN 123';
    const hash = pin2fa.hashPin(pin);
    assert.notEqual(hash, pin);
    assert.match(hash, /^scrypt\$/);
    assert.equal(pin2fa.verifyPinHash(pin, hash), true);
    assert.equal(pin2fa.verifyPinHash('sai pin', hash), false);
    assert.equal(pin2fa.verifyPinHash(pin, ''), false);
    // Salt ngẫu nhiên: 2 lần hash cùng PIN ra hash khác nhau nhưng đều verify được.
    const hash2 = pin2fa.hashPin(pin);
    assert.notEqual(hash, hash2);
    assert.equal(pin2fa.verifyPinHash(pin, hash2), true);
});

test('setPin/hasPin/verifyPin/disablePin qua KV twofa_pin:<userId>', async () => {
    const userId = 'pin-user-1';
    assert.equal(await pin2fa.hasPin(userId), false);
    await pin2fa.setPin(userId, '12345678');
    assert.equal(await pin2fa.hasPin(userId), true);
    const stored = await db.getKv('twofa_pin:pin-user-1');
    assert.ok(stored && stored.startsWith('scrypt$'));
    assert.notEqual(stored, '12345678');
    assert.equal(await pin2fa.verifyPin(userId, '12345678'), true);
    assert.equal(await pin2fa.verifyPin(userId, '87654321'), false);
    await pin2fa.disablePin(userId);
    assert.equal(await pin2fa.hasPin(userId), false);
});

test('API PIN 2FA: đặt/xem trạng thái/tắt (cần mật khẩu web)', async () => {
    const user = await db.createWebUser({
        id: 'pin-web-user',
        username: 'pinweb',
        password_hash: hashPassword('secret123'),
        link_token: 'pin-web-token',
    });
    const status = await web.invokeApi('get', '/api/2fa/pin/status', { webUser: user });
    assert.equal(status.enabled, false);

    await assert.rejects(
        () => web.invokeApi('post', '/api/2fa/pin', { webUser: user, body: { pin: '12345678', password: 'sai' } }),
        err => err.status === 400 && /Mật khẩu/.test(err.message),
    );
    await assert.rejects(
        () => web.invokeApi('post', '/api/2fa/pin', { webUser: user, body: { pin: '123', password: 'secret123' } }),
        err => err.status === 400 && /8 đến 64/.test(err.message),
    );
    const saved = await web.invokeApi('post', '/api/2fa/pin', { webUser: user, body: { pin: '12345678', password: 'secret123' } });
    assert.equal(saved.enabled, true);
    const after = await web.invokeApi('get', '/api/2fa/pin/status', { webUser: user });
    assert.equal(after.enabled, true);

    const disabled = await web.invokeApi('delete', '/api/2fa/pin', { webUser: user, body: { password: 'secret123' } });
    assert.equal(disabled.enabled, false);
    assert.equal(await pin2fa.hasPin(user.id), false);
});
