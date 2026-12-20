/**
 * Helper thuần cho Cloud Manager (dùng chung web + test node).
 *
 * Không đụng DOM: chuẩn hoá cookie UGPhone về cùng một dạng cho cả lúc mua
 * trial lẫn lúc gọi deviceList, và so sánh cookie trước/sau await để bỏ
 * response cũ khi người dùng đã sửa dòng.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CloudManagerUtils = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /** Fill alias + public key từ MQTT, giống server normalizeUgCookie. */
  function normalizeCookieObject(input) {
    const out = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
    const mqttRaw = out['UGPHONE-MQTT'] || out.ugPhoneMqtt;
    if (!out['UGPHONE-PUBLICKEY'] && mqttRaw) {
      try {
        const mqtt = typeof mqttRaw === 'string' ? JSON.parse(mqttRaw) : mqttRaw;
        if (mqtt && mqtt.public_key) out['UGPHONE-PUBLICKEY'] = String(mqtt.public_key);
      } catch (e) { /* MQTT không phải JSON: bỏ qua */ }
    }
    if (!out['UGPHONE-Token']) out['UGPHONE-Token'] = out['access-token'] || out.accessToken || out.ugPhoneToken || '';
    if (!out['UGPHONE-ID']) out['UGPHONE-ID'] = out['login-id'] || out['UGPHONE-Id'] || out.userId || out.ugPhoneId || '';
    if (!out.ugBrowserId) out.ugBrowserId = out['UGPHONE-browserId'] || out['UGPHONE-BrowserId'] || '';
    return out;
  }

  /** Cookie đủ để gọi UGPhone chưa: token + id + public key. */
  function hasUgCookieValue(value) {
    const cookie = normalizeCookieObject(value);
    return !!(cookie['UGPHONE-Token'] && cookie['UGPHONE-ID'] && cookie['UGPHONE-PUBLICKEY']);
  }

  /** Chuỗi đại diện cookie lúc gửi request (sort key để không phụ thuộc thứ tự). */
  function cookieFingerprint(value) {
    const cookie = normalizeCookieObject(value);
    const sorted = {};
    for (const key of Object.keys(cookie).sort()) sorted[key] = cookie[key];
    return JSON.stringify(sorted);
  }

  /** Response của request cũ còn áp được không: cookie hiện tại phải y hệt lúc gửi. */
  function isFreshResponse(sentFingerprint, currentValue) {
    return String(sentFingerprint) === cookieFingerprint(currentValue);
  }

  return { normalizeCookieObject, hasUgCookieValue, cookieFingerprint, isFreshResponse };
});
