const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DB tạm để test không ghi vào data/local-db.json (database.js đọc env lúc require).
const TMP_DB = path.join(os.tmpdir(), `user-search-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;

const db = require('../database');
const web = require('../web');
const userSearch = require('../user-search');

after(() => {
    try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ }
});

let seq = 0;
async function makeUser({ username, discordId = null } = {}) {
    seq += 1;
    const user = {
        id: `us-${seq}`,
        username,
        password_hash: 'x',
        link_token: `${String(seq).padStart(8, '0')}`.repeat(8).slice(0, 64),
        discord_id: discordId,
    };
    await db.createWebUser(user);
    return db.getWebUserById(user.id);
}

function search(webUser, q) {
    return web.invokeApi('get', '/api/users/search', { webUser, query: { q } });
}

test('endpoint user thường chỉ trả { id, username, label } - không lộ dữ liệu admin', async () => {
    const self = await makeUser({ username: 'self_user' });
    const target = await makeUser({ username: 'Nguyễn Văn A', discordId: '910000000000000123' });

    // Lọc mờ: bỏ dấu + lowercase ở tầng chấm điểm (normalizeText).
    assert.equal(userSearch.normalizeText('Nguyễn Văn A'), 'nguyen van a');
    const data = await search(self, 'Nguyễn');
    const hit = data.results.find(item => item.username === 'Nguyễn Văn A');
    assert.ok(hit, 'phải tìm được username theo query');
    assert.deepEqual(Object.keys(hit).sort(), ['id', 'label', 'username']);
    assert.equal(hit.id, 'Nguyễn Văn A'); // đúng giá trị POST /api/transfers nhận
    assert.equal(hit.label, '@Nguyễn Văn A');

    // Không được lộ Discord ID / email / số dư / hash.
    const raw = JSON.stringify(data);
    assert.equal(raw.includes('910000000000000123'), false);
    assert.equal(raw.includes('password_hash'), false);
    assert.equal(raw.includes('discord'), false);
    assert.ok(target.id);
});

test('query rỗng: không trả gợi ý', async () => {
    const self = await makeUser({ username: 'empty_q_user' });
    assert.deepEqual((await search(self, '')).results, []);
    assert.deepEqual((await search(self, '   ')).results, []);
    assert.deepEqual((await search(self, 'a')).results, []);
});

test('query rác / ký tự đặc biệt: không lỗi, không lộ user', async () => {
    const self = await makeUser({ username: 'junk_query_user' });
    for (const q of ['<script>alert(1)</script>', '%%%', '()*,', '&&&&', '😀😀']) {
        const data = await search(self, q);
        assert.deepEqual(data.results, [], `query rác phải rỗng: ${q}`);
    }
});

test('không enumerate qua Discord ID và không gợi ý chính mình', async () => {
    const self = await makeUser({ username: 'enumerate_self', discordId: '920000000000000456' });
    await makeUser({ username: 'hidden_target', discordId: '920000000000000789' });

    // Query trúng Discord ID (cả của mình) không trả gì.
    assert.deepEqual((await search(self, '920000000000000789')).results, []);
    assert.deepEqual((await search(self, '920000000000000456')).results, []);

    // Query theo username không trả chính mình.
    const mine = await search(self, 'enumerate_self');
    assert.equal(mine.results.some(item => item.username === 'enumerate_self'), false);
});

test('giới hạn 10 kết quả', async () => {
    const self = await makeUser({ username: 'limit_self' });
    for (let i = 0; i < 15; i += 1) await makeUser({ username: `limit_target_${String(i).padStart(2, '0')}` });
    const data = await search(self, 'limit_target');
    assert.equal(data.results.length, 10);
});

test('rate limit: user thường không thể dò hàng loạt', async () => {
    const self = await makeUser({ username: 'ratelimit_self' });
    for (let i = 0; i < 30; i += 1) await search(self, `ab${i}`);
    await assert.rejects(
        () => search(self, 'ab99'),
        (error) => error.status === 429,
    );
});

test('chuyển coin tới username vẫn chạy như cũ (sau khi picker điền username)', async () => {
    const sender = await makeUser({ username: 'sender_user' });
    const receiver = await makeUser({ username: 'receiver_user' });
    await db.updateCoins(`web_${sender.id}`, 500);

    const data = await web.invokeApi('post', '/api/transfers', {
        webUser: sender,
        body: { to: 'receiver_user', amount: 100 },
    });
    assert.equal(data.ok, true);
    assert.equal(data.fee, 5); // 5%
    assert.equal(data.received, 95);
    assert.equal(await db.getCoins(`web_${sender.id}`), 400);
    assert.equal(await db.getCoins(`web_${receiver.id}`), 95);
});
