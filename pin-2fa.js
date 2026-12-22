/**
 * PIN 2FA: mã PIN tuỳ ý 8-64 ký tự, lưu HASH trong KV `twofa_pin:<userId>`.
 *
 * - Dùng chung hash scrypt với mật khẩu web (utils.hashPassword/verifyPassword).
 * - Bật = có bản ghi KV; tắt = xoá KV.
 * - Không đụng tới TOTP 2FA (twofa_enabled/twofa_secret trên user) - hai lớp độc lập.
 */
'use strict';
const db = require('./database');
const { hashPassword, verifyPassword } = require('./utils');

const PIN_MIN = 8;
const PIN_MAX = 64;
const PIN_PREFIX = 'twofa_pin:';

function pinKey(userId) {
    return `${PIN_PREFIX}${String(userId)}`;
}

/** Độ dài tính theo ký tự (code point), không theo byte. */
function pinLength(value) {
    return [...String(value == null ? '' : value)].length;
}

/** Kiểm tra PIN: 8-64 ký tự, không rỗng toàn khoảng trắng. Trả PIN gốc. */
function validatePin(value) {
    const pin = String(value == null ? '' : value);
    const length = pinLength(pin);
    if (!pin.trim() || length < PIN_MIN || length > PIN_MAX) {
        const err = new Error(`PIN phải từ ${PIN_MIN} đến ${PIN_MAX} ký tự.`);
        err.status = 400;
        throw err;
    }
    return pin;
}

/** Hash PIN để lưu KV (không bao giờ lưu PIN thô). */
function hashPin(pin) {
    return hashPassword(validatePin(pin));
}

/** So PIN với hash đã lưu (scrypt + timingSafeEqual bên trong verifyPassword). */
function verifyPinHash(pin, stored) {
    if (!stored) return false;
    return verifyPassword(String(pin == null ? '' : pin), stored);
}

async function getPinHash(userId) {
    return await db.getKv(pinKey(userId));
}

async function hasPin(userId) {
    return !!(await getPinHash(userId));
}

async function setPin(userId, pin) {
    const hash = hashPin(pin);
    await db.setKv(pinKey(userId), hash);
    return { enabled: true };
}

async function disablePin(userId) {
    await db.deleteKv(pinKey(userId));
    return { enabled: false };
}

async function verifyPin(userId, pin) {
    return verifyPinHash(pin, await getPinHash(userId));
}

module.exports = {
    PIN_MIN,
    PIN_MAX,
    PIN_PREFIX,
    pinKey,
    pinLength,
    validatePin,
    hashPin,
    verifyPinHash,
    getPinHash,
    hasPin,
    setPin,
    disablePin,
    verifyPin,
};
