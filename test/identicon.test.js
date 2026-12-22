const { test } = require('node:test');
const assert = require('node:assert/strict');

const identicon = require('../public/identicon');

test('deterministic: cùng seed luôn ra cùng lưới, màu và SVG', () => {
    assert.deepEqual(identicon.gridFor('alice'), identicon.gridFor('alice'));
    assert.equal(identicon.colorFor('alice'), identicon.colorFor('alice'));
    assert.equal(identicon.identiconSvg('alice'), identicon.identiconSvg('alice'));
    assert.equal(identicon.identiconDataUri('alice'), identicon.identiconDataUri('alice'));
});

test('đối xứng trục dọc: mỗi hàng lật trái-phải giống hệt nhau', () => {
    for (const seed of ['alice', 'bob', '123', 'người_chơi', '']) {
        const grid = identicon.gridFor(seed);
        assert.equal(grid.length, identicon.GRID_SIZE);
        for (const row of grid) {
            assert.equal(row.length, identicon.GRID_SIZE);
            assert.deepEqual(row, [...row].reverse());
        }
    }
});

test('màu ổn định theo seed và đúng định dạng HSL', () => {
    assert.match(identicon.colorFor('alice'), /^hsl\(\d{1,3} 65% 45%\)$/);
    assert.equal(identicon.colorFor('alice'), identicon.colorFor('alice'));
});

test('hai user khác nhau ra output khác nhau', () => {
    assert.notEqual(identicon.identiconSvg('alice'), identicon.identiconSvg('bob'));
    assert.notEqual(identicon.hashString('alice'), identicon.hashString('bob'));
});

test('input rỗng vẫn có output hợp lệ', () => {
    const svg = identicon.identiconSvg('');
    assert.match(svg, /^<svg /);
    assert.match(svg, /<rect /);
    assert.ok(identicon.gridFor('').flat().some(Boolean));
    assert.ok(identicon.identiconDataUri('').startsWith('data:image/svg+xml'));
});
