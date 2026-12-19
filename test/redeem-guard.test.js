const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `redeem-guard-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
const guard = require('../redeem-guard');

// Gom cảnh báo để test log lý do mà không làm rối output.
const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => { warnings.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };

after(() => {
    console.warn = originalWarn;
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const COCCOC_UA = 'Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 CocCoc/120.0.0.0';

test('referrer: khớp domain provider (kể cả subdomain), rỗng/sai thì không', () => {
    assert.equal(guard.referrerMatchesProvider('https://link4m.com/abc', 'link4m'), true);
    assert.equal(guard.referrerMatchesProvider('https://www.link4m.com/abc', 'link4m'), true);
    assert.equal(guard.referrerMatchesProvider('https://evil.com/link4m.com', 'link4m'), false);
    assert.equal(guard.referrerMatchesProvider('', 'link4m'), false);
});

test('min elapsed: quá nhanh bị cộng điểm', () => {
    const fast = guard.scoreRedeem({ elapsedMs: 3000, referrer: 'https://link4m.com/x', provider: 'link4m' });
    assert.ok(fast.reasons.includes('too_fast'));
    const slow = guard.scoreRedeem({ elapsedMs: guard.MIN_ELAPSED_MS + 1, referrer: 'https://link4m.com/x', provider: 'link4m' });
    assert.equal(slow.reasons.includes('too_fast'), false);
});

test('soft không bao giờ tự chặn: nhanh + không referrer + không tương tác vẫn chỉ là soft (cap 35)', () => {
    const bad = guard.scoreRedeem({ elapsedMs: 1000, referrer: '', provider: 'link4m', interacted: false });
    assert.equal(bad.reject, false);
    assert.equal(bad.softScore, guard.SOFT_CAP);
    assert.ok(bad.reasons.includes('fast_no_ref_no_interaction'));

    // Nhanh nhưng referrer đúng + có tương tác: chỉ phạt nhẹ.
    const ok = guard.scoreRedeem({ elapsedMs: 1000, referrer: 'https://link4m.com/x', provider: 'link4m' });
    assert.equal(ok.softScore, 6);
    assert.equal(ok.reject, false);
});

test('tab ẩn / không tương tác cộng điểm; ẩn một lần rồi quay lại có tương tác được giảm', () => {
    const result = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', visible: false, interacted: false });
    assert.equal(result.softScore, 16);
    assert.deepEqual(result.reasons.sort(), ['hidden_tab', 'no_interaction']);

    const returned = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', visible: false, interacted: true });
    assert.equal(returned.softScore, 2);
    assert.ok(returned.reasons.includes('hidden_tab_once'));
});

test('device rate limit: vượt hạn mức là HARD, chặn ngay', () => {
    const result = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', deviceClaimsLastHour: guard.MAX_PER_DEVICE_HOUR });
    assert.equal(result.reject, true);
    assert.ok(result.hard.includes('device_rate'));
});

test('đếm claim theo device tăng dần', async () => {
    const now = Date.now();
    assert.equal(await guard.deviceClaimsLastHour('dev-1', now), 0);
    await guard.recordDeviceClaim('dev-1', now);
    await guard.recordDeviceClaim('dev-1', now);
    assert.equal(await guard.deviceClaimsLastHour('dev-1', now), 2);
});

test('browser tier: Chrome/mobile Chrome 0, Cốc Cốc +3, Firefox/Edge +8, không UA 0', () => {
    const edge = `${CHROME_UA} Edg/131.0`;
    const firefox = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/133.0';
    const mobileChrome = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
    assert.equal(guard.browserTier(CHROME_UA).score, 0);
    assert.equal(guard.browserTier(mobileChrome).score, 0);
    assert.equal(guard.browserTier(COCCOC_UA).score, 3);
    assert.equal(guard.browserTier(edge).score, 8);
    assert.equal(guard.browserTier(firefox).score, 8);
    assert.equal(guard.browserTier('').score, 0);
});

test('extension nhẹ: inject style/script nhỏ, không bị coi là userscript', () => {
    const result = guard.extensionSignals({ injectedScripts: ['a.js'], injectedStyles: 2 });
    assert.deepEqual(result.hard, []);
    assert.equal(result.softScore, 4 + 3);
    assert.deepEqual(result.softReasons.sort(), ['injected_scripts', 'injected_styles'].sort());
    assert.deepEqual(guard.extensionSignals({}), { hard: [], softItems: [], softScore: 0, softReasons: [] });
});

test('userscript đơn lẻ chỉ là soft; Tampermonkey + chrome.runtime là HARD', () => {
    const alone = guard.extensionSignals({ tampermonkey: true });
    assert.deepEqual(alone.hard, []);
    assert.equal(alone.softScore, 12);

    const hard = guard.extensionSignals({ tampermonkey: true, chromeRuntime: true });
    assert.ok(hard.hard.includes('userscript_with_chrome_runtime'));
});

test('userscript + browser lạ + churn chưa đủ chặn nếu không có hard signal; thêm chrome.runtime thì chặn', () => {
    const soft = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        userAgent: 'Mozilla/5.0 Firefox/133.0', extension: { tampermonkey: true }, deviceChurn: 3,
    });
    assert.equal(soft.reject, false); // 8 + 12 + 10 = 30 -> chỉ soft
    assert.ok(soft.reasons.includes('userscript_globals'));
    assert.ok(soft.reasons.includes('device_churn'));

    const hard = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        extension: { tampermonkey: true, chromeRuntime: true },
    });
    assert.equal(hard.reject, true);
});

test('provider completion: mock completed/pending/unknown + hook chặn pending', () => {
    assert.equal(guard.providerCompletionState('link4m', null), 'unknown');
    assert.equal(guard.providerCompletionState('link4m', { completed: true }), 'completed');
    assert.equal(guard.providerCompletionState('link4m', { status: 'pending' }), 'pending');
    assert.equal(guard.providerRejectsClaim('pending'), true);
    assert.equal(guard.providerRejectsClaim('completed'), false);
    assert.equal(guard.providerRejectsClaim('unknown'), false);

    const pending = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', providerState: 'pending' });
    assert.equal(pending.reject, true);
    assert.ok(pending.hard.includes('provider_pending'));
});

test('browser tier từ userAgentData brands', () => {
    const chromium = { brands: [{ brand: 'Chromium', version: '131' }, { brand: 'Google Chrome', version: '131' }], mobile: false };
    const edge = { brands: [{ brand: 'Chromium', version: '131' }, { brand: 'Microsoft Edge', version: '131' }], mobile: false };
    const coccoc = { brands: [{ brand: 'Cốc Cốc', version: '120' }], mobile: true };
    assert.equal(guard.browserTier('', chromium).score, 0);
    assert.equal(guard.browserTier('', chromium).tier, 'chromium');
    assert.equal(guard.browserTier('', edge).score, 8);
    assert.equal(guard.browserTier('', coccoc).score, 3);
});

test('client signals: webdriver/api override/userscript+runtime là hard, inject nhẹ là soft', () => {
    const result = guard.scoreClientSignals({
        tampermonkey: true, chromeRuntimeInPage: true, injectedScripts: 1, webdriver: true, apiOverridden: true,
    });
    assert.deepEqual(result.hard.sort(), ['api_overridden', 'userscript_with_chrome_runtime', 'webdriver'].sort());
    assert.equal(result.softScore, 4);
    assert.deepEqual(guard.scoreClientSignals(null), { hard: [], softItems: [], softScore: 0, softReasons: [] });
    assert.deepEqual(guard.scoreClientSignals({}), { hard: [], softItems: [], softScore: 0, softReasons: [] });
});

test('client signals tham gia scoreRedeem: webdriver chặn cứng, inject style chỉ soft', () => {
    const hard = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', clientSignals: { webdriver: true } });
    assert.equal(hard.reject, true);
    assert.ok(hard.reasons.includes('webdriver'));

    const soft = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', clientSignals: { injectedStyles: 1 } });
    assert.equal(soft.reject, false);
    assert.equal(soft.softScore, 3);
});

// ==================== Headless / Incognito ====================

test('headless mạnh: webdriver / HeadlessChrome UA / CDP artifact / >=3 tín hiệu yếu => HARD', () => {
    assert.ok(guard.classifyHeadless({ webdriver: true }).hard.includes('webdriver'));
    assert.ok(guard.classifyHeadless({ headlessUa: true }).hard.includes('headless_ua'));
    assert.ok(guard.classifyHeadless({ cdpArtifacts: 1 }).hard.includes('cdp_artifact'));
    const combo = guard.classifyHeadless({ emptyPlugins: true, emptyLanguages: true, zeroHardwareConcurrency: true });
    assert.equal(combo.weakCount, 3);
    assert.ok(combo.hard.includes('headless_weak_combo'));
});

test('headless yếu: 1 tín hiệu đơn lẻ không chặn', () => {
    const weak = guard.classifyHeadless({ emptyPlugins: true });
    assert.deepEqual(weak.hard, []);
    assert.equal(weak.weakCount, 1);
    const result = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        clientSignals: { emptyPlugins: true },
    });
    assert.equal(result.reject, false);
    assert.equal(result.softScore, 4);
});

test('incognito rõ ràng: storage ghi lỗi / IndexedDB lỗi => HARD; quota nhỏ chỉ soft', () => {
    assert.ok(guard.classifyIncognito({ storageWriteFailed: true }).hard.includes('incognito_storage'));
    assert.ok(guard.classifyIncognito({ idbOpenFailed: true }).hard.includes('incognito_idb'));
    // Quota = dung lượng trống: máy gần đầy cũng thấp -> không chặn cứng một mình.
    const lowQuota = guard.classifyIncognito({ quotaMb: 100 });
    assert.deepEqual(lowQuota.hard, []);
    assert.ok(lowQuota.softReasons.includes('incognito_quota_soft'));
    assert.equal(lowQuota.softPoints, 15);
    // Firefox/Safari có quota khác Chrome -> không dùng quota để kết luận.
    assert.deepEqual(guard.classifyIncognito({ quotaMb: 100, chromium: false }), { hard: [], softReasons: [], softPoints: 0 });
    const blocked = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        clientSignals: { storageWriteFailed: true },
    });
    assert.equal(blocked.reject, true);

    const quotaOnly = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        clientSignals: { quotaMb: 100 },
    });
    assert.equal(quotaOnly.reject, false);
    assert.equal(quotaOnly.softScore, 15);
});

test('incognito không chắc chắn: quota nhỏ bất thường chỉ soft, không tín hiệu thì PASS', () => {
    const suspected = guard.classifyIncognito({ quotaMb: 300 });
    assert.deepEqual(suspected.hard, []);
    assert.equal(suspected.softPoints, 10);
    assert.deepEqual(guard.classifyIncognito({}), { hard: [], softReasons: [], softPoints: 0 });

    const result = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        clientSignals: { quotaMb: 300 },
    });
    assert.equal(result.reject, false);
    assert.equal(result.softScore, 10);

    const clean = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/133.0',
    });
    assert.equal(clean.reject, false);
});

// ==================== Tiện ích trang redeem ====================

test('device id hiệu lực: body -> cookie trình duyệt -> unknown, cắt 80 ký tự', () => {
    assert.equal(guard.effectiveDeviceId(' dev-a ', 'cookie-1'), 'dev-a');
    assert.equal(guard.effectiveDeviceId('', 'cookie-1'), 'cookie-1');
    assert.equal(guard.effectiveDeviceId(null, null), 'unknown');
    assert.equal(guard.effectiveDeviceId('x'.repeat(200), 'cookie-1').length, 80);
});

test('first touch: referrer ghi lần đầu kể cả link web đã có browserId', () => {
    const first = guard.applyFirstTouch(
        { browserId: 'b1', theme: 'classic' },
        { browserId: 'b1', theme: 'bubble', webUrl: 'https://x', referrer: 'https://link4m.com/a' },
    );
    assert.equal(first.changed, true);
    assert.equal(first.meta.referrer, 'https://link4m.com/a');
    assert.equal(first.meta.theme, 'classic', 'không ghi đè theme khi đã có browser');

    // Lần mở sau: giữ referrer đầu tiên.
    const again = guard.applyFirstTouch(first.meta, { browserId: 'b2', referrer: 'https://khac' });
    assert.equal(again.changed, false);
    assert.equal(again.meta.referrer, 'https://link4m.com/a');

    // Link từ Discord chưa có browser: gán browser + theme + webUrl + referrer.
    const discord = guard.applyFirstTouch({}, { browserId: 'b2', theme: 'bubble', webUrl: 'https://w', referrer: '' });
    assert.deepEqual(discord.meta, { browserId: 'b2', theme: 'bubble', webUrl: 'https://w', referrer: '' });
    assert.equal(discord.changed, true);
});

test('escapeInlineScriptJson: không cho đóng thẻ script, parse lại vẫn đúng', () => {
    const out = guard.escapeInlineScriptJson('a</script><b>');
    assert.equal(out.includes('<'), false);
    assert.equal(out.includes('>'), false);
    assert.equal(JSON.parse(out), 'a</script><b>');
    assert.equal(guard.escapeInlineScriptJson(null), '""');
});

// ==================== Kịch bản đầy đủ qua evaluateRedeem ====================

test('người thật: Cốc Cốc + adblock inject style + ẩn tab 1 lần + referrer rỗng + claim 10s => PASS', async () => {
    const result = await guard.evaluateRedeem({
        now: Date.now(), deviceId: 'human-coccoc-1',
        elapsedMs: 10000, referrer: '', provider: 'link4m',
        visible: false, interacted: true, userAgent: COCCOC_UA,
        clientSignals: { injectedStyles: 1 },
    });
    assert.equal(result.decision, 'allow');
    assert.equal(result.reject, false);
    assert.equal(result.strikes, 0);
    assert.equal(result.softScore, 3 + 3 + 2 + 8 + 6);
});

test('người thật: Chrome + extension nhẹ + claim 15s => PASS', async () => {
    const result = await guard.evaluateRedeem({
        now: Date.now(), deviceId: 'human-chrome-1',
        elapsedMs: 15000, referrer: 'https://link4m.com/x', provider: 'link4m',
        interacted: true, userAgent: CHROME_UA,
        clientSignals: { injectedStyles: 1, injectedScripts: 1 },
    });
    assert.equal(result.decision, 'allow');
    assert.equal(result.reject, false);
    assert.equal(result.softScore, 7);
});

test('bot: webdriver + apiOverridden => BLOCK (hard)', async () => {
    const result = await guard.evaluateRedeem({
        now: Date.now(), deviceId: 'bot-wd-1',
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        userAgent: CHROME_UA,
        clientSignals: { webdriver: true, apiOverridden: true },
    });
    assert.equal(result.decision, 'block');
    assert.equal(result.block, 'hard');
    assert.ok(result.hard.includes('webdriver'));
    assert.ok(result.hard.includes('api_overridden'));
});

test('bot: Tampermonkey + chrome.runtime => BLOCK (hard)', async () => {
    const result = await guard.evaluateRedeem({
        now: Date.now(), deviceId: 'bot-tm-1',
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        userAgent: CHROME_UA,
        clientSignals: { tampermonkey: true, chromeRuntimeInPage: true },
    });
    assert.equal(result.decision, 'block');
    assert.ok(result.hard.includes('userscript_with_chrome_runtime'));
});

test('3 strike trong 1 giờ => tạm chặn; strike hết hạn thì cho qua', async () => {
    const now = Date.now();
    const deviceId = 'strikes-device-1';
    const input = {
        now, deviceId,
        elapsedMs: 1000, referrer: '', provider: 'link4m', interacted: false,
        userAgent: CHROME_UA,
    };
    const first = await guard.evaluateRedeem(input);
    assert.equal(first.decision, 'allow', 'strike 1 chưa chặn');
    assert.equal(first.softScore, guard.SOFT_CAP);
    assert.equal(first.strikes, 1);
    const second = await guard.evaluateRedeem(input);
    assert.equal(second.decision, 'allow', 'strike 2 chưa chặn');
    assert.equal(second.strikes, 2);
    const third = await guard.evaluateRedeem(input);
    assert.equal(third.decision, 'block', 'strike 3 mới chặn');
    assert.equal(third.block, 'strikes');
    assert.ok(third.retryAfterMs > 0);
    assert.ok(warnings.some(w => w.includes('strike')));

    const stillBlocked = await guard.evaluateRedeem(input);
    assert.equal(stillBlocked.decision, 'block');

    const later = await guard.evaluateRedeem({ ...input, now: now + guard.STRIKE_WINDOW_MS + 1 });
    assert.equal(later.decision, 'allow', 'strike quá 1 giờ bị bỏ qua');
});

test('strike lưu KV kèm timestamp và lọc strike hết hạn', async () => {
    const now = Date.now();
    await guard.recordStrike('strike-kv-1', now);
    const raw = await require('../database').getKv(guard.strikeKey('strike-kv-1'));
    assert.deepEqual(JSON.parse(raw), [now]);
    assert.deepEqual(guard.activeStrikeList([now - guard.STRIKE_WINDOW_MS - 1, now]), [now]);
});
