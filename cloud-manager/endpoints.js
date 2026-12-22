'use strict';

/**
 * Bản đồ endpoint Cloud Manager: một nguồn duy nhất cho router + test.
 *
 * Trước đây `/cloud-manager/api/action` gộp 2 việc KHÔNG liên quan
 * (device_apply và replace) vào một route. Nay mỗi việc có route riêng, route cũ
 * được giữ làm alias để link/bookmark cũ không gãy.
 */

const LEGACY_ACTION_PATH = '/cloud-manager/api/action';

const ENDPOINTS = Object.freeze({
  health: Object.freeze({ method: 'get', path: '/cloud-manager/api/health' }),
  config: Object.freeze({ method: 'get', path: '/cloud-manager/api/config' }),
  devices: Object.freeze({ method: 'post', path: '/cloud-manager/api/devices' }),
  session: Object.freeze({ method: 'post', path: '/cloud-manager/api/session' }),
  trial: Object.freeze({ method: 'post', path: '/cloud-manager/api/trial' }),
  trialStatus: Object.freeze({ method: 'post', path: '/cloud-manager/api/trial/status' }),
  share: Object.freeze({ method: 'post', path: '/cloud-manager/api/share' }),
  shareResolve: Object.freeze({ method: 'post', path: '/cloud-manager/api/share/resolve' }),
  shareSession: Object.freeze({ method: 'post', path: '/cloud-manager/api/share/session' }),
  deviceApply: Object.freeze({
    method: 'post',
    path: '/cloud-manager/api/device/apply',
    aliases: Object.freeze([LEGACY_ACTION_PATH]),
  }),
  deviceReplace: Object.freeze({ method: 'post', path: '/cloud-manager/api/device/replace' }),
});

/** Đường dẫn chính của một hành động, ví dụ pathFor('deviceReplace'). */
function pathFor(name) {
  const entry = ENDPOINTS[String(name || '')];
  return entry ? entry.path : '';
}

/**
 * Hành động ứng với một đường dẫn (kể cả alias cũ).
 * '/cloud-manager/api/action' là alias mơ hồ -> trả 'deviceApply' (handler cũ
 * vẫn đọc body.action === 'replace').
 */
function actionForPath(pathname) {
  const target = String(pathname || '');
  for (const [name, entry] of Object.entries(ENDPOINTS)) {
    if (entry.path === target) return name;
    if (Array.isArray(entry.aliases) && entry.aliases.includes(target)) return name;
  }
  return '';
}

/** Các path router phải đăng ký (chính + alias), dùng cho test. */
function registeredPaths() {
  const out = [];
  for (const entry of Object.values(ENDPOINTS)) {
    out.push(entry.path);
    for (const alias of entry.aliases || []) out.push(alias);
  }
  return out;
}

module.exports = { LEGACY_ACTION_PATH, ENDPOINTS, pathFor, actionForPath, registeredPaths };
