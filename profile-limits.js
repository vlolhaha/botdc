/**
 * Giới hạn đổi tên hiển thị + giá đổi tên đăng nhập.
 * Hàm thuần để test được bằng node:test (không đụng DB/DOM).
 */
'use strict';

const DISPLAY_NAME_WEEKLY_LIMIT = 2;
const USERNAME_CHANGE_COST = 10000;
const DISPLAY_NAME_MAX = 24;
const AVATAR_URL_MAX = 500;

/** Trạng thái lượt đổi tên hiển thị còn lại trong tuần (khoá tuần VN). */
function displayNameChangeState(used) {
    const count = Math.max(0, Math.floor(Number(used) || 0));
    const remaining = Math.max(0, DISPLAY_NAME_WEEKLY_LIMIT - count);
    return { allowed: remaining > 0, used: count, remaining, limit: DISPLAY_NAME_WEEKLY_LIMIT };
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

/**
 * Chuẩn hoá + kiểm tra URL avatar tự chọn: chỉ http(s), tối đa 500 ký tự.
 * Chặn javascript:, data:, file: và mọi scheme khác.
 */
function validateAvatarUrl(value) {
    const clean = String(value == null ? '' : value).trim();
    if (!clean) {
        const err = new Error('Nhập URL avatar.');
        err.status = 400;
        throw err;
    }
    if (clean.length > AVATAR_URL_MAX) {
        const err = new Error(`URL avatar tối đa ${AVATAR_URL_MAX} ký tự.`);
        err.status = 400;
        throw err;
    }
    let parsed;
    try {
        parsed = new URL(clean);
    } catch (e) {
        const err = new Error('URL avatar không hợp lệ.');
        err.status = 400;
        throw err;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        const err = new Error('Avatar chỉ nhận link http(s).');
        err.status = 400;
        throw err;
    }
    if (!parsed.hostname) {
        const err = new Error('URL avatar thiếu tên miền.');
        err.status = 400;
        throw err;
    }
    if (parsed.username || parsed.password) {
        const err = new Error('URL avatar không được chứa thông tin đăng nhập.');
        err.status = 400;
        throw err;
    }
    return parsed.href;
}

module.exports = {
    DISPLAY_NAME_WEEKLY_LIMIT,
    USERNAME_CHANGE_COST,
    DISPLAY_NAME_MAX,
    AVATAR_URL_MAX,
    displayNameChangeState,
    validateDisplayName,
    validateAvatarUrl,
};
