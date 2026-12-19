const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `redeem-guard-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
const guard = require('../redeem-guard');

after(() => { try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ } });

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

test('chấm điểm: nhanh + không referrer -> từ chối; nhanh + referrer đúng -> chưa từ chối', () => {
    const bad = guard.scoreRedeem({ elapsedMs: 1000, referrer: '', provider: 'link4m' });
    assert.equal(bad.score, 60);
    assert.equal(bad.reject, true);

    const ok = guard.scoreRedeem({ elapsedMs: 1000, referrer: 'https://link4m.com/x', provider: 'link4m' });
    assert.equal(ok.score, 40);
    assert.equal(ok.reject, false);
});

test('tab ẩn / không tương tác cộng thêm điểm', () => {
    const result = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', visible: false, interacted: false });
    assert.equal(result.score, 40);
    assert.deepEqual(result.reasons.sort(), ['hidden_tab', 'no_interaction']);
});

test('device rate limit: vượt hạn mức thì từ chối', () => {
    const result = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', deviceClaimsLastHour: guard.MAX_PER_DEVICE_HOUR });
    assert.equal(result.reject, true);
    assert.ok(result.reasons.includes('device_rate'));
});

test('đếm claim theo device tăng dần', async () => {
    const now = Date.now();
    assert.equal(await guard.deviceClaimsLastHour('dev-1', now), 0);
    await guard.recordDeviceClaim('dev-1', now);
    await guard.recordDeviceClaim('dev-1', now);
    assert.equal(await guard.deviceClaimsLastHour('dev-1', now), 2);
});

test('browser tier: Chrome thuần 0 điểm, Edge/Firefox +15, không UA 0', () => {
    const chrome = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
    const edge = `${chrome} Edg/131.0`;
    const firefox = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/133.0';
    assert.equal(guard.browserTier(chrome).score, 0);
    assert.equal(guard.browserTier(edge).score, 15);
    assert.equal(guard.browserTier(firefox).score, 15);
    assert.equal(guard.browserTier('').score, 0);
});

test('extension detection: tín hiệu mạnh +30, yếu +10', () => {
    const result = guard.extensionSignals({ tampermonkey: true, injectedScripts: ['a.js'], injectedStyles: 2 });
    assert.equal(result.score, 70);
    assert.deepEqual(result.reasons.sort(), ['injected_styles', 'injected_scripts', 'tampermonkey'].sort());
    assert.deepEqual(guard.extensionSignals({}), { score: 0, reasons: [] });
});

test('extension + browser cộng vào scoreRedeem có thể vượt ngưỡng', () => {
    const result = guard.scoreRedeem({
        elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m',
        userAgent: 'Mozilla/5.0 Firefox/133.0', extension: { tampermonkey: true }, deviceChurn: 3,
    });
    assert.equal(result.reject, true); // 15 + 30 + 20 = 65
    assert.ok(result.reasons.includes('tampermonkey'));
    assert.ok(result.reasons.includes('device_churn'));
});

test('provider completion: mock completed/pending/unknown', () => {
    assert.equal(guard.providerCompletionState('link4m', null), 'unknown');
    assert.equal(guard.providerCompletionState('link4m', { completed: true }), 'completed');
    assert.equal(guard.providerCompletionState('link4m', { status: 'pending' }), 'pending');
    assert.equal(guard.providerRejectsClaim('pending'), true);
    assert.equal(guard.providerRejectsClaim('completed'), false);
    assert.equal(guard.providerRejectsClaim('unknown'), false);
});

test('browser tier từ userAgentData brands', () => {
    const chromium = { brands: [{ brand: 'Chromium', version: '131' }, { brand: 'Google Chrome', version: '131' }], mobile: false };
    const edge = { brands: [{ brand: 'Chromium', version: '131' }, { brand: 'Microsoft Edge', version: '131' }], mobile: false };
    assert.equal(guard.browserTier('', chromium).score, 0);
    assert.equal(guard.browserTier('', chromium).tier, 'chromium');
    assert.equal(guard.browserTier('', edge).score, 15);
});

test('client signals: userscript/webdriver/injected cộng điểm, object lạ không lỗi', () => {
    const result = guard.scoreClientSignals({
        tampermonkey: true, chromeRuntimeInPage: true, injectedScripts: 1, webdriver: true, apiOverridden: true,
    });
    assert.equal(result.score, 30 + 25 + 20 + 25 + 20);
    assert.ok(result.reasons.includes('userscript_globals'));
    assert.deepEqual(guard.scoreClientSignals(null), { score: 0, reasons: [] });
    assert.deepEqual(guard.scoreClientSignals({}), { score: 0, reasons: [] });
});

test('client signals tham gia scoreRedeem và có thể đẩy vượt ngưỡng', () => {
    const clean = guard.scoreRedeem({ elapsedMs: 20000, referrer: 'https://link4m.com/x', provider: 'link4m', clientSignals: { webdriver: true } });
    assert.equal(clean.score, 25);
    assert.equal(clean.reject, false);
    const bad = guard.scoreRedeem({
        elapsedMs: 1000, referrer: '', provider: 'link4m',
        clientSignals: { tampermonkey: true, webdriver: true },
    });
    assert.equal(bad.reject, true);
    assert.ok(bad.reasons.includes('userscript_globals'));
});
