const { test } = require('node:test');
const assert = require('node:assert/strict');

const twofa = require('../twofa');

test('buildOtpauthUri: account thường đúng chuẩn otpauth', () => {
    const uri = twofa.buildOtpauthUri({ secret: 'JBSWY3DPEHPK3PXP', account: 'alice' });
    assert.equal(
        uri,
        'otpauth://totp/ASYNCTAS:alice?secret=JBSWY3DPEHPK3PXP&issuer=ASYNCTAS&algorithm=SHA1&digits=6&period=30',
    );
});

test('buildOtpauthUri: account có ký tự đặc biệt được encode đúng', () => {
    const uri = twofa.buildOtpauthUri({ secret: 'JBSWY3DPEHPK3PXP', account: 'Nguyễn Văn A@example.com' });
    assert.ok(uri.startsWith('otpauth://totp/ASYNCTAS:Nguy%E1%BB%85n%20V%C4%83n%20A%40example.com?'));
    // Không encode hỏng dấu hai chấm phân cách issuer/account.
    assert.equal(uri.split('?')[0].split(':').length, 3);
});

test('buildOtpauthUri: issuer tuỳ chọn + secret được chuẩn hoá base32', () => {
    const uri = twofa.buildOtpauthUri({ secret: 'jbsw y3dp-ehpk 3pxp', account: 'bob', issuer: 'My App' });
    assert.ok(uri.startsWith('otpauth://totp/My%20App:bob?'));
    assert.match(uri, /[?&]secret=JBSWY3DPEHPK3PXP/);
    assert.match(uri, /[?&]issuer=My\+App&/);
});
