const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const badges = require('../public/badge-utils');

test('badgeClass: đúng class theo loại badge', () => {
    assert.equal(badges.badgeClass({ type: 'admin' }), 'user-badge-admin');
    assert.equal(badges.badgeClass({ type: 'coin_top1' }), 'user-badge-coin_top1');
    assert.equal(badges.badgeClass({ type: 'link_top1' }), 'user-badge-link_top1');
    assert.equal(badges.badgeClass({ type: 'topup', tier: 'gold' }), 'user-badge-topup user-badge-tier-gold');
});

test('badgeClass: loại/tier lạ hoặc cố chèn class đều bị bỏ', () => {
    assert.equal(badges.badgeClass({ type: 'superadmin' }), '');
    assert.equal(badges.badgeClass({ type: 'topup', tier: 'platinum' }), 'user-badge-topup');
    assert.equal(badges.badgeClass({ type: 'admin onclick=alert(1)' }), '');
    assert.equal(badges.badgeClass(null), '');
});

test('chatClasses: nền chat theo từng loại badge + tier topup', () => {
    assert.deepEqual(badges.chatClasses({ type: 'admin' }), ['chat-bg-admin']);
    assert.deepEqual(badges.chatClasses({ type: 'coin_top1' }), ['chat-bg-coin']);
    assert.deepEqual(badges.chatClasses({ type: 'link_top1' }), ['chat-bg-link']);
    assert.deepEqual(badges.chatClasses({ type: 'topup', tier: 'diamond' }), ['chat-bg-topup', 'chat-tier-diamond']);
    assert.deepEqual(badges.chatClasses({ type: 'topup', tier: 'bogus' }), ['chat-bg-topup']);
    assert.deepEqual(badges.chatClasses(null), []);
});

test('safeColor: chỉ nhận mã màu hex hợp lệ', () => {
    assert.equal(badges.safeColor('#ffc107'), '#ffc107');
    assert.equal(badges.safeColor('#abc'), '#abc');
    assert.equal(badges.safeColor('red'), '');
    assert.equal(badges.safeColor('red; background:url(x)'), '');
    assert.equal(badges.safeColor(null), '');
});

test('badgeClass: mọi loại/tier trong allowlist đều map đúng tiền tố', () => {
    for (const type of badges.TYPES) {
        assert.match(badges.badgeClass({ type }), new RegExp(`^user-badge-${type}`));
    }
    for (const tier of badges.TOPUP_TIERS) {
        assert.equal(badges.badgeClass({ type: 'topup', tier }), `user-badge-topup user-badge-tier-${tier}`);
    }
});

test('chatClasses: mọi class sinh ra đều có CSS thật trong styles.css', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    const cases = [
        ...badges.TYPES.map(type => ({ type })),
        ...badges.TOPUP_TIERS.map(tier => ({ type: 'topup', tier })),
    ];
    for (const badge of cases) {
        const classes = badges.chatClasses(badge);
        assert.ok(classes.length > 0, `không có class cho ${JSON.stringify(badge)}`);
        for (const cls of classes) {
            assert.ok(css.includes(`.${cls}`), `thiếu CSS .${cls} cho ${JSON.stringify(badge)}`);
        }
    }
});

test('badgeClass: class tier topup sinh ra đều có CSS thật trong styles.css', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    for (const tier of badges.TOPUP_TIERS) {
        const cls = badges.badgeClass({ type: 'topup', tier }).split(' ').find(c => c.startsWith('user-badge-tier-'));
        assert.equal(cls, `user-badge-tier-${tier}`);
        assert.ok(css.includes(`.${cls}`), `thiếu CSS .${cls}`);
    }
});

test('styles.css có nền chat cho từng loại + tôn trọng reduced-motion', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    for (const cls of ['chat-bg-admin', 'chat-bg-topup', 'chat-bg-coin', 'chat-bg-link',
        'chat-tier-bronze', 'chat-tier-silver', 'chat-tier-gold', 'chat-tier-jade', 'chat-tier-ruby', 'chat-tier-diamond']) {
        assert.ok(css.includes(cls), `thiếu CSS .${cls}`);
    }
    assert.match(css, /prefers-reduced-motion[\s\S]*chat-bg-link/);
});
