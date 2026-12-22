const { test } = require('node:test');
const assert = require('node:assert/strict');

const qr = require('../public/qrcode');

const OTpauth = 'otpauth://totp/ASYNCTAS:alice?secret=JBSWY3DPEHPK3PXP&issuer=ASYNCTAS&algorithm=SHA1&digits=6&period=30';

test('matrix: deterministic cho cùng input', () => {
    assert.deepEqual(qr.matrix(OTpauth), qr.matrix(OTpauth));
    assert.deepEqual(qr.matrix('https://asynctas.cc.cd'), qr.matrix('https://asynctas.cc.cd'));
});

test('matrix: input khác nhau ra ma trận khác nhau', () => {
    assert.notDeepEqual(qr.matrix('alice'), qr.matrix('bob'));
});

test('matrix: kích thước hợp lệ, toàn boolean, có 3 finder pattern góc', () => {
    const m = qr.matrix(OTpauth);
    const size = m.length;
    assert.ok(size >= 21 && (size - 17) % 4 === 0);
    assert.ok(m.every(row => row.length === size && row.every(v => typeof v === 'boolean')));
    // Finder 7x7: viền đen, vành trắng, tâm 3x3 đen.
    const finderAt = (row, col) => {
        for (let y = 0; y < 7; y += 1) {
            for (let x = 0; x < 7; x += 1) {
                const expected = Math.max(Math.abs(y - 3), Math.abs(x - 3)) !== 2;
                if (m[row + y][col + x] !== expected) return false;
            }
        }
        return true;
    };
    assert.equal(finderAt(0, 0), true);
    assert.equal(finderAt(0, size - 7), true);
    assert.equal(finderAt(size - 7, 0), true);
});

test('toSvg: có svg + path, kích thước theo option', () => {
    const svg = qr.toSvg('hello', { size: 120, margin: 4 });
    assert.match(svg, /^<svg /);
    assert.match(svg, /<path d="M/);
    assert.match(svg, /width="120" height="120"/);
});

test('input rỗng vẫn tạo QR hợp lệ', () => {
    const m = qr.matrix('');
    assert.ok(m.length >= 21);
    assert.match(qr.toSvg(''), /^<svg /);
});
