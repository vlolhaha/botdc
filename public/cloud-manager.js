(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const LS_COOKIES = 'ugphone.cookies.v1';
  const LS_VSPHONE = 'vsphone.links.v1';
  const LS_ACCOUNTS = 'cloud.accounts.v1';
  const LS_PREFS = 'asynctas.ug.prefs.v1';
  const TRIAL_COOLDOWN = 10 * 60 * 1000;
  const PENDING_COOLDOWN = 30 * 60 * 1000;
  const PENDING_RECHECK_MIN = 5000;
  const PENDING_RECHECK_MAX = 60000;
  const AUTO_TRIAL_INTERVAL = 10 * 60 * 1000;

  const icon = (name, size = 18) =>
    `<svg class="ico"${size !== 18 ? ` data-size="${size}"` : ''} aria-hidden="true"><use href="/cloud-manager/icons.svg#${name}"></use></svg>`;

  const grid = $('#grid');
  const empty = $('#empty');
  const toastStack = $('#toastStack');
  const gridMedia = window.matchMedia ? window.matchMedia('(max-width: 760px)') : null;

  let cookies = loadCookies();
  let vsLinks = loadVsLinks();
  let accounts = loadAccounts();
  let entryFilter = 'all';
  let vsEditId = null;
  let prefs = loadPrefs();
  let appConfig = { meows: false };
  let sessions = new Map();       // cookieId -> { devices, error, loadedAt }
  let cardMeta = new Map();       // deviceKey -> { card, cookieId, cookie, device, key, sid }
  let selectedKeys = new Set();
  let viewMode = 'grid';
  let frames = new Map();         // deviceKey -> player record
  let liveKeys = new Set();
  let vsFrames = new Map();       // vs|id -> { frame, card, linkId, key }
  let liveVsKeys = new Set();
  let sessionCache = new Map();   // deviceKey -> { session, at, promise }
  let shareCache = new Map();     // deviceKey -> { token, expiresAt, promise }
  let ttlState = new Map();       // deviceKey -> { ttl, at }
  let activeCookieFilter = null;
  let editingId = null;
  let confirmResolve = null;
  let trialRunning = false;
  let trialLogLines = [];
  const pendingTimers = new Map(); // cookieId -> timeout kiểm tra lại đơn đang chờ
  let autoTrialTimer = null;
  let refreshTimer = null;
  let isLoading = false;
  let streamAll = false;
  let lastGridSignature = '';
  let tickCount = 0;

  /* ============================== storage ============================== */

  function loadCookies() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_COOKIES) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          id: item.id || uid(),
          name: String(item.name || 'Cookie'),
          value: item.value ?? {},
          deviceCount: Number(item.deviceCount) || 0,
          trialAt: Number(item.trialAt) || 0,
          pendingAt: Number(item.pendingAt) || 0,
          pendingOrder: String(item.pendingOrder || ''),
          pendingNextAt: Number(item.pendingNextAt) || 0,
          pendingTries: Number(item.pendingTries) || 0,
          trialError: String(item.trialError || ''),
        }));
    } catch {
      return [];
    }
  }

  function saveCookies() {
    if (CloudManagerUtils.saveJson(localStorage, LS_COOKIES, cookies)) return true;
    toast('Không lưu được cookie (bộ nhớ trình duyệt đầy?).', 'error');
    return false;
  }

  function loadPrefs() {
    const defaults = {
      theme: 'bubble',
      autoRefresh: 0,
      sort: 'default',
      filter: 'all',
      autoTrial: false,
      viewMode: 'grid',
      gridCols: 0,
      trialRegion: 'SG',
    };
    try {
      const raw = JSON.parse(localStorage.getItem(LS_PREFS) || '{}');
      return { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
    } catch {
      return defaults;
    }
  }

  function savePrefs() {
    try { localStorage.setItem(LS_PREFS, JSON.stringify(prefs)); } catch { /* quota */ }
  }

  function loadVsLinks() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_VSPHONE) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((item) => item && typeof item === 'object' && item.url)
        .map((item) => ({
          id: item.id || uid(),
          name: String(item.name || 'VSPhone'),
          url: String(item.url),
          // Link share AutoBuy: giữ provider/account để gộp entry thống nhất.
          provider: String(item.provider || ''),
          account: String(item.account || ''),
          shareHours: Number(item.shareHours) || 0,
          source: String(item.source || ''),
          createdAt: Number(item.createdAt) || Date.now(),
        }));
    } catch {
      return [];
    }
  }

  function saveVsLinks() {
    if (CloudManagerUtils.saveJson(localStorage, LS_VSPHONE, vsLinks)) return true;
    toast('Không lưu được link VSPhone (bộ nhớ trình duyệt đầy?).', 'error');
    return false;
  }

  function loadAccounts() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_ACCOUNTS) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((item) => item && typeof item === 'object' && item.account)
        .map((item) => ({
          id: item.id || uid(),
          name: String(item.name || 'Account'),
          provider: String(item.provider || ''),
          account: String(item.account),
          password: String(item.password || ''),
          copyText: String(item.copyText || ''),
          createdAt: Number(item.createdAt) || Date.now(),
        }));
    } catch {
      return [];
    }
  }

  function saveAccounts() {
    if (CloudManagerUtils.saveJson(localStorage, LS_ACCOUNTS, accounts)) return true;
    toast('Không lưu được account (bộ nhớ trình duyệt đầy?).', 'error');
    return false;
  }

  /** MỘT danh sách thống nhất: cookie UGPhone + link VSPhone/share + account đã mua. */
  function allEntries() {
    return CloudManagerUtils.mergeEntries(cookies, vsLinks, accounts);
  }

  function filteredEntries() {
    const list = allEntries();
    if (entryFilter === 'ug') return list.filter((entry) => entry.kind === 'ug');
    if (entryFilter === 'link') return list.filter((entry) => entry.kind !== 'ug');
    return list;
  }

  function vsKey(id) {
    return `vs|${id}`;
  }

  /** Nhận link đầy đủ hoặc chuỗi có lẫn link (copy từ trang VSPhone). */
  function parseVsphoneLink(text) {
    const raw = String(text || '').trim();
    if (!raw) throw new Error('Chưa nhập link VSPhone.');
    const match = raw.match(/https?:\/\/[^\s"'<>]+/i);
    if (!match) throw new Error('Link VSPhone phải bắt đầu bằng http(s)://');
    try { new URL(match[0]); } catch { throw new Error('Link VSPhone không hợp lệ.'); }
    return match[0];
  }

  function uid() {
    return 'c_' + Math.random().toString(36).slice(2, 10);
  }

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function key(cookieId, sid) {
    return `${cookieId}|${sid}`;
  }

  function cookieObject(cookie) {
    const value = cookie?.value;
    if (value && typeof value === 'object') return CloudManagerUtils.normalizeCookieObject(value);
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? CloudManagerUtils.normalizeCookieObject(parsed) : {};
      } catch { return {}; }
    }
    return {};
  }

  /** Trial mua qua Meows cần cookie UGPhone thật: token + id + public key. */
  function hasUgCookie(cookie) {
    return CloudManagerUtils.hasUgCookieValue(cookieObject(cookie));
  }

  function isOnline(device) {
    return !!device && String(device.status) === '1' && device.device_status !== 'offline';
  }

  /* ============================== api ============================== */

  async function api(path, body) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  const fetchQueue = [];
  let activeFetches = 0;
  const MAX_PARALLEL_FETCHES = 2;

  function withFetchSlot(fn) {
    return new Promise((resolve, reject) => {
      fetchQueue.push({ fn, resolve, reject });
      pumpFetchQueue();
    });
  }

  function pumpFetchQueue() {
    while (activeFetches < MAX_PARALLEL_FETCHES && fetchQueue.length) {
      const job = fetchQueue.shift();
      activeFetches += 1;
      job.fn().then(job.resolve, job.reject).finally(() => {
        activeFetches -= 1;
        pumpFetchQueue();
      });
    }
  }

  /* ============================== ui helpers ============================== */

  function setStatus(text, kind = '') {
    const el = $('#connStatus');
    if (!el) return;
    el.classList.toggle('busy', kind === 'busy');
    el.classList.toggle('error', kind === 'error');
    const label = el.querySelector('.status-text');
    if (label) label.textContent = text;
  }

  function setUpdated(at = Date.now()) {
    const el = $('#lastUpdated');
    if (!el) return;
    el.textContent = new Date(at).toLocaleTimeString('vi-VN', { hour12: false });
  }

  function toast(text, kind = 'info') {
    const icons = { ok: 'i-check-circle', error: 'i-x-circle', warn: 'i-alert', info: 'i-info' };
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `${icon(icons[kind] || icons.info, 16)}<span>${esc(text)}</span>`;
    toastStack.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 260);
    }, 4300);
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('hidden');
    document.body.classList.add('modal-open');
  }

  function closeModal(id, { silent = false } = {}) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
    if (!silent && id === 'confirmModal' && confirmResolve) {
      const resolve = confirmResolve;
      confirmResolve = null;
      resolve(false);
    }
    if (!$$('#view-cloud-manager .modal:not(.hidden)').length) document.body.classList.remove('modal-open');
  }

  function confirmAction({ title = 'Xác nhận', text = 'Bạn chắc chắn?', ok = 'Xóa', danger = true } = {}) {
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    const button = $('#confirmOk');
    button.textContent = ok;
    button.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    openModal('confirmModal');
    return new Promise((resolve) => { confirmResolve = resolve; });
  }

  function settleConfirm(value) {
    const resolve = confirmResolve;
    confirmResolve = null;
    closeModal('confirmModal', { silent: true });
    if (resolve) resolve(value);
  }

  function parseCookieInput(text) {
    const raw = String(text || '').trim();
    if (!raw) throw new Error('Chưa nhập cookie.');

    let obj;
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try { obj = JSON.parse(raw); } catch { throw new Error('JSON cookie không hợp lệ.'); }
    } else {
      obj = {};
      for (const part of raw.split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        const name = part.slice(0, index).trim();
        let value = part.slice(index + 1).trim();
        try { value = decodeURIComponent(value); } catch { /* keep raw */ }
        if (name) obj[name] = value;
      }
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      if (Array.isArray(obj)) {
        const map = {};
        for (const item of obj) {
          if (item && typeof item === 'object' && item.name) map[item.name] = item.value;
        }
        obj = map;
      } else {
        throw new Error('Cookie phải là object Local Storage hoặc chuỗi cookie.');
      }
    }
    if (obj.data && typeof obj.data === 'object' && !obj['UGPHONE-Token'] && !obj['access-token']) {
      obj = obj.data;
    }

    const token = obj['UGPHONE-Token'] || obj['access-token'] || obj.accessToken || '';
    const id = obj['UGPHONE-ID'] || obj['login-id'] || obj['UGPHONE-Id'] || obj.userId || '';
    if (!token) throw new Error('Thiếu UGPHONE-Token trong cookie.');
    if (!id) throw new Error('Thiếu UGPHONE-ID trong cookie.');
    return CloudManagerUtils.normalizeCookieObject(obj);
  }

  /* ============================== data loading ============================== */

  async function loadCookieEntry(cookie) {
    try {
      const response = await withFetchSlot(() => api('/cloud-manager/api/devices', { cookie: cookie.value }));
      const devices = Array.isArray(response.devices) ? response.devices : [];
      const hint = CloudManagerUtils.errorHint(response.errorKind, response.error);
      sessions.set(cookie.id, {
        devices,
        error: response.error || null,
        errorKind: response.errorKind || '',
        hint,
        loadedAt: Date.now(),
      });
      cookie.deviceCount = devices.length;
      cookie.lastError = response.error || '';
      // Lỗi dịch vụ/proxy: KHÔNG coi là "chưa có máy" để auto-trial đổ mua thêm.
      cookie.loadFailed = !!(response.error && CloudManagerUtils.isServiceBlockedError(response.error));
    } catch (error) {
      const hint = CloudManagerUtils.errorHint('', error.message);
      sessions.set(cookie.id, { devices: [], error: error.message, errorKind: '', hint, loadedAt: Date.now() });
      cookie.deviceCount = 0;
      cookie.lastError = error.message;
      cookie.loadFailed = CloudManagerUtils.isServiceBlockedError(error.message);
    }
    const session = sessions.get(cookie.id);
    // Máy đã xuất hiện: đơn chờ không cần kiểm tra nữa.
    if (session.devices.length && (cookie.pendingAt || cookie.pendingOrder)) {
      clearPendingTrial(cookie);
    }
    for (const device of session.devices) {
      ttlState.set(key(cookie.id, device.service_id), { ttl: remainingOf(device), at: Date.now() });
    }
  }

  function gridSignature() {
    const ug = cookies
      .map((cookie) => {
        const session = sessions.get(cookie.id);
        const ids = (session?.devices || []).map((device) => device.service_id).join('+');
        return `${cookie.id}:${ids}`;
      })
      .join('|');
    const vs = vsLinks.map((link) => `vs:${link.id}:${link.url}`).join('+');
    return `${ug}||${vs}`;
  }

  async function loadAll({ force = false, silent = false } = {}) {
    if (!cookies.length) {
      sessions.clear();
      cardMeta.clear();
      renderAlerts();
      renderCookieList();
      renderTrialList();
      updateKpis();
      updateFooter();
      rebuildGrid();
      setStatus('Sẵn sàng');
      return;
    }

    isLoading = true;
    if (!silent) setStatus(`Đang tải ${cookies.length} cookie…`, 'busy');
    if (!grid.querySelector('.device-card[data-key]')) renderSkeletons(cookies.length);

    await Promise.all(cookies.map(loadCookieEntry));
    // Đơn trial đang chờ máy: tiếp tục kiểm tra, kể cả sau khi reload trang.
    for (const cookie of cookies) {
      if (!cookie.pendingAt) continue;
      if ((sessions.get(cookie.id)?.devices || []).length) continue;
      schedulePendingCheck(cookie, Math.max(0, (cookie.pendingNextAt || 0) - Date.now()));
    }
    saveCookies();
    isLoading = false;

    const signature = gridSignature();
    const changed = signature !== lastGridSignature;

    renderCookieList();
    renderTrialList();
    renderAlerts();
    updateKpis();
    updateFooter();

    // A plain refresh keeps the current DOM so inline streams are not torn
    // down. Only a changed device set (or an empty grid) needs a rebuild.
    if (changed || !grid.querySelector('.device-card[data-key]')) rebuildGrid();
    else syncCards();

    applySort();
    applyFilters();
    tickRemaining();
    setUpdated();

    const errors = cookies.filter((cookie) => sessions.get(cookie.id)?.error).length;
    setStatus(errors ? `${errors} cookie lỗi` : 'Đã cập nhật', errors ? 'error' : '');
  }

  /* ============================== grid ============================== */

  function remainingOf(device) {
    const raw = Number(device?.ttl);
    const expire = expireRemaining(device);
    if (Number.isFinite(raw) && raw > 0) {
      if (expire > 0) {
        const asMs = raw;
        const asSeconds = raw * 1000;
        return Math.abs(asSeconds - expire) < Math.abs(asMs - expire) ? asSeconds : asMs;
      }
      // No expiry timestamp to compare against. Values under ~4 months in
      // seconds are far more common than a ttl that small in milliseconds.
      return raw < 1e7 ? raw * 1000 : raw;
    }
    return expire;
  }

  function expireRemaining(device) {
    if (!device?.expire_time) return 0;
    const text = String(device.expire_time).replace(' ', 'T');
    let ms = Date.parse(text);
    if (!Number.isFinite(ms)) ms = Date.parse(text + 'Z');
    if (!Number.isFinite(ms)) return 0;
    return Math.max(0, ms - Date.now());
  }

  function formatRemaining(ms) {
    if (!ms || ms <= 0) return 'Hết hạn';
    const total = Math.floor(ms / 1000);
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (days) return `${days}n ${hours}g`;
    if (hours) return `${hours}g ${minutes}p`;
    if (minutes) return `${minutes}p ${seconds}g`;
    return `${seconds}s`;
  }

  function remainingClass(ms) {
    if (!ms || ms <= 0) return 'crit';
    if (ms < 10 * 60 * 1000) return 'crit';
    if (ms < 60 * 60 * 1000) return 'low';
    return '';
  }

  function snapshotUrl(device) {
    if (!device?.snapshot) return '';
    if (/^(data|blob):/.test(device.snapshot)) return device.snapshot;
    const separator = device.snapshot.includes('?') ? '&' : '?';
    return `${device.snapshot}${separator}_=${Date.now()}`;
  }

  function publicDevice(device) {
    return {
      service_id: device.service_id,
      alias_name: device.alias_name,
      device_id: device.device_id,
      expire_time: device.expire_time,
      ttl: device.ttl,
      snapshot: device.snapshot,
      network_name: device.network_name,
      config_name: device.config_name,
      device_status: device.device_status,
      status: device.status,
      icon: device.icon,
    };
  }

  function renderSkeletons(count) {
    isLoading = true;
    lastGridSignature = '';
    destroyFrames();
    cardMeta.clear();
    selectedKeys.clear();
    grid.innerHTML = Array.from({ length: Math.max(1, Math.min(8, count)) }).map(() => `
      <div class="skeleton-card" aria-hidden="true">
        <div class="skeleton-screen"></div>
        <div class="skeleton-foot"></div>
      </div>`).join('');
    grid.classList.toggle('list-mode', viewMode === 'list');
    grid.style.display = 'grid';
    empty.classList.add('hidden');
  }

  function rebuildGrid() {
    destroyFrames();
    cardMeta.clear();
    selectedKeys.clear();
    lastGridSignature = gridSignature();

    const cards = [];
    for (const cookie of cookies) {
      const session = sessions.get(cookie.id);
      if (!session || session.error) continue;
      for (const device of session.devices) cards.push(deviceCardHtml(cookie, device));
    }
    for (const link of vsLinks) cards.push(vsCardHtml(link));

    const addCard = `
      <button class="device-add-card" id="deviceAddCard" type="button" aria-label="Thêm cookie UGPhone">
        <span class="device-add-phone" aria-hidden="true">
          ${icon('i-smartphone')}
          <span>${icon('i-plus')}</span>
        </span>
        <b>Thêm máy</b>
      </button>`;
    grid.innerHTML = cards.join('') + addCard;
    grid.classList.toggle('list-mode', viewMode === 'list');
    grid.style.display = 'grid';
    empty.classList.add('hidden');
    isLoading = false;
    bindCards();
    bindVsCards();
    applySort();
    applyFilters();
    tickRemaining();

    for (const k of liveKeys) {
      const meta = cardMeta.get(k);
      if (meta) startPlayer(meta.card, cookies.find((cookie) => cookie.id === meta.cookieId), meta.device);
    }
    updateKpis();
  }

  function deviceCardHtml(cookie, device) {
    const k = key(cookie.id, device.service_id);
    const online = isOnline(device);
    const ms = remainingOf(device);
    const search = [device.alias_name, device.device_id, cookie.name, device.config_name, device.network_name]
      .filter(Boolean).join(' ').toLowerCase();
    const snapshot = snapshotUrl(device);
    const name = device.alias_name || device.device_id || 'Cloud phone';
    const sub = [device.config_name, device.network_name, device.device_id].filter(Boolean).join(' · ');

    return `<article class="device-card ${liveKeys.has(k) ? 'live' : ''} ${online ? '' : 'offline'} ${selectedKeys.has(k) ? 'selected' : ''}"
      data-key="${esc(k)}" data-sid="${esc(device.service_id)}" data-cookie="${esc(cookie.id)}"
      data-search="${esc(search)}" data-online="${online ? '1' : '0'}">
      <div class="card-screen" data-screen>
        ${snapshot
          ? `<img class="snapshot" src="${esc(snapshot)}" alt="Màn hình ${esc(name)}" loading="lazy">`
          : `<div class="screen-empty">${icon('i-monitor', 22)}<span>Chưa có ảnh màn hình</span></div>`}
        ${snapshot ? '<div class="screen-shimmer"></div>' : ''}
        <div class="screen-top">
          <span class="status-chip ${online ? '' : 'offline'}"><i class="dot"></i>${online ? 'Online' : 'Offline'}</span>
          <span class="time-chip ${remainingClass(ms)}" data-time>${formatRemaining(ms)}</span>
        </div>
        <div class="screen-bottom">
          <div class="device-name">${esc(name)}</div>
          <div class="device-sub">${esc(sub || cookie.name)}</div>
        </div>
        <label class="card-select" title="Chọn máy">
          <input type="checkbox" data-select aria-label="Chọn ${esc(name)}" ${selectedKeys.has(k) ? 'checked' : ''}>
          <span></span>
        </label>
        <button class="screen-play" type="button" data-live aria-label="${liveKeys.has(k) ? 'Tắt stream' : 'Bật stream'}">
          ${icon(liveKeys.has(k) ? 'i-stop' : 'i-play', 22)}
        </button>
        <div class="player-overlay hidden" data-overlay></div>
      </div>
      <div class="card-foot">
        <div class="card-list-info">
          <b>${esc(name)}</b>
          <span>${esc(sub || cookie.name)}</span>
        </div>
        <div class="cookie-chip"><span class="dot"></span><span>${esc(cookie.name)}</span></div>
        <div class="foot-actions">
          <button class="foot-btn" type="button" data-live title="Bật/tắt stream">
            ${icon(liveKeys.has(k) ? 'i-stop' : 'i-play', 13)}<span>${liveKeys.has(k) ? 'Tắt' : 'Stream'}</span>
          </button>
          <button class="foot-btn icon-only" type="button" data-full title="Mở toàn màn hình" aria-label="Mở toàn màn hình">
            ${icon('i-expand', 13)}
          </button>
          <button class="foot-btn icon-only" type="button" data-replace title="Đổi sang máy mới" aria-label="Đổi sang máy mới">
            ${icon('i-refresh', 13)}
          </button>
        </div>
      </div>
    </article>`;
  }

  function bindCards() {
    for (const card of $$('.device-card[data-key]', grid)) {
      const k = card.dataset.key;
      const cookieId = card.dataset.cookie;
      const sid = card.dataset.sid;
      const cookie = cookies.find((item) => item.id === cookieId);
      const device = sessions.get(cookieId)?.devices?.find((item) => item.service_id === sid);
      if (!cookie || !device) continue;

      const meta = { key: k, sid, cookieId, cookie: cookie.value, cookieName: cookie.name, device, card };
      cardMeta.set(k, meta);

      const screen = card.querySelector('[data-screen]');
      const img = card.querySelector('.snapshot');
      const shimmer = card.querySelector('.screen-shimmer');
      const select = card.querySelector('[data-select]');
      select?.closest('.card-select')?.addEventListener('click', (event) => event.stopPropagation());
      select?.addEventListener('change', () => {
        if (select.checked) selectedKeys.add(k);
        else selectedKeys.delete(k);
        card.classList.toggle('selected', select.checked);
        updateSelectionUI();
      });
      if (img) {
        img.addEventListener('load', () => shimmer?.remove());
        img.addEventListener('error', () => {
          shimmer?.remove();
          img.remove();
          if (!screen.querySelector('.screen-empty')) {
            const placeholder = document.createElement('div');
            placeholder.className = 'screen-empty';
            placeholder.innerHTML = `${icon('i-monitor', 22)}<span>Không tải được ảnh màn hình</span>`;
            screen.insertBefore(placeholder, screen.firstChild);
          }
        });
      }

      screen?.addEventListener('click', (event) => {
        if (event.target.closest('button') || event.target.closest('.player-overlay')) return;
        toggleLive(meta);
      });
      card.querySelectorAll('[data-live]').forEach((button) => {
        button.addEventListener('click', (event) => { event.stopPropagation(); toggleLive(meta); });
      });
      card.querySelector('[data-full]')?.addEventListener('click', (event) => {
        event.stopPropagation();
        openFullscreen(meta);
      });
      card.querySelector('[data-replace]')?.addEventListener('click', (event) => {
        event.stopPropagation();
        replaceDevice(meta);
      });

      if (liveKeys.has(k)) startPlayer(card, cookie, device);
    }
  }

  /** Tên hiển thị thân thiện cho provider đã lưu (VM/VS/UG). */
  function providerLabel(provider) {
    const raw = String(provider || '').trim().toUpperCase();
    return ({ VM: 'VMOS', VS: 'VSPhone', UG: 'UGPhone' })[raw] || String(provider || '');
  }

  function vsCardHtml(link) {
    const k = vsKey(link.id);
    const live = liveVsKeys.has(k);
    let host = link.url;
    try { host = new URL(link.url).host; } catch { /* keep raw */ }
    const label = link.provider ? `${providerLabel(link.provider)} share` : 'VSPhone';
    return `<article class="device-card" data-key="${esc(k)}" data-vs-id="${esc(link.id)}"
      data-provider="vsphone" data-search="${esc(`${link.name} ${link.url} ${link.provider || ''} ${link.account || ''}`.toLowerCase())}" data-online="1">
      <div class="card-screen" data-screen>
        <div class="screen-empty">${icon('i-smartphone', 22)}<span>${esc(label)} · bấm để stream</span></div>
        <div class="screen-top">
          <span class="status-chip"><i class="dot"></i>${esc(label)}</span>
        </div>
        <div class="screen-bottom">
          <div class="device-name">${esc(link.name)}</div>
          <div class="device-sub">${esc(host)}</div>
        </div>
        <button class="screen-play" type="button" data-live aria-label="${live ? 'Tắt stream' : 'Bật stream'}">
          ${icon(live ? 'i-stop' : 'i-play', 22)}
        </button>
        <div class="player-overlay hidden" data-overlay></div>
      </div>
      <div class="card-foot">
        <div class="card-list-info">
          <b>${esc(link.name)}</b>
          <span>${esc(label)}${link.shareHours ? ` · ${link.shareHours}h` : ''}</span>
        </div>
        <div class="cookie-chip"><span class="dot"></span><span>${esc(link.provider ? providerLabel(link.provider) : 'VSPhone')}</span></div>
        <div class="foot-actions">
          <button class="foot-btn" type="button" data-live title="Bật/tắt stream">
            ${icon(live ? 'i-stop' : 'i-play', 13)}<span>${live ? 'Tắt' : 'Stream'}</span>
          </button>
          <button class="foot-btn icon-only" type="button" data-vs-open title="Mở tab mới" aria-label="Mở tab mới">
            ${icon('i-external', 13)}
          </button>
          <button class="foot-btn icon-only" type="button" data-vs-del title="Xoá link" aria-label="Xoá link">
            ${icon('i-trash', 13)}
          </button>
        </div>
      </div>
    </article>`;
  }

  function bindVsCards() {
    for (const card of $$('.device-card[data-provider="vsphone"]', grid)) {
      const link = vsLinks.find((item) => item.id === card.dataset.vsId);
      if (!link) continue;

      card.querySelectorAll('[data-live]').forEach((button) => {
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          toggleVsLive(link, card);
        });
      });
      card.querySelector('[data-screen]')?.addEventListener('click', (event) => {
        if (event.target.closest('button') || event.target.closest('.player-overlay') || event.target.closest('iframe')) return;
        toggleVsLive(link, card);
      });
      card.querySelector('[data-vs-open]')?.addEventListener('click', (event) => {
        event.stopPropagation();
        window.open(link.url, '_blank', 'noopener');
      });
      card.querySelector('[data-vs-del]')?.addEventListener('click', async (event) => {
        event.stopPropagation();
        const ok = await confirmAction({
          title: 'Xoá link VSPhone',
          text: `Xoá "${link.name}" khỏi Cloud Manager?`,
          ok: 'Xoá link',
        });
        if (!ok) return;
        stopVsPlayer(vsKey(link.id));
        vsLinks = vsLinks.filter((item) => item.id !== link.id);
        saveVsLinks();
        renderVsList();
        rebuildGrid();
        toast('Đã xoá link VSPhone.', 'ok');
      });

      if (liveVsKeys.has(vsKey(link.id))) startVsPlayer(card, link);
    }
  }

  function toggleVsLive(link, card) {
    const k = vsKey(link.id);
    if (vsFrames.has(k)) {
      stopVsPlayer(k);
      return;
    }
    liveVsKeys.add(k);
    startVsPlayer(card, link);
  }

  function startVsPlayer(card, link) {
    if (!card || !link) return;
    const k = vsKey(link.id);
    if (vsFrames.get(k)?.frame?.isConnected) return;
    const screen = card.querySelector('[data-screen]');
    if (!screen) return;

    const frame = document.createElement('iframe');
    frame.className = 'player-frame';
    frame.src = link.url;
    frame.title = `VSPhone ${link.name}`;
    frame.allow = 'autoplay; fullscreen; clipboard-read; clipboard-write';
    frame.setAttribute('allowfullscreen', '');
    frame.referrerPolicy = 'no-referrer-when-downgrade';
    screen.appendChild(frame);

    vsFrames.set(k, { frame, card, linkId: link.id, key: k });
    setLiveLabel(card, true);
    updateKpis();
    updateFooter();
  }

  function stopVsPlayer(k) {
    liveVsKeys.delete(k);
    const record = vsFrames.get(k);
    if (!record) return;
    record.frame.remove();
    vsFrames.delete(k);
    setLiveLabel(record.card, false);
    updateKpis();
    updateFooter();
  }

  function destroyVsFrames() {
    for (const [k, record] of vsFrames) {
      record.frame.remove();
      vsFrames.delete(k);
    }
    updateKpis();
    updateFooter();
  }

  function renderVsList() {
    const list = $('#vsphoneList');
    const count = $('#vsphoneCount');
    if (count) count.textContent = String(vsLinks.length);
    if (!list) return;
    if (!vsLinks.length) {
      list.innerHTML = '<div class="cookie-empty">Chưa lưu link VSPhone nào.</div>';
      return;
    }
    list.innerHTML = vsLinks.map((link) => {
      let host = link.url;
      try { host = new URL(link.url).host; } catch { /* keep raw */ }
      return `<div class="cookie-row" data-id="${esc(link.id)}">
        <span class="cookie-avatar">V</span>
        <div class="cookie-info"><b>${esc(link.name)}</b><small>${esc(host)}</small></div>
        <div class="cookie-actions">
          <button class="icon-btn tiny" type="button" data-vs-edit="${esc(link.id)}" title="Sửa link" aria-label="Sửa link">${icon('i-edit', 14)}</button>
          <button class="icon-btn tiny danger" type="button" data-vs-remove="${esc(link.id)}" title="Xoá link" aria-label="Xoá link">${icon('i-trash', 14)}</button>
        </div>
      </div>`;
    }).join('');

    list.querySelectorAll('[data-vs-remove]').forEach((button) => {
      button.addEventListener('click', async () => {
        const link = vsLinks.find((item) => item.id === button.dataset.vsRemove);
        if (!link) return;
        const ok = await confirmAction({
          title: 'Xoá link VSPhone',
          text: `Xoá "${link.name}" khỏi Cloud Manager?`,
          ok: 'Xoá link',
        });
        if (!ok) return;
        stopVsPlayer(vsKey(link.id));
        vsLinks = vsLinks.filter((item) => item.id !== link.id);
        saveVsLinks();
        renderVsList();
        rebuildGrid();
      });
    });
    list.querySelectorAll('[data-vs-edit]').forEach((button) => {
      button.addEventListener('click', () => {
        const link = vsLinks.find((item) => item.id === button.dataset.vsEdit);
        if (!link) return;
        vsEditId = link.id;
        $('#vsphoneName').value = link.name;
        $('#vsphoneUrl').value = link.url;
        $('#vsphoneError').textContent = '';
        $('#vsphoneUrl').focus();
      });
    });
    renderEntryLists();
  }

  /* ============================== unified entries ============================== */

  function entryBadge(entry) {
    if (entry.kind === 'ug') return 'UG';
    if (entry.kind === 'account') return entry.provider || 'ACC';
    if (entry.kind === 'share') return entry.provider || 'SHARE';
    return 'LINK';
  }

  function entrySubtitle(entry) {
    if (entry.kind === 'ug') {
      return `${entry.deviceCount ? `${entry.deviceCount} máy` : 'Cookie UGPhone'}${entry.pendingAt ? ' · chờ máy' : ''}`;
    }
    if (entry.kind === 'account') return entry.account + (entry.password ? ' · có mật khẩu' : '');
    let host = entry.url;
    try { host = new URL(entry.url).host; } catch { /* keep raw */ }
    return `${entry.provider ? `${entry.provider} · ` : ''}${host}`;
  }

  function entryRowHtml(entry) {
    return `<div class="cm-entry-row" data-entry-id="${esc(entry.id)}" data-entry-kind="${esc(entry.kind)}">
      <span class="cm-entry-badge ${esc(entry.kind)}">${esc(entryBadge(entry))}</span>
      <div class="cm-entry-info"><b>${esc(entry.name)}</b><small title="${esc(entrySubtitle(entry))}">${esc(entrySubtitle(entry))}</small></div>
      <div class="cm-entry-actions">
        ${entry.kind !== 'link' ? `<button class="icon-btn tiny" type="button" data-entry-edit="${esc(entry.id)}" title="Sửa / sao chép" aria-label="Sửa">${icon('i-edit', 13)}</button>` : ''}
        ${entry.url ? `<button class="icon-btn tiny" type="button" data-entry-open="${esc(entry.id)}" title="Mở tab mới" aria-label="Mở tab mới">${icon('i-external', 13)}</button>` : ''}
        <button class="icon-btn tiny danger" type="button" data-entry-del="${esc(entry.id)}" title="Xoá" aria-label="Xoá">${icon('i-trash', 13)}</button>
      </div>
    </div>`;
  }

  function entryById(id) {
    return allEntries().find((entry) => entry.id === id) || null;
  }

  function bindEntryActions(container) {
    if (!container) return;
    container.querySelectorAll('[data-entry-edit]').forEach((button) => {
      button.addEventListener('click', (event) => { event.stopPropagation(); const entry = entryById(button.dataset.entryEdit); if (entry) editEntry(entry); });
    });
    container.querySelectorAll('[data-entry-open]').forEach((button) => {
      button.addEventListener('click', (event) => { event.stopPropagation(); const entry = entryById(button.dataset.entryOpen); if (entry) window.open(entry.url, '_blank', 'noopener'); });
    });
    container.querySelectorAll('[data-entry-del]').forEach((button) => {
      button.addEventListener('click', (event) => { event.stopPropagation(); const entry = entryById(button.dataset.entryDel); if (entry) removeEntry(entry); });
    });
    container.querySelectorAll('.cm-entry-row').forEach((row) => {
      row.addEventListener('click', () => {
        const entry = entryById(row.dataset.entryId);
        if (!entry) return;
        if (entry.kind === 'ug') {
          activeCookieFilter = activeCookieFilter === entry.id ? null : entry.id;
          renderCookieList();
          applyFilters();
        } else if (entry.kind === 'account') {
          editEntry(entry);
        } else if (entry.url) {
          setCmTab('devices');
          const card = grid.querySelector(`[data-vs-id="${entry.id.replace(/"/g, '')}"]`);
          if (!card) { toast('Link chưa có trong lưới - bấm Mua máy/Tải lại để đồng bộ.', 'warn'); return; }
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.add('selected');
          setTimeout(() => card.classList.remove('selected'), 1600);
        }
      });
    });
  }

  function renderEntryContainer(container, list) {
    if (!container) return;
    if (!list.length) {
      container.innerHTML = '<div class="cookie-empty">Chưa lưu tài khoản/link nào.</div>';
      return;
    }
    container.innerHTML = list.map(entryRowHtml).join('');
    bindEntryActions(container);
  }

  function renderEntryLists() {
    const list = filteredEntries();
    renderEntryContainer($('#cmEntryList'), list);
    renderEntryContainer($('#cmAccountList'), allEntries());
    const total = allEntries().length;
    const devices = [...sessions.values()].flatMap((session) => session.devices || []).length + vsLinks.length;
    for (const [id, value] of [['#cmAccountsCount', total], ['#cmDevicesCount', devices], ['#savedCount', total]]) {
      const el = $(id);
      if (el) el.textContent = String(value);
    }
  }

  async function removeEntry(entry) {
    const ok = await confirmAction({
      title: 'Xoá khỏi Cloud Manager',
      text: `Xoá "${entry.name}" khỏi trình duyệt này?`,
      ok: 'Xoá',
    });
    if (!ok) return;
    if (entry.kind === 'ug') {
      for (const k of [...frames.keys()]) {
        if (cardMeta.get(k)?.cookieId === entry.id) stopPlayer(k);
      }
      cookies = cookies.filter((item) => item.id !== entry.id);
      sessions.delete(entry.id);
      if (activeCookieFilter === entry.id) activeCookieFilter = null;
      saveCookies();
      renderCookieList();
      renderTrialList();
      renderAlerts();
      await loadAll({ force: true });
    } else if (entry.kind === 'account') {
      accounts = accounts.filter((item) => item.id !== entry.id);
      saveAccounts();
    } else {
      stopVsPlayer(vsKey(entry.id));
      vsLinks = vsLinks.filter((item) => item.id !== entry.id);
      saveVsLinks();
      renderVsList();
      rebuildGrid();
    }
    renderEntryLists();
    toast('Đã xoá khỏi Cloud Manager.', 'ok');
  }

  function editEntry(entry) {
    if (entry.kind === 'ug') {
      const cookie = cookies.find((item) => item.id === entry.id);
      if (cookie) openCookieModal({ tab: 'add', cookie });
      return;
    }
    if (entry.kind === 'account') {
      const text = entry.copyText || [entry.account, entry.password].filter(Boolean).join('|');
      if (typeof copyText === 'function') {
        Promise.resolve(copyText(text)).then(() => toast('Đã sao chép account.', 'ok'))
          .catch(() => toast('Không sao chép được. Mở lại danh sách để copy thủ công.', 'warn'));
      } else {
        toast(`Account: ${text}`, 'info');
      }
      return;
    }
    const link = vsLinks.find((item) => item.id === entry.id);
    if (!link) return;
    vsEditId = link.id;
    $('#vsphoneName').value = link.name;
    $('#vsphoneUrl').value = link.url;
    $('#vsphoneError').textContent = '';
    renderVsList();
    openModal('vsphoneModal');
  }

  function setEntryFilter(filter) {
    entryFilter = ['all', 'ug', 'link'].includes(filter) ? filter : 'all';
    $$('#cmEntryTabs [data-entry-filter]').forEach((button) => {
      const active = button.dataset.entryFilter === entryFilter;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    renderEntryLists();
  }

  function setCmTab(name) {
    const next = name === 'accounts' ? 'accounts' : 'devices';
    $$('#cmMainTabs [data-cm-tab]').forEach((button) => {
      const active = button.dataset.cmTab === next;
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', active ? 'page' : 'false');
    });
    $$('[data-cm-panel]').forEach((panel) => panel.classList.toggle('hidden', panel.dataset.cmPanel !== next));
    if (next === 'accounts') renderEntryLists();
  }

  /* ============================== mua account / máy ============================== */

  function setBuyTab(tab) {
    const next = tab === 'device' ? 'device' : 'account';
    $$('#cmBuyModal [data-cm-buy-tab]').forEach((button) => {
      const active = button.dataset.cmBuyTab === next;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('#cmBuyAccountPane').classList.toggle('hidden', next !== 'account');
    $('#cmBuyDevicePane').classList.toggle('hidden', next !== 'device');
  }

  function openBuyModal(tab = 'account') {
    setBuyTab(tab);
    openModal('cmBuyModal');
  }

  /** UGPhone: cần server + Local Storage, không có link share. */
  function syncCmBuyCloudMode() {
    const provider = String($('#cmBuyCloudProvider')?.value || '').split('|')[0];
    const isUg = provider === 'UG';
    $('#cmBuyCloudServerWrap')?.classList.toggle('hidden', !isUg);
    $('#cmBuyCloudShareWrap')?.classList.toggle('hidden', isUg);
  }

  function resultBox(el, html, kind = '') {
    if (!el) return;
    el.className = `result-box${kind ? ` ${kind}` : ''}`;
    el.innerHTML = html;
    el.classList.remove('hidden');
  }

  async function buyAccountFromManager() {
    const button = $('#cmBuyAccountSubmit');
    const box = $('#cmBuyAccountResult');
    const [source, provider] = String($('#cmBuyProvider').value || '').split(':');
    if (!provider) return;
    button.disabled = true;
    try {
      const data = source === 'autobuy'
        ? await api('/api/device/autobuy', { provider })
        : await api('/api/device/meows', { provider });
      const entry = CloudManagerUtils.accountEntry({
        provider: data.provider || provider,
        account: data.account,
        password: data.password,
        copyText: data.copyText,
      });
      if (entry) { accounts.push(entry); saveAccounts(); renderEntryLists(); }
      resultBox(box, `<div><b>${esc(data.provider || provider)}</b> · còn ${esc(num(data.newBalance))} xu</div>
        ${data.account ? `<div>Tài khoản: <code>${esc(data.account)}</code></div>` : ''}
        ${data.password ? `<div>Mật khẩu: <code>${esc(data.password)}</code></div>` : ''}
        ${data.copyText ? `<div class="accounts-box">${esc(data.copyText)}</div>` : ''}
        <div>${esc(entry ? 'Đã lưu vào danh sách tài khoản.' : 'Không lưu được vào danh sách (thiếu dữ liệu).')}</div>`);
      await refreshCloudConfig();
    } catch (error) {
      resultBox(box, esc(error.message), 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function buyDeviceFromManager() {
    const button = $('#cmBuyCloudSubmit');
    const box = $('#cmBuyCloudResult');
    const [provider, backend] = String($('#cmBuyCloudProvider').value || '').split('|');
    const inputData = $('#cmBuyCloudInput').value;
    if (!provider) return;
    if (!inputData.trim()) { resultBox(box, 'Nhập dữ liệu mua trước.', 'error'); return; }
    const share = provider !== 'UG' && !!$('#cmBuyCloudShare')?.checked;
    button.disabled = true;
    try {
      const data = await api('/api/device/buycloud', {
        provider,
        backend,
        server: $('#cmBuyCloudServer')?.value || '',
        inputData,
        share,
        shareHours: 12,
      });
      let html = `<div>${esc(data.message || 'Mua thành công.')} (-${esc(num(data.cost))} xu, còn ${esc(num(data.newBalance))})</div>`;
      if (data.share && !data.share.skipped) {
        if (data.share.ok && data.share.link) {
          const entry = CloudManagerUtils.shareLinkEntry({
            provider: data.share.provider || provider,
            account: inputData,
            url: data.share.link,
            shareHours: data.share.shareHours || 12,
          });
          vsLinks = CloudManagerUtils.appendShareLink(vsLinks, entry);
          saveVsLinks();
          renderVsList();
          rebuildGrid();
          html += `<div>Link share: <a href="${esc(data.share.link)}" target="_blank" rel="noopener">${esc(data.share.link)}</a></div><div>Đã lưu vào Cloud Manager.</div>`;
        } else {
          html += `<div class="warn-line">Máy đã mua thành công nhưng chưa lấy được link share: ${esc(data.share.message || 'lỗi không rõ')}</div>`;
        }
      }
      resultBox(box, html);
      renderEntryLists();
    } catch (error) {
      resultBox(box, esc(error.message), 'error');
    } finally {
      button.disabled = false;
    }
  }

  /** Làm mới số dư/cấu hình liên quan sau khi mua (nếu app.js đã nạp). */
  async function refreshCloudConfig() {
    try {
      const response = await fetch('/api/me', { credentials: 'same-origin' });
      if (!response.ok) return;
      const data = await response.json();
      const balance = document.querySelector('#top-balance');
      const coins = data && data.user ? data.user.balance : null;
      if (balance && coins != null) balance.textContent = num(coins);
    } catch { /* không bắt buộc */ }
  }

  function syncCards() {
    for (const card of $$('.device-card[data-key]', grid)) {
      const k = card.dataset.key;
      const cookieId = card.dataset.cookie;
      const sid = card.dataset.sid;
      const device = sessions.get(cookieId)?.devices?.find((item) => item.service_id === sid);
      if (!device) continue;
      const meta = cardMeta.get(k);
      if (meta) meta.device = device;

      const online = isOnline(device);
      card.dataset.online = online ? '1' : '0';
      card.classList.toggle('offline', !online);
      card.dataset.search = [device.alias_name, device.device_id, meta?.cookieName, device.config_name, device.network_name]
        .filter(Boolean).join(' ').toLowerCase();

      const chip = card.querySelector('.status-chip');
      if (chip) {
        chip.classList.toggle('offline', !online);
        chip.innerHTML = `<i class="dot"></i>${online ? 'Online' : 'Offline'}`;
      }

      const img = card.querySelector('.snapshot');
      if (img && !frames.has(k)) paintSnapshot(card, img, device);
      ttlState.set(k, { ttl: remainingOf(device), at: Date.now() });
    }
    tickRemaining();
    updateKpis();
    updateFooter();
  }

  function paintSnapshot(card, img, device) {
    const src = snapshotUrl(device);
    if (!src) return;
    img.style.display = '';
    card.querySelector('.screen-empty')?.remove();
    if (img.getAttribute('src') !== src) img.src = src;
  }

  function applySort() {
    const mode = $('#sortSelect').value;
    const cards = $$('.device-card[data-key]', grid);
    if (!cards.length) return;

    const list = cards.map((card, index) => {
      const vs = card.dataset.provider === 'vsphone'
        ? vsLinks.find((item) => item.id === card.dataset.vsId)
        : null;
      const device = vs ? null : sessions.get(card.dataset.cookie)?.devices?.find((item) => item.service_id === card.dataset.sid);
      return {
        card,
        index,
        name: String(vs?.name || device?.alias_name || device?.device_id || '').toLowerCase(),
        online: vs || isOnline(device) ? 0 : 1,
        remaining: vs ? 0 : (ttlState.get(card.dataset.key)?.ttl || remainingOf(device)),
      };
    });

    list.sort((a, b) => {
      if (mode === 'name') return a.name.localeCompare(b.name, 'vi');
      if (mode === 'expiry') {
        const ar = a.remaining > 0 ? a.remaining : Number.MAX_SAFE_INTEGER;
        const br = b.remaining > 0 ? b.remaining : Number.MAX_SAFE_INTEGER;
        return ar - br;
      }
      if (mode === 'online') return a.online - b.online || a.index - b.index;
      return a.index - b.index;
    });

    list.forEach((entry, index) => { entry.card.style.order = String(index); });
  }

  function applyFilters() {
    const query = $('#search').value.trim().toLowerCase();
    const filter = $('#filterTabs .filter-tab.active')?.dataset.filter || 'all';

    const allDevices = [...sessions.values()].flatMap((session) => session.devices || []);
    const scopedEntries = [];
    for (const [cookieId, session] of sessions) {
      if (activeCookieFilter && cookieId !== activeCookieFilter) continue;
      for (const device of session.devices || []) scopedEntries.push({ cookieId, device });
    }

    const vsCount = activeCookieFilter ? 0 : vsLinks.length;
    const counts = {
      all: scopedEntries.length + vsCount,
      online: scopedEntries.filter(({ device }) => isOnline(device)).length + vsCount,
      offline: scopedEntries.filter(({ device }) => !isOnline(device)).length,
      expiring: scopedEntries.filter(({ cookieId, device }) => {
        const ms = ttlState.get(key(cookieId, device.service_id))?.ttl ?? remainingOf(device);
        return ms > 0 && ms < 60 * 60 * 1000;
      }).length,
    };
    for (const [name, value] of Object.entries(counts)) {
      const el = $(`[data-count="${name}"]`);
      if (el) el.textContent = String(value);
    }

    let visible = 0;
    for (const card of $$('.device-card[data-key]', grid)) {
      const isVs = card.dataset.provider === 'vsphone';
      const device = isVs ? null : sessions.get(card.dataset.cookie)?.devices?.find((item) => item.service_id === card.dataset.sid);
      const k = card.dataset.key;
      const ms = isVs ? 0 : (ttlState.get(k)?.ttl ?? remainingOf(device));
      const expiring = !isVs && ms > 0 && ms < 60 * 60 * 1000;

      let show = !query || card.dataset.search.includes(query);
      if (show && activeCookieFilter) show = isVs ? false : card.dataset.cookie === activeCookieFilter;
      if (show && filter === 'online') show = isVs || isOnline(device);
      if (show && filter === 'offline') show = !isVs && !isOnline(device);
      if (show && filter === 'expiring') show = expiring;

      card.classList.toggle('is-hidden', !show);
      if (!show && selectedKeys.delete(k)) {
        card.classList.remove('selected');
        const select = card.querySelector('[data-select]');
        if (select) select.checked = false;
      }
      if (show) visible += 1;
    }

    grid.style.display = 'grid';
    updateEmptyState(visible, allDevices.length + vsLinks.length, Boolean(query), filter);
    updateCookieFilterBar();
    updateSelectionUI();
  }

  function updateEmptyState(visible, totalDevices, hasQuery, filter) {
    if (visible > 0) { empty.classList.add('hidden'); return; }

    const title = $('#emptyTitle');
    const text = $('#emptyText');
    const iconEl = $('#emptyIcon');
    const clear = $('#emptyClearBtn');
    const trial = $('#emptyTrialBtn');

    empty.classList.remove('hidden');
    trial.classList.toggle('hidden', !cookies.length);

    if (!cookies.length && !vsLinks.length) {
      iconEl.innerHTML = icon('i-cookie', 36);
      title.textContent = 'Chưa có máy';
      text.textContent = 'Dán cookie UGPhone hoặc thêm link VSPhone để máy xuất hiện ngay trong lưới. Không cần mở trang điều khiển riêng, không có sidebar tài khoản.';
      clear.classList.add('hidden');
      return;
    }

    if (!totalDevices) {
      iconEl.innerHTML = icon('i-smartphone', 36);
      title.textContent = 'Chưa có máy ảo';
      text.textContent = 'Cookie đã lưu nhưng tài khoản chưa có máy. Chạy auto trial để nhận máy mới, hoặc kiểm tra lại cookie.';
      clear.classList.add('hidden');
      return;
    }

    iconEl.innerHTML = icon('i-search', 36);
    title.textContent = 'Không có máy phù hợp';
    text.textContent = hasQuery || filter !== 'all' || activeCookieFilter
      ? 'Thử từ khóa khác, bỏ lọc cookie hoặc chuyển sang tab Tất cả.'
      : 'Danh sách máy đang trống.';
    clear.classList.remove('hidden');
  }

  function updateCookieFilterBar() {
    const bar = $('#cookieFilterBar');
    if (!activeCookieFilter) { bar.classList.add('hidden'); return; }
    const cookie = cookies.find((item) => item.id === activeCookieFilter);
    if (!cookie) { activeCookieFilter = null; bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    $('#cookieFilterName').textContent = cookie.name;
  }

  function updateKpis() {
    const devices = [...sessions.values()].flatMap((session) => session.devices || []);
    const total = devices.length + vsLinks.length;
    const online = devices.filter(isOnline).length + vsLinks.length;
    const soon = devices.filter((device) => {
      const ms = remainingOf(device);
      return ms > 0 && ms < 60 * 60 * 1000;
    }).length;

    $('#kpiDevices').textContent = String(total);
    $('#kpiOnline').textContent = String(online);
    $('#kpiStream').textContent = String(frames.size + vsFrames.size);
    $('#kpiSoon').textContent = String(soon);
    $('#cookieCount').textContent = String(cookies.length);
    $('#cloudPhoneCount').textContent = String(total);
  }

  function updateSelectionUI() {
    const visibleCards = $$('.device-card[data-key]', grid)
      .filter((card) => !card.classList.contains('is-hidden') && card.dataset.provider !== 'vsphone');
    const selectedVisible = visibleCards.filter((card) => selectedKeys.has(card.dataset.key)).length;
    const selectAll = $('#selectAllBtn');
    const share = $('#shareSelectedBtn');
    if (selectAll) {
      const allSelected = visibleCards.length > 0 && selectedVisible === visibleCards.length;
      selectAll.setAttribute('aria-pressed', String(allSelected));
      selectAll.querySelector('span').textContent = allSelected ? 'Bỏ chọn' : 'Chọn tất cả';
      selectAll.disabled = visibleCards.length === 0;
    }
    if (share) share.disabled = selectedKeys.size === 0;
    $('#selectedCount').textContent = String(selectedKeys.size);
  }

  function gridColumnLimit() {
    return gridMedia && gridMedia.matches ? 8 : 15;
  }

  function effectiveGridCols() {
    const raw = Math.round(Number(prefs.gridCols) || 0);
    if (raw <= 0) return 0;
    return Math.min(gridColumnLimit(), Math.max(1, raw));
  }

  function applyGridCols() {
    const limit = gridColumnLimit();
    const cols = effectiveGridCols();
    const select = $('#gridColsSelect');

    if (select && select.dataset.limit !== String(limit)) {
      const options = ['<option value="0">Lưới tự động</option>'];
      for (let n = 1; n <= limit; n += 1) options.push(`<option value="${n}">${n} × ${n}</option>`);
      select.innerHTML = options.join('');
      select.dataset.limit = String(limit);
    }
    if (select) select.value = String(cols);

    if (cols > 0) {
      grid.dataset.cols = String(cols);
      grid.style.setProperty('--cm-grid-cols', String(cols));
    } else {
      delete grid.dataset.cols;
      grid.style.removeProperty('--cm-grid-cols');
    }
    if (cols >= 6) grid.dataset.density = 'compact';
    else delete grid.dataset.density;
  }

  function setViewMode(mode, { save = true } = {}) {
    viewMode = mode === 'list' ? 'list' : 'grid';
    if (save) { prefs.viewMode = viewMode; savePrefs(); }
    grid.classList.toggle('list-mode', viewMode === 'list');
    grid.style.display = 'grid';
    const button = $('#viewModeBtn');
    button.setAttribute('aria-pressed', String(viewMode === 'list'));
    button.querySelector('span').textContent = `View mode: ${viewMode === 'list' ? 'Danh sách' : 'Lưới'}`;
    button.querySelector('use').setAttribute('href', `/cloud-manager/icons.svg#${viewMode === 'list' ? 'i-layers' : 'i-grid'}`);
  }

  function updateFooter() {
    const devices = [...sessions.values()].flatMap((session) => session.devices || []);
    const total = devices.length + vsLinks.length;
    const online = devices.filter(isOnline).length + vsLinks.length;
    $('#footerStats').textContent = `${total} máy · ${online} online · ${frames.size + vsFrames.size} stream`;
  }

  function tickRemaining() {
    const now = Date.now();
    for (const card of $$('.device-card[data-key]', grid)) {
      const state = ttlState.get(card.dataset.key);
      if (!state) continue;
      const ms = state.ttl > 0 ? Math.max(0, state.ttl - (now - state.at)) : 0;
      const text = formatRemaining(ms);
      const cls = remainingClass(ms);
      for (const el of card.querySelectorAll('[data-time]')) {
        if (el.textContent !== text) el.textContent = text;
        el.classList.remove('low', 'crit');
        if (cls) el.classList.add(cls);
      }
    }
    tickCount += 1;
    if (tickCount % 15 === 0) updateKpis();
  }

  function refreshSnapshots() {
    if (document.hidden) return;
    for (const card of $$('.device-card[data-key]', grid)) {
      const k = card.dataset.key;
      if (frames.has(k)) continue;
      const device = sessions.get(card.dataset.cookie)?.devices?.find((item) => item.service_id === card.dataset.sid);
      const img = card.querySelector('.snapshot');
      if (device && img) paintSnapshot(card, img, device);
    }
  }

  /* ============================== alerts ============================== */

  function renderAlerts() {
    const box = $('#alerts');
    const rows = cookies
      .map((cookie) => {
        const session = sessions.get(cookie.id) || {};
        return { cookie, error: session.error, hint: session.hint || '' };
      })
      .filter((row) => row.error);

    if (!rows.length) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }

    box.classList.remove('hidden');
    box.innerHTML = rows.map(({ cookie, error, hint }) => `
      <div class="alert">
        ${icon('i-alert', 17)}
        <div class="alert-body">
          <b>${esc(cookie.name)}</b>
          <span>${esc(error)}</span>
          ${hint ? `<span class="alert-hint">${esc(hint)}</span>` : ''}
        </div>
        <div class="alert-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-retry-cookie="${esc(cookie.id)}">Thử lại</button>
          <button class="btn btn-ghost btn-sm" type="button" data-fix-cookie="${esc(cookie.id)}">Sửa cookie</button>
        </div>
      </div>`).join('');

    box.querySelectorAll('[data-retry-cookie]').forEach((button) => {
      button.addEventListener('click', async () => {
        button.disabled = true;
        const cookie = cookies.find((item) => item.id === button.dataset.retryCookie);
        if (cookie) {
          await loadCookieEntry(cookie);
          saveCookies();
          const signature = gridSignature();
          if (signature !== lastGridSignature) rebuildGrid();
          else syncCards();
          renderAlerts();
          renderCookieList();
          applyFilters();
        }
        button.disabled = false;
      });
    });
    box.querySelectorAll('[data-fix-cookie]').forEach((button) => {
      button.addEventListener('click', () => {
        const cookie = cookies.find((item) => item.id === button.dataset.fixCookie);
        if (cookie) openCookieModal({ tab: 'add', cookie });
      });
    });
  }

  /* ============================== cookie modal ============================== */

  /**
   * Danh sách ĐÃ LƯU thống nhất (cookie UGPhone + link VSPhone/share + account).
   * Dùng chung cho modal "Đã lưu" và sidebar Cloud Manager.
   */
  function renderCookieList() {
    const list = $('#cookieList');
    const entries = allEntries();
    $('#cookieCount').textContent = String(cookies.length);
    const saved = $('#savedCount');
    if (saved) saved.textContent = String(entries.length);

    if (!entries.length) {
      list.innerHTML = '<div class="cookie-empty">Chưa lưu tài khoản nào. Thêm cookie UGPhone hoặc link VSPhone.</div>';
      renderEntryLists();
      return;
    }

    list.innerHTML = entries.map(entryRowHtml).join('');
    bindEntryActions(list);
    renderEntryLists();
  }

  function switchCookieTab(tab) {
    $$('#view-cloud-manager [data-cookie-tab]').forEach((button) => {
      const active = button.dataset.cookieTab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('#cookieAddPane').classList.toggle('hidden', tab !== 'add');
    $('#cookieListPane').classList.toggle('hidden', tab !== 'list');
    if (tab === 'list') renderCookieList();
  }

  function openCookieModal({ tab = 'add', cookie = null } = {}) {
    editingId = cookie?.id || null;
    $('#cookieModalTitle').textContent = cookie ? 'Sửa cookie' : 'Cookie UGPhone';
    $('#cookieModalSub').textContent = cookie
      ? 'Cập nhật cookie rồi lưu để tải lại máy của tài khoản này.'
      : 'Dán Local Storage hoặc chuỗi cookie. Máy sẽ hiện ngay trong lưới sau khi lưu.';
    $('#cookieName').value = cookie?.name || '';
    $('#cookieValue').value = cookie
      ? (typeof cookie.value === 'string' ? cookie.value : JSON.stringify(cookie.value, null, 2))
      : '';
    $('#cookieError').textContent = '';
    switchCookieTab(tab);
    openModal('cookieModal');
    setTimeout(() => {
      if (tab === 'add') $('#cookieName').focus();
    }, 60);
  }

  /* ============================== trial ============================== */

  function eligibleCookies({ respectCooldown = false } = {}) {
    const now = Date.now();
    return cookies.filter((cookie) => {
      const devices = sessions.get(cookie.id)?.devices || [];
      if (devices.length) return false;
      if (!hasUgCookie(cookie)) return false;
      // Lỗi tải danh sách máy (proxy/phiên Meows/cookie hết hạn): mua trial không sửa được.
      if (cookie.loadFailed) return false;
      // Đã mua nhưng chưa thấy máy: không mua lại cho cùng tài khoản.
      if (cookie.pendingAt && now - cookie.pendingAt < PENDING_COOLDOWN) return false;
      if (respectCooldown && cookie.trialAt && now - cookie.trialAt < TRIAL_COOLDOWN) return false;
      return true;
    });
  }

  function renderTrialList() {
    const list = $('#trialList');
    if (!cookies.length) {
      list.innerHTML = '<div class="cookie-empty">Chưa có cookie UGPhone. Thêm cookie trước khi mua trial.</div>';
    } else {
      const now = Date.now();
      list.innerHTML = cookies.map((cookie) => {
        const session = sessions.get(cookie.id);
        const devices = session?.devices || [];
        const online = devices.filter(isOnline).length;
        const initial = String(cookie.name || '?').trim().charAt(0).toUpperCase() || '?';
        let stateClass = '';
        let stateLabel = 'Chưa có máy';
        let detail = devices.length
          ? `${online}/${devices.length} online`
          : (hasUgCookie(cookie) ? 'Chưa có máy · mua trial' : 'Chưa có cookie UGPhone');

        if (devices.length) {
          stateClass = 'ok';
          stateLabel = `${devices.length} máy`;
        } else if (cookie.pendingAt && now - cookie.pendingAt < PENDING_COOLDOWN) {
          stateClass = 'wait';
          stateLabel = 'Chờ máy';
          const order = cookie.pendingOrder ? ` · đơn #${cookie.pendingOrder}` : '';
          const tries = cookie.pendingTries ? ` · đã kiểm tra ${cookie.pendingTries} lần` : '';
          detail = (cookie.trialError || 'Đã mua tài khoản, đang chờ máy xuất hiện…') + order + tries;
        } else if (cookie.trialError) {
          stateClass = 'err';
          stateLabel = 'Lỗi';
          detail = cookie.trialError;
        } else if (cookie.trialAt && now - cookie.trialAt < TRIAL_COOLDOWN) {
          stateClass = 'wait';
          stateLabel = 'Vừa thử';
          detail = `Thử lúc ${new Date(cookie.trialAt).toLocaleTimeString('vi-VN', { hour12: false })}`;
        }

        return `<div class="trial-row" data-id="${esc(cookie.id)}">
          <span class="cookie-avatar">${esc(initial)}</span>
          <div class="trial-info">
            <b>${esc(cookie.name)}</b>
            <small title="${esc(detail)}">${esc(detail)}</small>
          </div>
          <span class="trial-state ${stateClass}">${esc(stateLabel)}</span>
          <button class="btn btn-soft btn-sm" type="button" data-trial-one="${esc(cookie.id)}" ${devices.length || trialRunning || !hasUgCookie(cookie) ? 'disabled' : ''}>
            ${icon('i-gift', 13)} Mua
          </button>
        </div>`;
      }).join('');
    }

    list.querySelectorAll('[data-trial-one]').forEach((button) => {
      button.addEventListener('click', () => {
        const cookie = cookies.find((item) => item.id === button.dataset.trialOne);
        if (cookie) runTrialFor([cookie]);
      });
    });

    const last = cookies.reduce((max, cookie) => Math.max(max, cookie.trialAt || 0), 0);
    $('#trialNote').textContent = last
      ? `Lần thử gần nhất: ${new Date(last).toLocaleString('vi-VN')}`
      : 'Chưa chạy lần nào.';

    renderTrialLog();
    updateTrialButtons();
  }

  function addTrialLog(text) {
    const time = new Date().toLocaleTimeString('vi-VN', { hour12: false });
    trialLogLines.push(`[${time}] ${text}`);
    if (trialLogLines.length > 80) trialLogLines = trialLogLines.slice(-80);
    renderTrialLog();
  }

  function renderTrialLog() {
    const box = $('#trialLog');
    if (!box) return;
    if (!trialLogLines.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.textContent = trialLogLines.join('\n');
    box.scrollTop = box.scrollHeight;
  }

  function updateTrialButtons() {
    const run = $('#runTrialBtn');
    if (run) {
      run.disabled = trialRunning;
      run.innerHTML = trialRunning
        ? `<span class="spinner" style="width:14px;height:14px;border-width:2px"></span> Đang chạy…`
        : `${icon('i-gift', 16)} Chạy ngay`;
    }
    $$('[data-trial-one]').forEach((button) => {
      const cookie = cookies.find((item) => item.id === button.dataset.trialOne);
      const hasDevices = (sessions.get(cookie?.id)?.devices || []).length > 0;
      const pending = cookie?.pendingAt && Date.now() - cookie.pendingAt < PENDING_COOLDOWN;
      button.disabled = trialRunning || hasDevices || pending || !hasUgCookie(cookie);
    });
  }

  /* --- đơn đang chờ máy: kiểm tra lại có backoff, giữ qua reload --- */

  function clearPendingTrial(cookie) {
    cookie.pendingAt = 0;
    cookie.pendingOrder = '';
    cookie.pendingNextAt = 0;
    cookie.pendingTries = 0;
    const timer = pendingTimers.get(cookie.id);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(cookie.id);
    }
  }

  function schedulePendingCheck(cookie, delay) {
    if (pendingTimers.has(cookie.id)) return;
    const wait = Math.min(PENDING_RECHECK_MAX, Math.max(PENDING_RECHECK_MIN, Number(delay) || 15000));
    cookie.pendingNextAt = Date.now() + wait;
    const timer = setTimeout(() => {
      pendingTimers.delete(cookie.id);
      checkPendingTrial(cookie.id);
    }, wait);
    pendingTimers.set(cookie.id, timer);
  }

  /** Vẽ lại lưới sau khi session của một cookie đổi (máy mới xuất hiện). */
  function renderDeviceState() {
    renderTrialList();
    renderCookieList();
    renderAlerts();
    updateKpis();
    const signature = gridSignature();
    if (signature !== lastGridSignature) rebuildGrid();
    else syncCards();
    applyFilters();
    tickRemaining();
  }

  async function checkPendingTrial(cookieId) {
    const cookie = cookies.find((item) => item.id === cookieId);
    if (!cookie || !cookie.pendingAt) return;
    if ((sessions.get(cookie.id)?.devices || []).length) {
      clearPendingTrial(cookie);
      saveCookies();
      return;
    }
    // Chờ quá lâu: dừng để không poll mãi (server cũng tự hết hạn đơn chờ).
    if (Date.now() - cookie.pendingAt > PENDING_COOLDOWN + 10 * 60 * 1000) {
      cookie.trialError = `Đơn trial${cookie.pendingOrder ? ` #${cookie.pendingOrder}` : ''} chưa có máy sau 30 phút. Kiểm tra tài khoản UGPhone rồi thử lại.`;
      clearPendingTrial(cookie);
      saveCookies();
      renderTrialList();
      return;
    }

    try {
      const response = await api('/cloud-manager/api/trial/status', {
        cookie: cookie.value,
        orderId: cookie.pendingOrder,
        pendingAt: cookie.pendingAt,
        pendingTries: cookie.pendingTries,
        clientId: cookie.id,
      });
      if (response.ok && Array.isArray(response.devices) && response.devices.length) {
        sessions.set(cookie.id, { devices: response.devices, error: null, loadedAt: Date.now() });
        cookie.deviceCount = response.devices.length;
        cookie.trialError = '';
        for (const device of response.devices) {
          ttlState.set(key(cookie.id, device.service_id), { ttl: remainingOf(device), at: Date.now() });
        }
        clearPendingTrial(cookie);
        saveCookies();
        addTrialLog(`OK ${cookie.name}: ${response.devices.length} máy${response.orderId ? ` (đơn ${response.orderId})` : ''}`);
        toast(`Đã có máy cho ${cookie.name}.`, 'ok');
        renderDeviceState();
        return;
      }
      if (response.pending) {
        cookie.pendingOrder = response.orderId || cookie.pendingOrder;
        cookie.pendingTries = Number(response.attempts) || cookie.pendingTries;
        cookie.trialError = response.message || cookie.trialError;
        schedulePendingCheck(cookie, response.nextCheckInMs);
        saveCookies();
        renderTrialList();
        return;
      }
      // Hết hạn hoặc lỗi dứt điểm: dừng chờ để người dùng mua lại.
      cookie.trialError = response.error || 'Không kiểm tra được đơn trial.';
      clearPendingTrial(cookie);
      saveCookies();
      renderTrialList();
      renderCookieList();
    } catch (error) {
      cookie.trialError = `Không kiểm tra được đơn trial: ${error.message}`;
      schedulePendingCheck(cookie, 30000);
      saveCookies();
      renderTrialList();
    }
  }

  async function runTrialFor(targets = []) {
    if (trialRunning) return;
    if (!appConfig.meows) {
      toast('Server chưa lưu cookie Meows để mua trial (quản lý máy vẫn gọi trực tiếp UGPhone).', 'error');
      openModal('trialModal');
      return;
    }

    const list = targets.filter((cookie) =>
      !(sessions.get(cookie.id)?.devices || []).length && hasUgCookie(cookie));
    if (!list.length) {
      toast(cookies.length
        ? 'Không có tài khoản nào cần mua trial (đã có máy, đang chờ máy hoặc thiếu cookie).'
        : 'Thêm cookie UGPhone trước khi mua trial.', 'info');
      return;
    }

    trialRunning = true;
    renderTrialList();
    addTrialLog(`Bắt đầu mua trial cho ${list.length} tài khoản.`);

    let success = 0;
    let pendingCount = 0;
    for (const cookie of list) {
      cookie.trialAt = Date.now();
      cookie.trialError = '';
      saveCookies();
      renderTrialList();
      addTrialLog(`> ${cookie.name}: đang gửi…`);
      // Chụp cookie lúc gửi: nếu người dùng sửa/xoá dòng trong lúc chờ thì bỏ
      // response, tránh gán máy của account cũ vào cookie mới.
      const sentValue = CloudManagerUtils.cookieFingerprint(cookie.value);
      const sentId = cookie.id;

      try {
        const response = await api('/cloud-manager/api/trial', {
          clientId: cookie.id,
          cookie: cookie.value,
          region: prefs.trialRegion,
        });
        const current = cookies.find((item) => item.id === sentId);
        if (!current || !CloudManagerUtils.isFreshResponse(sentValue, current.value)) {
          addTrialLog(`BỎ ${cookie.name}: cookie đã đổi trong lúc mua, không áp kết quả cũ.`);
          continue;
        }
        const devices = Array.isArray(response.devices) ? response.devices : [];
        // Chỉ báo thành công khi THẬT SỰ có máy: Meows chỉ xác nhận đơn.
        if (response.ok && devices.length) {
          sessions.set(cookie.id, { devices, error: null, loadedAt: Date.now() });
          cookie.deviceCount = devices.length;
          cookie.trialError = '';
          for (const device of devices) {
            ttlState.set(key(cookie.id, device.service_id), { ttl: remainingOf(device), at: Date.now() });
          }
          clearPendingTrial(cookie);
          success += 1;
          addTrialLog(`OK ${cookie.name}: ${devices.length} máy${response.orderId ? ` (đơn ${response.orderId})` : ''}`);
        } else if (response.pending) {
          // Meows chỉ xác nhận đơn, máy có thể chưa sẵn sàng: hiện Chờ máy kèm
          // orderId, không mua lại cho cùng dòng, và tự kiểm tra lại có backoff.
          pendingCount += 1;
          cookie.pendingAt = Date.now();
          cookie.pendingOrder = response.orderId || cookie.pendingOrder || '';
          cookie.pendingTries = Number(response.attempts) || 0;
          cookie.trialError = response.message || response.error || 'Đã mua tài khoản, đang chờ máy xuất hiện…';
          schedulePendingCheck(cookie, response.nextCheckInMs);
          addTrialLog(`CHO ${cookie.name}: đơn${response.orderId ? ` #${response.orderId}` : ''} chưa có máy, sẽ kiểm tra lại.`);
        } else {
          cookie.trialError = response.error || 'Không mua được trial.';
          addTrialLog(`LOI ${cookie.name}: ${cookie.trialError}`);
        }
      } catch (error) {
        cookie.trialError = error.message;
        addTrialLog(`LOI ${cookie.name}: ${error.message}`);
      }

      saveCookies();
      renderTrialList();
      renderCookieList();
    }

    trialRunning = false;
    renderTrialList();
    const signature = gridSignature();
    if (signature !== lastGridSignature) rebuildGrid();
    else syncCards();
    applyFilters();
    toast(
      success ? `Đã mua trial cho ${success}/${list.length} tài khoản.`
        : pendingCount ? `Đang chờ máy cho ${pendingCount} tài khoản (xem đơn trong mục Trial).`
          : 'Chưa mua được trial nào.',
      success ? 'ok' : pendingCount ? 'info' : 'warn',
    );
  }

  function setAutoTrial(enabled, { runNow = true } = {}) {
    prefs.autoTrial = !!enabled;
    savePrefs();
    const toggle = $('#autoTrialToggle');
    if (toggle) toggle.checked = prefs.autoTrial;
    $('#trialOnDot').classList.toggle('hidden', !prefs.autoTrial);

    if (autoTrialTimer) { clearInterval(autoTrialTimer); autoTrialTimer = null; }
    if (prefs.autoTrial) {
      const tick = () => {
        const targets = eligibleCookies({ respectCooldown: true });
        if (targets.length) runTrialFor(targets);
      };
      autoTrialTimer = setInterval(tick, AUTO_TRIAL_INTERVAL);
      if (runNow) tick();
    }
  }

  /* ============================== inline player ============================== */

  function destroyFrames() {
    destroyVsFrames();
    for (const [k, record] of frames) {
      try { record.frame.contentWindow?.postMessage({ __ugctl: true, type: 'stop' }, '*'); } catch { /* ignore */ }
      record.frame.remove();
      frames.delete(k);
    }
    updateKpis();
  }

  function setLiveLabel(card, live) {
    card.classList.toggle('live', live);
    const button = card.querySelector('.foot-btn[data-live]');
    if (button) {
      const label = button.querySelector('span');
      if (label) label.textContent = live ? 'Tắt' : 'Stream';
      const use = button.querySelector('use');
      if (use) use.setAttribute('href', live ? '/cloud-manager/icons.svg#i-stop' : '/cloud-manager/icons.svg#i-play');
    }
    const center = card.querySelector('.screen-play use');
    if (center) center.setAttribute('href', live ? '/cloud-manager/icons.svg#i-stop' : '/cloud-manager/icons.svg#i-play');
  }

  function fetchSession(cookie, sid, { force = false } = {}) {
    const k = key(cookie.id, sid);
    const cached = sessionCache.get(k);
    const now = Date.now();
    if (!force && cached?.promise) return cached.promise;
    if (!force && cached?.session && now - cached.at < 10000) return cached.session;

    const promise = withFetchSlot(async () => {
      const response = await api('/cloud-manager/api/session', { cookie: cookie.value, service_id: sid });
      if (!response.session) throw new Error(response.error || 'Không lấy được session.');
      return response.session;
    }).then((session) => {
      sessionCache.set(k, { session, at: Date.now() });
      return session;
    }).catch((error) => {
      sessionCache.delete(k);
      throw error;
    });

    sessionCache.set(k, { promise });
    return promise;
  }

  function startPlayer(card, cookie, device) {
    if (!card || !cookie || !device) return;
    const sid = device.service_id;
    const k = key(cookie.id, sid);
    const existing = frames.get(k);
    if (existing?.frame?.isConnected) return;

    const screen = card.querySelector('[data-screen]');
    if (!screen) return;
    const overlay = screen.querySelector('[data-overlay]');
    // Không có overlay thì không thể báo lỗi stream cho người dùng: dừng
    // thay vì ném TypeError và im lặng.
    if (!overlay) return;
    setLiveLabel(card, true);
    overlay.className = 'player-overlay';
    overlay.innerHTML = '<div class="spinner"></div><div class="player-msg">Đang cấp phiên…</div>';

    const frame = document.createElement('iframe');
    frame.className = 'player-frame';
    frame.src = '/cloud-manager/player.html';
    frame.title = `Player ${sid}`;
    frame.allow = 'autoplay; fullscreen';
    screen.appendChild(frame);

    const record = {
      frame,
      card,
      sid,
      cookieId: cookie.id,
      cookie: cookie.value,
      key: k,
      loaded: false,
      delivered: false,
      connected: false,
    };
    frames.set(k, record);
    updateKpis();
    updateFooter();

    const setOverlay = (html) => {
      overlay.className = html ? 'player-overlay' : 'player-overlay hidden';
      overlay.innerHTML = html || '';
    };

    const retry = () => {
      sessionCache.delete(k);
      stopPlayer(k);
      liveKeys.add(k);
      startPlayer(card, cookie, device);
    };

    const deliver = () => {
      if (!record.session || !record.loaded || record.delivered || !frame.isConnected) return;
      record.delivered = true;
      frame.contentWindow?.postMessage({ __ugctl: true, type: 'start', session: record.session }, '*');
      setOverlay('<div class="spinner"></div><div class="player-msg">Đang kết nối stream…</div>');
    };

    frame.addEventListener('load', () => { record.loaded = true; deliver(); });

    fetchSession(cookie, sid, { force: true }).then((session) => {
      if (!frame.isConnected) return;
      record.session = session;
      deliver();
    }).catch((error) => {
      if (!frame.isConnected) return;
      setOverlay(`<div>${icon('i-alert', 20)}</div><div class="player-msg">${esc(error.message)}</div><button class="btn btn-sm btn-soft" type="button" data-retry>Thử lại</button>`);
      overlay.querySelector('[data-retry]')?.addEventListener('click', retry);
    });
  }

  function stopPlayer(k) {
    const record = frames.get(k);
    liveKeys.delete(k);
    if (!record) {
      const meta = cardMeta.get(k);
      if (meta) setLiveLabel(meta.card, false);
      updateKpis();
      return;
    }
    try { record.frame.contentWindow?.postMessage({ __ugctl: true, type: 'stop' }, '*'); } catch { /* ignore */ }
    record.frame.remove();
    frames.delete(k);
    setLiveLabel(record.card, false);
    const overlay = record.card.querySelector('[data-overlay]');
    if (overlay) overlay.className = 'player-overlay hidden';

    const device = sessions.get(record.cookieId)?.devices?.find((item) => item.service_id === record.sid);
    const img = record.card.querySelector('.snapshot');
    if (img && device) paintSnapshot(record.card, img, device);
    updateKpis();
    updateFooter();
  }

  function toggleLive(meta) {
    if (frames.has(meta.key)) {
      stopPlayer(meta.key);
      return;
    }
    liveKeys.add(meta.key);
    const cookie = cookies.find((item) => item.id === meta.cookieId);
    if (cookie) startPlayer(meta.card, cookie, meta.device);
  }

  function playerRecordFor(source) {
    for (const record of frames.values()) {
      if (record.frame.contentWindow === source) return record;
    }
    return null;
  }

  function retryRecord(record) {
    sessionCache.delete(record.key);
    const cookie = cookies.find((item) => item.id === record.cookieId);
    const device = sessions.get(record.cookieId)?.devices?.find((item) => item.service_id === record.sid);
    stopPlayer(record.key);
    liveKeys.add(record.key);
    if (cookie && device) startPlayer(record.card, cookie, device);
    else showPlayerError(record, 'Máy không còn trong danh sách. Hãy tải lại danh sách máy.', false);
  }

  function showPlayerError(record, message, retryable = true) {
    const overlay = record.card.querySelector('[data-overlay]');
    if (!overlay) return;
    overlay.className = 'player-overlay';
    overlay.innerHTML = `<div>${icon('i-alert', 20)}</div><div class="player-msg">${esc(message)}</div>${retryable ? '<button class="btn btn-sm btn-soft" type="button" data-retry>Thử lại</button>' : ''}`;
    overlay.querySelector('[data-retry]')?.addEventListener('click', () => retryRecord(record));
  }

  /* ============================== fullscreen ============================== */

  async function shareFor(meta) {
    const cached = shareCache.get(meta.key);
    if (cached?.token && cached.expiresAt > Date.now()) return cached;
    if (cached?.promise) return cached.promise;

    const promise = api('/cloud-manager/api/share', {
      cookie: meta.cookie,
      service_id: meta.sid,
      device: publicDevice(meta.device),
    }).then((response) => {
      if (!response.ok || !response.token) throw new Error(response.error || 'Không tạo được link.');
      const result = { token: response.token, expiresAt: response.expiresAt || Date.now() + 12 * 3600e3 };
      shareCache.set(meta.key, result);
      return result;
    }).catch((error) => {
      shareCache.delete(meta.key);
      throw error;
    });

    shareCache.set(meta.key, { promise });
    return promise;
  }

  async function shareSelectedDevices() {
    const metas = [...selectedKeys].map((key) => cardMeta.get(key)).filter(Boolean);
    if (!metas.length) {
      toast('Chọn ít nhất một máy để tạo link chia sẻ.', 'warn');
      return;
    }

    const button = $('#shareSelectedBtn');
    button.disabled = true;
    try {
      const links = await Promise.all(metas.map(async (meta) => {
        const { token } = await shareFor(meta);
        return new URL(`/cloud-manager/ug?token=${encodeURIComponent(token)}`, window.location.origin).href;
      }));
      $('#shareLinksValue').value = links.join('\n');
      openModal('shareLinksModal');
      try {
        await navigator.clipboard.writeText(links.join('\n'));
        toast(`Đã tạo và sao chép ${links.length} link chia sẻ.`, 'ok');
      } catch {
        $('#shareLinksValue').focus();
        $('#shareLinksValue').select();
        toast(`Đã tạo ${links.length} link. Chọn nội dung để sao chép thủ công.`, 'info');
      }
    } catch (error) {
      toast(error.message || 'Không tạo được link chia sẻ.', 'error');
    } finally {
      updateSelectionUI();
    }
  }

  function openFullscreen(meta) {
    const win = window.open('', '_blank');
    if (!win) {
      toast('Trình duyệt chặn popup — cho phép popup để mở toàn màn hình.', 'warn');
      return;
    }
    try {
      win.document.write(`<!doctype html><meta charset="utf-8"><title>UGPhone</title><body style="margin:0;background:#050c14;color:#9fb6c6;font:13px Inter,system-ui;display:grid;place-items:center;height:100vh">Đang chuẩn bị stream…</body>`);
      win.document.close();
    } catch { /* ignore */ }

    shareFor(meta).then(({ token }) => {
      try { win.opener = null; } catch { /* ignore */ }
      win.location.replace(`/cloud-manager/ug?token=${encodeURIComponent(token)}`);
    }).catch((error) => {
      try { win.document.body.textContent = error.message; } catch { /* ignore */ }
      toast(error.message, 'error');
    });
  }

  /* ============================== device actions ============================== */

  async function replaceDevice(meta) {
    const ok = await confirmAction({
      title: 'Đổi sang máy mới',
      text: `Đổi "${meta.device.alias_name || meta.device.device_id}" sang một máy khác? Máy hiện tại sẽ bị thay thế.`,
      ok: 'Đổi máy',
      danger: false,
    });
    if (!ok) return;
    try {
      // Route riêng cho đổi máy; /cloud-manager/api/action cũ vẫn là alias.
      const response = await api('/cloud-manager/api/device/replace', {
        cookie: meta.cookie,
        service_id: meta.sid,
      });
      if (response.ok === false) throw new Error(response.error || 'Không đổi được máy.');
      toast('Đã gửi yêu cầu đổi máy. Đang tải lại…', 'ok');
      if (frames.has(meta.key)) stopPlayer(meta.key);
      setTimeout(() => loadAll({ force: true }), 1500);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  /* ============================== stream all ============================== */

  function updateStreamAllButton() {
    const button = $('#streamAllBtn');
    if (!button) return;
    button.classList.toggle('is-active', streamAll);
    const label = button.querySelector('.btn-label');
    if (label) label.textContent = streamAll ? 'Tắt stream' : 'Stream tất cả';
    button.setAttribute('aria-label', streamAll ? 'Tắt tất cả stream' : 'Bật stream mọi máy online');
    button.setAttribute('aria-pressed', streamAll ? 'true' : 'false');
    const use = button.querySelector('use');
    if (use) use.setAttribute('href', streamAll ? '/cloud-manager/icons.svg#i-stop' : '/cloud-manager/icons.svg#i-play');
  }

  /* ============================== prefs / init ============================== */

  function setFilter(filter, { save = true } = {}) {
    const allowed = new Set(['all', 'online', 'offline', 'expiring']);
    const next = allowed.has(filter) ? filter : 'all';
    if (save) { prefs.filter = next; savePrefs(); }
    $$('#filterTabs .filter-tab').forEach((button) => {
      const active = button.dataset.filter === next;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    applyFilters();
  }

  function setRefresh(seconds) {
    prefs.autoRefresh = Number(seconds) || 0;
    savePrefs();
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (prefs.autoRefresh > 0) {
      refreshTimer = setInterval(() => loadAll({ silent: true }), prefs.autoRefresh * 1000);
    }
  }

  function applyPrefs() {
    viewMode = prefs.viewMode === 'list' ? 'list' : 'grid';
    $('#sortSelect').value = ['default', 'name', 'expiry', 'online'].includes(prefs.sort) ? prefs.sort : 'default';
    $('#refreshSelect').value = String([0, 15, 30, 60, 120].includes(Number(prefs.autoRefresh)) ? prefs.autoRefresh : 0);
    $('#autoTrialToggle').checked = !!prefs.autoTrial;
    $('#trialOnDot').classList.toggle('hidden', !prefs.autoTrial);
    const region = $('#trialRegion');
    if (region) {
      if (!['SG', 'HK', 'JP', 'DE', 'US'].includes(prefs.trialRegion)) prefs.trialRegion = 'SG';
      region.value = prefs.trialRegion;
    }
    setFilter(prefs.filter, { save: false });
  }

  async function loadConfig() {
    try {
      const response = await fetch('/cloud-manager/api/config');
      const data = await response.json();
      if (data && typeof data === 'object') appConfig = { ...appConfig, ...data };
    } catch { /* keep defaults */ }

    $('#trialWarn').classList.toggle('hidden', !!appConfig.meows);
  }

  /* ============================== events ============================== */

  $('#selectAllBtn').addEventListener('click', () => {
    const cards = $$('.device-card[data-key]', grid)
      .filter((card) => !card.classList.contains('is-hidden') && card.dataset.provider !== 'vsphone');
    const selectAll = cards.length > 0 && !cards.every((card) => selectedKeys.has(card.dataset.key));
    for (const card of cards) {
      const k = card.dataset.key;
      const select = card.querySelector('[data-select]');
      if (selectAll) selectedKeys.add(k);
      else selectedKeys.delete(k);
      if (select) select.checked = selectAll;
      card.classList.toggle('selected', selectAll);
    }
    updateSelectionUI();
  });
  $('#shareSelectedBtn').addEventListener('click', shareSelectedDevices);
  $('#viewModeBtn').addEventListener('click', () => setViewMode(viewMode === 'grid' ? 'list' : 'grid'));
  $('#gridColsSelect').addEventListener('change', () => {
    prefs.gridCols = Number($('#gridColsSelect').value) || 0;
    savePrefs();
    if (viewMode !== 'grid' && prefs.gridCols > 0) setViewMode('grid');
    applyGridCols();
  });
  $('#copyShareLinksBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#shareLinksValue').value);
      toast('Đã sao chép danh sách link.', 'ok');
    } catch (error) {
      toast('Không sao chép được. Hãy chọn và sao chép link thủ công.', 'warn');
      $('#shareLinksValue').focus();
      $('#shareLinksValue').select();
    }
  });

  $('#refreshBtn').addEventListener('click', async () => {
    const button = $('#refreshBtn');
    button.classList.add('spinning');
    await loadAll({ force: true });
    button.classList.remove('spinning');
  });

  $('#cookieBtn').addEventListener('click', () => {
    openCookieModal({ tab: cookies.length ? 'list' : 'add' });
  });
  $('#cmAddCookieBtn')?.addEventListener('click', () => openCookieModal({ tab: 'add' }));
  $('#cmAccountsAddCookie')?.addEventListener('click', () => openCookieModal({ tab: 'add' }));
  const openLinkModal = () => {
    vsEditId = null;
    $('#vsphoneName').value = '';
    $('#vsphoneUrl').value = '';
    $('#vsphoneError').textContent = '';
    renderVsList();
    openModal('vsphoneModal');
  };
  $('#cmAddLinkBtn')?.addEventListener('click', openLinkModal);
  $('#cmAccountsAddLink')?.addEventListener('click', openLinkModal);
  $('#cmBuyAccountBtn')?.addEventListener('click', () => openBuyModal('account'));
  $('#cmBuyDeviceBtn')?.addEventListener('click', () => openBuyModal('device'));
  $('#cmBuyAccountSubmit')?.addEventListener('click', buyAccountFromManager);
  $('#cmBuyCloudSubmit')?.addEventListener('click', buyDeviceFromManager);
  $('#cmBuyCloudProvider')?.addEventListener('change', syncCmBuyCloudMode);
  $('#cmMainTabs')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-cm-tab]');
    if (button) setCmTab(button.dataset.cmTab);
  });
  $('#cmEntryTabs')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-entry-filter]');
    if (button) setEntryFilter(button.dataset.entryFilter);
  });
  $$('#cmBuyModal [data-cm-buy-tab]').forEach((button) => {
    button.addEventListener('click', () => setBuyTab(button.dataset.cmBuyTab));
  });
  grid.addEventListener('click', (event) => {
    if (event.target.closest?.('#deviceAddCard')) openCookieModal({ tab: 'add' });
  });
  $('#addAnotherBtn').addEventListener('click', () => openCookieModal({ tab: 'add' }));
  $('#vsphoneBtn').addEventListener('click', () => {
    vsEditId = null;
    $('#vsphoneName').value = '';
    $('#vsphoneUrl').value = '';
    $('#vsphoneError').textContent = '';
    renderVsList();
    openModal('vsphoneModal');
  });
  $('#vsphoneAddPane').addEventListener('submit', (event) => {
    event.preventDefault();
    const errorEl = $('#vsphoneError');
    try {
      const url = parseVsphoneLink($('#vsphoneUrl').value);
      const name = $('#vsphoneName').value.trim() || `VSPhone ${vsLinks.length + 1}`;
      if (vsEditId) {
        const link = vsLinks.find((item) => item.id === vsEditId);
        if (!link) throw new Error('Không tìm thấy link để sửa.');
        link.name = name;
        link.url = url;
        if (vsFrames.has(vsKey(link.id))) stopVsPlayer(vsKey(link.id));
        vsEditId = null;
      } else {
        vsLinks.push({ id: uid(), name, url, createdAt: Date.now() });
      }
      $('#vsphoneName').value = '';
      $('#vsphoneUrl').value = '';
      errorEl.textContent = '';
      saveVsLinks();
      renderVsList();
      rebuildGrid();
      closeModal('vsphoneModal');
      toast('Đã lưu link VSPhone.', 'ok');
    } catch (error) {
      errorEl.textContent = error.message;
    }
  });
  $('#emptyTrialBtn').addEventListener('click', () => { renderTrialList(); openModal('trialModal'); });
  $('#emptyClearBtn').addEventListener('click', () => {
    activeCookieFilter = null;
    $('#search').value = '';
    setFilter('all');
  });
  $('#clearCookieFilter').addEventListener('click', () => {
    activeCookieFilter = null;
    renderCookieList();
    applyFilters();
  });

  $$('#view-cloud-manager [data-cookie-tab]').forEach((button) => {
    button.addEventListener('click', () => switchCookieTab(button.dataset.cookieTab));
  });

  $('#cookieAddPane').addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorEl = $('#cookieError');
    try {
      const name = $('#cookieName').value.trim() || `Cookie ${cookies.length + 1}`;
      const value = parseCookieInput($('#cookieValue').value);
      if (editingId) {
        const cookie = cookies.find((item) => item.id === editingId);
        if (!cookie) throw new Error('Không tìm thấy cookie để sửa.');
        cookie.name = name;
        cookie.value = value;
        cookie.deviceCount = 0;
        cookie.trialAt = 0;
        cookie.trialError = '';
        clearPendingTrial(cookie);
        sessions.delete(cookie.id);
        for (const cacheKey of [...sessionCache.keys()]) {
          if (cacheKey.startsWith(cookie.id + '|')) sessionCache.delete(cacheKey);
        }
        for (const cacheKey of [...shareCache.keys()]) {
          if (cacheKey.startsWith(cookie.id + '|')) shareCache.delete(cacheKey);
        }
      } else {
        cookies.push({ id: uid(), name, value, deviceCount: 0, trialAt: 0, trialError: '' });
      }
      saveCookies();
      errorEl.textContent = '';
      closeModal('cookieModal');
      renderCookieList();
      renderTrialList();
      setStatus('Đang tải máy…', 'busy');
      renderSkeletons(Math.max(1, cookies.length));
      toast(editingId ? 'Đã cập nhật cookie, đang tải lại máy…' : 'Đã thêm cookie, đang tải máy…', 'ok');
      editingId = null;
      await loadAll({ force: true });
    } catch (error) {
      errorEl.textContent = error.message;
    }
  });

  $('#pasteCookieBtn').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      $('#cookieValue').value = text;
      $('#cookieValue').focus();
      toast('Đã dán từ clipboard.', 'ok');
    } catch {
      toast('Không đọc được clipboard. Dán thủ công vào ô cookie.', 'warn');
    }
  });

  $('#confirmOk').addEventListener('click', () => settleConfirm(true));
  $('#confirmCancel').addEventListener('click', () => settleConfirm(false));

  $('#search').addEventListener('input', applyFilters);
  $('#filterTabs').addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter]');
    if (button) setFilter(button.dataset.filter);
  });
  $('#sortSelect').addEventListener('change', () => {
    prefs.sort = $('#sortSelect').value;
    savePrefs();
    applySort();
  });
  $('#refreshSelect').addEventListener('change', () => setRefresh($('#refreshSelect').value));

  $('#streamAllBtn').addEventListener('click', () => {
    streamAll = !streamAll;
    updateStreamAllButton();

    if (!streamAll) {
      for (const k of [...frames.keys()]) stopPlayer(k);
      for (const k of [...vsFrames.keys()]) stopVsPlayer(k);
      toast('Đã tắt tất cả stream.', 'info');
      return;
    }

    let started = 0;
    for (const [k, meta] of cardMeta) {
      if (!isOnline(meta.device) || frames.has(k)) continue;
      liveKeys.add(k);
      const cookie = cookies.find((item) => item.id === meta.cookieId);
      if (cookie) startPlayer(meta.card, cookie, meta.device);
      started += 1;
    }
    for (const link of vsLinks) {
      const k = vsKey(link.id);
      if (vsFrames.has(k)) continue;
      const card = grid.querySelector(`[data-provider="vsphone"][data-vs-id="${link.id}"]`);
      if (!card) continue;
      liveVsKeys.add(k);
      startVsPlayer(card, link);
      started += 1;
    }
    toast(started ? `Đang bật ${started} stream.` : 'Không có máy online để stream.', started ? 'ok' : 'warn');
  });

  $('#trialBtn').addEventListener('click', () => {
    renderTrialList();
    openModal('trialModal');
  });
  $('#closeTrialBtn').addEventListener('click', () => closeModal('trialModal'));
  $('#runTrialBtn').addEventListener('click', () => runTrialFor(eligibleCookies()));
  $('#autoTrialToggle').addEventListener('change', (event) => setAutoTrial(event.target.checked));
  $('#trialRegion').addEventListener('change', () => {
    prefs.trialRegion = $('#trialRegion').value;
    savePrefs();
  });

  $$('#view-cloud-manager [data-close]').forEach((button) => {
    button.addEventListener('click', () => closeModal(button.dataset.close));
  });
  $$('#view-cloud-manager .modal').forEach((modal) => {
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closeModal(modal.id);
    });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = $$('#view-cloud-manager .modal:not(.hidden)').pop();
    if (open) closeModal(open.id);
  });

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.__ugplayer !== true) return;
    const record = playerRecordFor(event.source);
    if (!record) return;

    if (data.type === 'open' || data.type === 'frame') {
      record.connected = true;
      const overlay = record.card.querySelector('[data-overlay]');
      if (overlay) overlay.className = 'player-overlay hidden';
    } else if (data.type === 'fail') {
      const message = data.data?.message || `Kết nối thất bại (code=${data.data?.code ?? '?'})`;
      if (!record.connected) showPlayerError(record, message);
      setStatus(`Player: ${message}`, 'error');
    } else if (data.type === 'stalled') {
      setStatus('Player bị treo, đang làm mới phiên…', 'busy');
      retryRecord(record);
    } else if (data.type === 'error') {
      const code = data.data?.code;
      const numeric = Number(code);
      // 2004 là SDK đang tự kết nối lại: giữ overlay hiện tại, không báo lỗi
      // dứt điểm. Các mã khác phải hiện trong card, kể cả khi đã từng kết nối.
      if (numeric !== 2004) {
        showPlayerError(record, `Stream lỗi (code=${code ?? '?'})`);
        setStatus(`Player: lỗi ${code ?? ''}`, 'error');
      } else {
        setStatus('Player đang kết nối lại…', 'busy');
      }
    } else if (data.type === 'reconnect') {
      if (data.data?.state === 'start' || data.data?.state === 'failed') {
        setStatus('Đang kết nối lại…', 'busy');
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshSnapshots();
  });

  // app.js (Buy Device) ghi link share mới vào localStorage -> đọc lại danh sách
  // trong bộ nhớ ngay, không cần F5.
  window.addEventListener('vsphone-links-updated', () => {
    vsLinks = loadVsLinks();
    renderVsList();
    rebuildGrid();
  });

  let started = false;

  window.addEventListener('resize', applyGridCols);
  if (gridMedia && gridMedia.addEventListener) gridMedia.addEventListener('change', applyGridCols);

  async function init() {
    applyPrefs();
    setViewMode(viewMode);
    applyGridCols();
    updateStreamAllButton();
    renderCookieList();
    renderTrialList();
    renderVsList();
    renderEntryLists();
    syncCmBuyCloudMode();
    setCmTab('devices');

    if (cookies.length) renderSkeletons(cookies.length);
    else rebuildGrid();

    // Load the grid first; the config call only gates the trial button.
    const configPromise = loadConfig();
    await loadAll({ force: true });
    await configPromise;
    setRefresh(prefs.autoRefresh);

    if (prefs.autoTrial && appConfig.meows) {
      setAutoTrial(true, { runNow: true });
    }
  }

  window.CloudManager = {
    init() {
      if (started) return;
      started = true;
      setInterval(tickRemaining, 1000);
      setInterval(refreshSnapshots, 15000);
      init().catch((error) => setStatus(error.message || 'Không khởi động được Cloud Manager', 'error'));
    },
  };
})();
