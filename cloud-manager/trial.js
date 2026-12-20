'use strict';

/**
 * Trạng thái chờ máy của trial UGPhone (mua qua Meows).
 *
 * Meows chỉ xác nhận đơn (step=payment), KHÔNG trả thiết bị: máy có thể xuất
 * hiện sau vài phút. Vì vậy phần chờ được tách khỏi request mua và có backoff:
 *  - pollDevices(): poll deviceList theo lịch backoff, dùng listDevices được
 *    tiêm vào để test được bằng mock.
 *  - deviceListOutcome(): chuẩn hoá phản hồi deviceList thành
 *    { ok, devices, error } để cả router lẫn UI dùng chung một cách hiểu.
 *  - nextPendingDelay(): backoff cho các lần kiểm tra lại sau khi request mua
 *    đã trả về pending.
 */

// Poll ngắn ngay trong request mua: 6 lần thử, nghỉ 2+4+8+15+15 = 44s giữa các
// lần (lần cuối không nghỉ nữa). Sau đó trả pending và để client kiểm tra lại
// (xem nextPendingDelay) thay vì giữ HTTP request hàng phút.
const INLINE_BACKOFF_MS = [2000, 4000, 8000, 15000, 15000, 15000];

const PENDING_DELAY_BASE_MS = 10000;
const PENDING_DELAY_MAX_MS = 60000;

function mapDevice(d) {
  return {
    service_id: d.service_id,
    client_id: d.client_id,
    alias_name: d.alias_name,
    device_id: d.device_id,
    expire_time: d.expire_time,
    ttl: d.ttl,
    snapshot: d.snapshot,
    network_name: d.network_name,
    config_name: d.config_name,
    device_status: d.device_status,
    status: d.status,
    icon: d.icon,
  };
}

/**
 * Đọc phản hồi deviceList. code 200 -> danh sách máy đã chuẩn hoá;
 * 401/403 -> lỗi phiên (cookie hết hạn/bị đăng xuất) để UI hiện rõ.
 */
function deviceListOutcome(list) {
  const code = String(list?.code ?? '');
  if (code === '200') {
    const raw = Array.isArray(list?.data?.list) ? list.data.list : [];
    return { ok: true, devices: raw.map(mapDevice), error: '' };
  }
  const upstream = String(list?.msg || list?.message || '').trim();
  if (code === '401' || code === '403') {
    return {
      ok: false,
      devices: [],
      error: `UGPhone từ chối phiên đăng nhập (code ${code}). Cookie có thể đã hết hạn hoặc bị đăng xuất ở nơi khác; đăng nhập lại Cloud Phone rồi dán cookie mới.${upstream ? ` (${upstream})` : ''}`,
    };
  }
  return { ok: false, devices: [], error: upstream || `deviceList code=${code || '?'}` };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll danh sách máy theo lịch backoff.
 * Trả { ok, pending, orderId, devices, attempts, lastError }:
 *  - ok: có ít nhất một máy -> dừng ngay.
 *  - pending: hết lịch mà chưa có máy; lastError giữ lỗi gần nhất (nếu có) để
 *    UI không im lặng khi phiên hỏng.
 */
async function pollDevices({
  orderId = '',
  listDevices,
  schedule = INLINE_BACKOFF_MS,
  sleep = defaultSleep,
  onAttempt,
} = {}) {
  if (typeof listDevices !== 'function') throw new TypeError('pollDevices cần listDevices');
  const delays = Array.isArray(schedule) && schedule.length ? schedule : INLINE_BACKOFF_MS;
  let lastError = '';
  let attempts = 0;

  for (let i = 0; i < delays.length; i += 1) {
    attempts += 1;
    let outcome = { ok: false, devices: [], error: '' };
    try {
      outcome = deviceListOutcome(await listDevices());
    } catch (error) {
      outcome = { ok: false, devices: [], error: error?.message || String(error) };
    }
    if (outcome.devices.length) {
      return { ok: true, pending: false, orderId, devices: outcome.devices, attempts, lastError: '' };
    }
    if (outcome.error) lastError = outcome.error;
    if (typeof onAttempt === 'function') {
      try { onAttempt({ attempt: attempts, lastError }); } catch { /* callback của caller */ }
    }
    if (i < delays.length - 1) await sleep(delays[i]);
  }

  return { ok: false, pending: true, orderId, devices: [], attempts, lastError };
}

/** Backoff giữa các lần kiểm tra lại một đơn đang chờ: 10s, 20s, 40s, 60s… */
function nextPendingDelay(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(PENDING_DELAY_MAX_MS, PENDING_DELAY_BASE_MS * (2 ** Math.min(n - 1, 4)));
}

module.exports = {
  INLINE_BACKOFF_MS,
  PENDING_DELAY_MAX_MS,
  mapDevice,
  deviceListOutcome,
  pollDevices,
  nextPendingDelay,
};
