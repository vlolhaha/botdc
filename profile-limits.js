/**
 * Giới hạn đổi tên hiển thị + giá đổi tên đăng nhập.
 * Hàm thuần để test được bằng node:test (không đụng DB/DOM).
 */
'use strict';

const DISPLAY_NAME_DAILY_LIMIT = 2;
const USERNAME_CHANGE_COST = 10000;
const DISPLAY_NAME_MAX = 24;

/** Trạng thái lượt đổi tên hiển thị còn lại trong ngày (theo ngày VN). */
function displayNameChangeState(used) {
    const count = Math.max(0, Math.floor(Number(used) || 0));
    const remaining = Math.max(0, DISPLAY_NAME_DAILY_LIMIT - count);
    return { allowed: remaining > 0, used: count, remaining, limit: DISPLAY_NAME_DAILY_LIMIT };
}

/**
 * Chuẩn hoá + kiểm tra tên hiển thị: 2-24 ký tự, có ít nhất 1 chữ cái,
 * không chứa ký tự điều khiển. Trả chuỗi đã trim/gộp khoảng trắng.
 */
function validateDisplayName(value) {
    const clean = String(value == null ? '' : value)
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (clean.length < 2 || clean.length > DISPLAY_NAME_MAX) {
        const err = new Error(`Tên hiển thị 2-${DISPLAY_NAME_MAX} ký tự.`);
        err.status = 400;
        throw err;
    }
    if (!/\p{L}/u.test(clean)) {
        const err = new Error('Tên hiển thị phải có ít nhất 1 chữ cái.');
        err.status = 400;
        throw err;
    }
    return clean;
}

module.exports = {
    DISPLAY_NAME_DAILY_LIMIT,
    USERNAME_CHANGE_COST,
    DISPLAY_NAME_MAX,
    displayNameChangeState,
    validateDisplayName,
};
