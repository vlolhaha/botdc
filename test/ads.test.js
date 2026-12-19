const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `ads-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const ads = require('../ads');
const db = require('../database');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('bonus +10%: làm tròn LÊN, 0 khi đã tắt ads', () => {
    assert.deepEqual(ads.adsBonus(100), { base: 100, bonus: 10, total: 110 });
    assert.deepEqual(ads.adsBonus(10), { base: 10, bonus: 1, total: 11 });
    assert.deepEqual(ads.adsBonus(11), { base: 11, bonus: 2, total: 13 }); // ceil(1.1) = 2
    assert.deepEqual(ads.adsBonus(101), { base: 101, bonus: 11, total: 112 }); // ceil(10.1) = 11
    assert.deepEqual(ads.adsBonus(100, true), { base: 100, bonus: 0, total: 100 });
    assert.deepEqual(ads.adsBonus(0), { base: 0, bonus: 0, total: 0 });
});

test('opt-out là vĩnh viễn: không có hàm bật lại, gọi lại vẫn true', async () => {
    assert.equal(await ads.isOptedOut('ads-user-1'), false);
    await ads.optOut('ads-user-1');
    assert.equal(await ads.isOptedOut('ads-user-1'), true);
    await ads.optOut('ads-user-1'); // toggle chỉ 1 lần
    assert.equal(await ads.isOptedOut('ads-user-1'), true);
    assert.equal(ads.optIn, undefined);
    assert.equal(ads.unoptOut, undefined);
});

test('bonus áp dụng cho user chưa tắt ads, không áp dụng sau khi tắt', async () => {
    const before = await ads.bonusForUser('ads-user-2', 50);
    assert.equal(before.bonus, 5);
    assert.equal(before.total, 55);
    assert.equal(before.optedOut, false);

    await ads.optOut('ads-user-2');
    const after = await ads.bonusForUser('ads-user-2', 50);
    assert.equal(after.bonus, 0);
    assert.equal(after.total, 50);
    assert.equal(after.optedOut, true);
});

test('Discord dùng chung trạng thái opt-out của web user đã liên kết', async () => {
    await db.createWebUser({ id: 'ads-web-3', username: 'AdsUser3', password_hash: 'x', discord_id: '900000000000000123' });
    let result = await ads.bonusForDiscord('900000000000000123', 100);
    assert.equal(result.bonus, 10);
    assert.equal(result.webUserId, 'ads-web-3');

    await ads.optOut('ads-web-3');
    result = await ads.bonusForDiscord('900000000000000123', 100);
    assert.equal(result.bonus, 0);
    assert.equal(result.optedOut, true);

    // Discord chưa liên kết web user: mặc định vẫn nhận bonus.
    result = await ads.bonusForDiscord('900000000000000999', 100);
    assert.equal(result.bonus, 10);
    assert.equal(result.webUserId, null);
});

test('balance key web_<id>: user web-only tắt ads vẫn bị trừ bonus', async () => {
    await ads.optOut('ads-web-5');
    const off = await ads.bonusForDiscord('web_ads-web-5', 100);
    assert.equal(off.bonus, 0);
    assert.equal(off.optedOut, true);
    assert.equal(off.webUserId, 'ads-web-5');

    const on = await ads.bonusForDiscord('web_ads-web-6', 100);
    assert.equal(on.bonus, 10);
    assert.equal(on.optedOut, false);
    assert.equal(on.webUserId, 'ads-web-6');
});

test('nội dung ads: mặc định placeholder, lưu/đọc qua KV', async () => {
    assert.match(await ads.getAdsHtml(), /Ad slot - HilltopAds/);
    await ads.setAdsHtml('<ins class="hilltop"></ins>');
    assert.equal(await ads.getAdsHtml(), '<ins class="hilltop"></ins>');
    await ads.setAdsHtml('');
    assert.match(await ads.getAdsHtml(), /Ad slot - HilltopAds/);
});

test('ads_url: lưu/đọc và chỉ nhận URL http(s)', async () => {
    await db.setKv(ads.ADS_URL_KV, '');
    assert.equal(await ads.getAdsUrl(), '');
    assert.equal(await ads.setAdsUrl('https://ads.example.com/zone/1'), 'https://ads.example.com/zone/1');
    assert.equal(await ads.getAdsUrl(), 'https://ads.example.com/zone/1');
    await assert.rejects(() => ads.setAdsUrl('javascript:alert(1)'), /URL http\(s\)/);
    await assert.rejects(() => ads.setAdsUrl('khong-phai-link'), /URL http\(s\)/);
    // Rỗng = xoá cấu hình.
    assert.equal(await ads.setAdsUrl(''), '');
});

test('getAdsConfig: trả cả url/html, client ưu tiên url', async () => {
    await ads.setAdsHtml('<b>snippet</b>');
    await ads.setAdsUrl('https://ads.example.com/x');
    let config = await ads.getAdsConfig();
    assert.equal(config.url, 'https://ads.example.com/x');
    assert.equal(config.html, '<b>snippet</b>');

    // Chỉ html.
    await ads.setAdsUrl('');
    config = await ads.getAdsConfig();
    assert.equal(config.url, '');
    assert.equal(config.html, '<b>snippet</b>');

    // Rỗng: url rỗng, html là placeholder mặc định.
    await ads.setAdsHtml('');
    config = await ads.getAdsConfig();
    assert.equal(config.url, '');
    assert.match(config.html, /Ad slot - HilltopAds/);
});
