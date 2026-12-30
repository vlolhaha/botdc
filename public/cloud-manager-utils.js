/**
 * Helper thuần cho Cloud Manager (dùng chung web + test node).
 *
 * Không đụng DOM:
 * - chuẩn hoá cookie UGPhone về cùng một dạng cho cả lúc mua trial lẫn deviceList;
 * - so sánh cookie trước/sau await để bỏ response cũ;
 * - gộp cookie UGPhone + link VSPhone/share thành MỘT danh sách entry thống nhất
 *   (giữ đúng thứ tự và không đổi dữ liệu gốc trong localStorage).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CloudManagerUtils = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /**
   * Ghi JSON vào storage (localStorage) và trả true/false thay vì nuốt lỗi quota.
   * Hàm thuần theo nghĩa chỉ phụ thuộc storage truyền vào nên test được.
   */
  function saveJson(storage, key, value) {
    try {
      storage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }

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

  /** Provider share hợp lệ: VM/VS (giữ nguyên chữ hoa để hiển thị). */
  function normalizeShareProvider(provider) {
    const raw = String(provider == null ? '' : provider).trim().toUpperCase();
    if (raw === 'VM' || raw === 'VMOS' || raw === 'VMOS CLOUD') return 'VM';
    if (raw === 'VS' || raw === 'VSPHONE' || raw === 'VS PHONE') return 'VS';
    return '';
  }

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  /**
   * Lỗi kết nối/phiên dịch vụ không thể sửa bằng cách mua trial thêm —
   * auto-trial phải dừng thay vì tiêu tiền cho mọi dòng cookie.
   */
  function isServiceBlockedError(message) {
    const lower = text(message).toLowerCase();
    return /proxy|cloudflare|meows|quá thời gian|không gọi được|không phải json|từ chối phiên|http 40[13]|http 429|http 5\d\d|code 40[13]|thất bại.*403/.test(lower);
  }

  /** Gợi ý sửa lỗi theo đúng nguyên nhân, tránh bắt user dán lại cookie UGPhone vô ích. */
  function errorHint(kind, message) {
    const k = text(kind);
    if (k === 'meows_cookie' || k === 'meows_session') {
      return 'Mua trial cần cookie Meows (Quản trị → Cookie); quản lý máy gọi trực tiếp UGPhone, không cần cookie Meows.';
    }
    if (k === 'proxy_blocked') {
      return 'UGPhone/Cloudflare đang chặn kết nối từ server — không phải lỗi cookie. Thử lại hoặc đặt UGPHONE_API_PROXY.';
    }
    if (k === 'ug_session' || k === 'ug_cookie') {
      return 'Cookie UGPhone hết hạn hoặc thiếu trường (UGPHONE-Token/ID/PUBLICKEY + ugBrowserId). Đăng nhập lại Cloud Phone rồi dán cookie.json mới.';
    }
    if (k === 'rate_limit') return 'Dịch vụ đang giới hạn yêu cầu, chờ một chút rồi thử lại.';
    if (k === 'network') return 'Lỗi kết nối tới UGPhone, kiểm tra mạng/proxy rồi thử lại.';
    return isServiceBlockedError(message)
      ? 'Lỗi kết nối hoặc phiên dịch vụ — kiểm tra cookie UGPhone/proxy trước khi mua thêm.'
      : '';
  }

  /**
   * Một entry thống nhất cho cookie UGPhone, link VSPhone/share và account đã mua.
   * kind: 'ug' (cookie) | 'share' (link share có provider/account) | 'link' (link thường) | 'account'.
   */
  /** Cookie có thể lưu dạng object hoặc chuỗi JSON (dữ liệu cũ): chuẩn hoá cả hai. */
  function cookieValueOf(rawValue) {
    if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
      return normalizeCookieObject(rawValue);
    }
    if (typeof rawValue === 'string' && rawValue.trim()) {
      try {
        const parsed = JSON.parse(rawValue);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return normalizeCookieObject(parsed);
      } catch (e) { /* không phải JSON: coi như không có cookie */ }
    }
    return null;
  }

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const value = cookieValueOf(raw.value);
    const url = text(raw.url);
    const provider = normalizeShareProvider(raw.provider);
    const account = text(raw.account);
    const kind = value ? 'ug'
      : url ? (provider && account ? 'share' : 'link')
        : (account ? 'account' : '');
    if (!kind) return null;

    const fallbackName = kind === 'ug' ? 'Cookie UGPhone'
      : kind === 'account' ? `${provider || 'Account'} ${account.split('|')[0]}`.trim()
        : provider ? `${provider} share` : 'VSPhone';
    return {
      id: text(raw.id) || `e_${Math.random().toString(36).slice(2, 10)}`,
      kind,
      name: text(raw.name) || fallbackName,
      provider: kind === 'ug' ? 'UG' : provider,
      account,
      password: text(raw.password),
      url,
      value,
      copyText: text(raw.copyText),
      shareHours: Number(raw.shareHours) || 0,
      createdAt: Number(raw.createdAt) || 0,
      trialAt: Number(raw.trialAt) || 0,
      pendingAt: Number(raw.pendingAt) || 0,
      deviceCount: Number(raw.deviceCount) || 0,
      source: text(raw.source) || (kind === 'ug' ? 'cookie' : 'vsphone'),
    };
  }

  /**
   * Gộp cookie + link + account thành MỘT danh sách. Không sửa mảng gốc.
   * Link trùng URL bị bỏ (giữ bản đầu tiên).
   */
  function mergeEntries(cookies = [], links = [], accounts = []) {
    const out = [];
    const seenUrls = new Set();
    for (const item of Array.isArray(cookies) ? cookies : []) {
      const entry = normalizeEntry(item);
      if (entry && entry.kind === 'ug') out.push(entry);
    }
    for (const item of Array.isArray(links) ? links : []) {
      const entry = normalizeEntry(item);
      if (!entry || entry.kind === 'ug' || entry.kind === 'account') continue;
      if (entry.url) {
        if (seenUrls.has(entry.url)) continue;
        seenUrls.add(entry.url);
      }
      out.push(entry);
    }
    for (const item of Array.isArray(accounts) ? accounts : []) {
      const entry = normalizeEntry(item);
      if (entry && entry.kind === 'account') out.push(entry);
    }
    return out;
  }

  /** Entry account đã mua từ Meows/AutoBuy để lưu vào Cloud Manager. */
  function accountEntry({ provider, account, password, copyText, name } = {}) {
    const p = normalizeShareProvider(provider) || text(provider).toUpperCase();
    const acc = text(account);
    if (!acc) return null;
    return {
      id: `ac_${Math.random().toString(36).slice(2, 10)}`,
      name: text(name) || `${p || 'Account'} ${acc}`,
      provider: p,
      account: acc,
      password: text(password),
      copyText: text(copyText) || [acc, password].filter(Boolean).join('|'),
      source: 'purchase',
      createdAt: Date.now(),
    };
  }

  /** Entry link share để lưu vào danh sách link (tương thích vsphone.links.v1). */
  function shareLinkEntry({ provider, account, url, shareHours, name } = {}) {
    const p = normalizeShareProvider(provider);
    const link = text(url);
    if (!p || !link) return null;
    const hours = Math.min(168, Math.max(1, Math.round(Number(shareHours) || 12)));
    const acc = text(account);
    return {
      id: `sh_${Math.random().toString(36).slice(2, 10)}`,
      name: text(name) || `${p} share${acc ? ` · ${acc.split('|')[0]}` : ''}`,
      url: link,
      provider: p,
      account: acc,
      shareHours: hours,
      source: 'autobuy-share',
      createdAt: Date.now(),
    };
  }

  /** Thêm entry share vào danh sách link, bỏ trùng URL. Trả mảng mới. */
  function appendShareLink(links = [], entry) {
    const list = Array.isArray(links) ? links.slice() : [];
    if (!entry || !entry.url) return list;
    if (list.some((item) => item && item.url === entry.url)) return list;
    list.push(entry);
    return list;
  }

  return {
    saveJson,
    normalizeCookieObject,
    hasUgCookieValue,
    cookieFingerprint,
    isFreshResponse,
    normalizeShareProvider,
    isServiceBlockedError,
    errorHint,
    normalizeEntry,
    mergeEntries,
    accountEntry,
    shareLinkEntry,
    appendShareLink,
  };
});
