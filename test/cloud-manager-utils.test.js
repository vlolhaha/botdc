const test = require('node:test');
const assert = require('node:assert/strict');
const utils = require('../public/cloud-manager-utils');

test('normalizeCookieObject: fill alias access-token/login-id và public key từ MQTT', () => {
    const cookie = utils.normalizeCookieObject({
        'access-token': 'tok',
        'login-id': 'uid',
        'UGPHONE-MQTT': JSON.stringify({ public_key: 'pk-1' }),
    });
    assert.equal(cookie['UGPHONE-Token'], 'tok');
    assert.equal(cookie['UGPHONE-ID'], 'uid');
    assert.equal(cookie['UGPHONE-PUBLICKEY'], 'pk-1');
});

test('hasUgCookieValue: cần đủ token + id + public key', () => {
    assert.equal(utils.hasUgCookieValue({ 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' }), true);
    assert.equal(utils.hasUgCookieValue({ 'access-token': 't', 'login-id': 'i', 'UGPHONE-PUBLICKEY': 'p' }), true);
    assert.equal(utils.hasUgCookieValue({ 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i' }), false);
    assert.equal(utils.hasUgCookieValue(null), false);
});

test('normalizeEntry: cookie -> ug, link share có provider/account -> share, link thường -> link', () => {
    const ug = utils.normalizeEntry({ id: 'c1', name: 'Nick chính', value: { 'UGPHONE-Token': 't', 'UGPHONE-ID': 'i' } });
    assert.equal(ug.kind, 'ug');
    assert.equal(ug.provider, 'UG');
    assert.equal(ug.value['UGPHONE-Token'], 't');

    const share = utils.normalizeEntry({ id: 's1', url: 'https://share.example/1', provider: 'vsphone', account: 'a@b.c|p' });
    assert.equal(share.kind, 'share');
    assert.equal(share.provider, 'VS');
    assert.equal(share.account, 'a@b.c|p');

    // Link share CirroPlay cũng vào đúng nhóm 'share' để hiện link/stream như VS.
    const cpShare = utils.normalizeEntry({ id: 's2', url: 'https://share.example/cp', provider: 'CirroPlay', account: 'c@d.e|p' });
    assert.equal(cpShare.kind, 'share');
    assert.equal(cpShare.provider, 'CP');

    const link = utils.normalizeEntry({ id: 'l1', url: 'https://cloud.vsphone.com/x' });
    assert.equal(link.kind, 'link');
    assert.equal(link.provider, '');

    // Cookie dữ liệu cũ lưu dạng chuỗi JSON vẫn phải gộp được.
    const legacy = utils.normalizeEntry({ id: 'c2', value: JSON.stringify({ 'access-token': 't2', 'login-id': 'i2' }) });
    assert.equal(legacy.kind, 'ug');
    assert.equal(legacy.value['UGPHONE-Token'], 't2');
    assert.equal(legacy.value['UGPHONE-ID'], 'i2');

    assert.equal(utils.normalizeEntry({ id: 'bad' }), null);
    assert.equal(utils.normalizeEntry(null), null);
});

test('mergeEntries: gộp cookie + link, bỏ link trùng URL, không sửa mảng gốc', () => {
    const cookies = [
        { id: 'c1', name: 'UG 1', value: { 'UGPHONE-Token': 't1', 'UGPHONE-ID': 'i1' } },
        { id: 'c2', name: 'UG 2', value: { 'UGPHONE-Token': 't2', 'UGPHONE-ID': 'i2' } },
    ];
    const links = [
        { id: 'l1', name: 'VS 1', url: 'https://share.example/a', provider: 'VS', account: 'a@b.c|p' },
        { id: 'l2', name: 'VS trùng', url: 'https://share.example/a' },
        { id: 'l3', name: 'VS 2', url: 'https://share.example/b' },
        { id: 'bad', name: 'Không có url' },
    ];
    const merged = utils.mergeEntries(cookies, links);
    assert.equal(merged.length, 4);
    assert.deepEqual(merged.map((e) => e.id), ['c1', 'c2', 'l1', 'l3']);
    assert.equal(cookies.length, 2);
    assert.equal(links.length, 4);
});

test('accountEntry + mergeEntries: account đã mua nằm trong cùng danh sách thống nhất', () => {
    const entry = utils.accountEntry({ provider: 'UG', account: 'a@b.c', password: 'p', copyText: 'a@b.c|p' });
    assert.equal(entry.provider, 'UG');
    assert.equal(entry.copyText, 'a@b.c|p');
    assert.equal(utils.accountEntry({ provider: 'UG', account: '' }), null);

    const merged = utils.mergeEntries(
        [{ id: 'c1', value: { 'UGPHONE-Token': 't' } }],
        [{ id: 'l1', url: 'https://share.example/a', provider: 'VS', account: 'v@b.c|p' }],
        [entry],
    );
    assert.deepEqual(merged.map((e) => e.kind), ['ug', 'share', 'account']);
});

test('shareLinkEntry + appendShareLink: tạo entry share, bỏ trùng URL', () => {
    const entry = utils.shareLinkEntry({ provider: 'VM', account: 'a@b.c|p', url: 'https://share.example/1', shareHours: 12 });
    assert.equal(entry.provider, 'VM');
    assert.equal(entry.shareHours, 12);
    const cp = utils.shareLinkEntry({ provider: 'CP', account: 'c@d.e|p', url: 'https://share.example/cp', shareHours: 12 });
    assert.equal(cp.provider, 'CP');
    assert.equal(utils.shareLinkEntry({ provider: 'umo', url: 'https://x' }), null);

    const once = utils.appendShareLink([], entry);
    assert.equal(once.length, 1);
    const twice = utils.appendShareLink(once, entry);
    assert.equal(twice.length, 1);
    assert.notEqual(twice, once);
});

test('isFreshResponse: bỏ response nếu cookie đã đổi trong lúc chờ', () => {
    const sent = utils.cookieFingerprint({ 'UGPHONE-Token': 't1', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' });
    // Không đổi (kể cả thứ tự key) -> còn áp được.
    assert.equal(utils.isFreshResponse(sent, { 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p', 'UGPHONE-Token': 't1' }), true);
    // Đổi token -> bỏ.
    assert.equal(utils.isFreshResponse(sent, { 'UGPHONE-Token': 't2', 'UGPHONE-ID': 'i', 'UGPHONE-PUBLICKEY': 'p' }), false);
    assert.equal(utils.isFreshResponse(sent, null), false);
});
