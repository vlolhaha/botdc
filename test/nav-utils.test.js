const { test } = require('node:test');
const assert = require('node:assert/strict');

const nav = require('../public/nav-utils');

test('isNavItemActive: mục đúng view đang mở thì active', () => {
    assert.equal(nav.isNavItemActive({ view: 'shop' }, 'shop', []), true);
    assert.equal(nav.isNavItemActive({ view: 'shop' }, 'dashboard', []), false);
});

test('isNavItemActive: mục không có view/navGroup luôn trả false (boolean)', () => {
    // Lỗi cũ: biểu thức trả `undefined` -> classList.toggle tự đảo class.
    const result = nav.isNavItemActive({}, 'dashboard', []);
    assert.equal(result, false);
    assert.equal(typeof result, 'boolean');
    assert.equal(nav.isNavItemActive(null, 'dashboard', []), false);
    assert.equal(nav.isNavItemActive({ view: '' }, '', []), false);
});

test('isNavItemActive: mục thuộc nhóm đang mở thì active, nhóm đóng thì không', () => {
    assert.equal(nav.isNavItemActive({ navGroup: 'tools' }, 'dashboard', ['tools']), true);
    assert.equal(nav.isNavItemActive({ navGroup: 'tools' }, 'dashboard', []), false);
    assert.equal(nav.isNavItemActive({ navGroup: 'tools' }, 'dashboard', ['tasks']), false);
});

test('isNavItemActive: mọi tổ hợp đều trả đúng boolean', () => {
    const items = [{}, { view: 'a' }, { navGroup: 'g' }, { view: 'a', navGroup: 'g' }];
    for (const item of items) {
        for (const groups of [[], ['g']]) {
            const value = nav.isNavItemActive(item, 'a', groups);
            assert.equal(typeof value, 'boolean');
        }
    }
});
