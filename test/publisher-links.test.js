'use strict';
/**
 * Publisher link rút gọn: tạo → /p/:code vượt link → chuyển hướng về link gốc.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `publisher-links-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.DISABLE_BOT = '1';
delete process.env.RENDER_DOMAIN;

const db = require('../database');
const web = require('../web');
const publisher = require('../publisher');

const webUser = { id: 'pub-user', username: 'Publisher', discord_id: '' };

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

test('publisher: normalizeUrl chỉ chấp nhận http(s)', () => {
    assert.equal(publisher.normalizeUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
    assert.equal(publisher.normalizeUrl('http://example.com'), 'http://example.com/');
    assert.equal(publisher.normalizeUrl('javascript:alert(1)'), '');
    assert.equal(publisher.normalizeUrl('example.com'), '');
    assert.equal(publisher.normalizeUrl(''), '');
});

test('PUBLISHER API: tạo link → check → visit → danh sách → xoá', async () => {
    const created = await web.invokeApi('post', '/api/publisher/links', {
        webUser,
        body: { targetUrl: 'https://example.com/goal?x=1', title: 'Link test' },
    });
    assert.equal(created.ok, true);
    assert.ok(created.link && created.link.code);
    assert.match(created.link.url, /\/p\/[a-z0-9]+$/);
    assert.equal(created.link.targetUrl, 'https://example.com/goal?x=1');
    assert.equal(created.link.title, 'Link test');
    assert.equal(created.link.clicks, 0);

    const code = created.link.code;

    // Public visit (không cần login) ghi 1 lượt + trả link gốc để chuyển hướng.
    const visit = await web.invokeApi('post', '/api/publisher/visit', { body: { code } });
    assert.equal(visit.ok, true);
    assert.equal(visit.targetUrl, 'https://example.com/goal?x=1');
    assert.equal(visit.clicks, 1);

    const check = await web.invokeApi('post', '/api/publisher/check', { webUser, body: { sid: code } });
    assert.equal(check.found, true);
    assert.equal(check.clicks, 1);
    assert.equal(check.completed, true);

    const list = await web.invokeApi('get', '/api/publisher/links', { webUser });
    assert.equal(list.counts.total, 1);
    assert.equal(list.counts.clicksTotal, 1);
    assert.equal(list.links[0].code, code);

    await web.invokeApi('delete', '/api/publisher/links/:id', {
        webUser, params: { id: created.link.id },
    });

    const afterDelete = await web.invokeApi('post', '/api/publisher/check', { webUser, body: { sid: code } });
    assert.equal(afterDelete.found, false);

    const visitGone = await web.invokeApi('post', '/api/publisher/visit', { body: { code } }).catch(e => e);
    assert.match(visitGone.message || '', /không tồn tại/i);
});

test('PUBLISHER API: link gốc không hợp lệ bị từ chối', async () => {
    const err = await web.invokeApi('post', '/api/publisher/links', {
        webUser, body: { targetUrl: 'javascript:alert(1)' },
    }).catch(e => e);
    assert.equal(err.status, 400);
    assert.match(err.message, /http\(s\)/);
});

test('PUBLISHER API: không xoá được link của người khác', async () => {
    const created = await web.invokeApi('post', '/api/publisher/links', {
        webUser, body: { targetUrl: 'https://example.com/other' },
    });
    const other = { id: 'other-user', username: 'Other', discord_id: '' };
    const err = await web.invokeApi('delete', '/api/publisher/links/:id', {
        webUser: other, params: { id: created.link.id },
    }).catch(e => e);
    assert.equal(err.status, 404);
});

test('publisher: check nhận cả URL đầy đủ /p/<code>', async () => {
    const created = await web.invokeApi('post', '/api/publisher/links', {
        webUser, body: { targetUrl: 'https://example.com/full' },
    });
    const check = await publisher.check(`https://asynctas.cc.cd/p/${created.link.code}`);
    assert.equal(check.found, true);
    assert.equal(check.code, created.link.code);
});
