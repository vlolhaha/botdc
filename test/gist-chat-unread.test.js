const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// gist-store require database -> cần file DB tạm, dù test chỉ dùng hàm thuần.
const TMP_DB = path.join(os.tmpdir(), `gist-unread-test-${process.pid}-${Date.now()}.json`);
process.env.LOCAL_DB_FILE = TMP_DB;
process.env.MARKETPLACE_DATA_DIR = path.dirname(TMP_DB);

const { unreadFromMessages } = require('../gist-store');

process.on('exit', () => { try { fs.rmSync(TMP_DB, { force: true }); } catch (e) { /* ignore */ } });

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute, 0)).toISOString();
const messages = [
    { id: 'm1', from: 'a', to: 'b', content: '1', createdAt: at(1) },
    { id: 'm2', from: 'b', to: 'a', content: '2', createdAt: at(2) },
    { id: 'm3', from: 'b', to: 'a', content: '3', createdAt: at(3) },
    { id: 'm4', from: 'a', to: 'b', content: '4', createdAt: at(4) },
    { id: 'm5', from: 'b', to: 'a', content: '5', createdAt: at(5) },
];

test('chưa đọc: đếm tin partner gửi sau lần reply cuối', () => {
    // a reply ở phút 4, sau đó b gửi phút 5 -> còn 1 tin chưa đọc.
    assert.equal(unreadFromMessages(messages, 'a', 'b', 0), 1);
    // b đã reply ở phút 5 (sau mọi tin của a) -> không còn unread.
    assert.equal(unreadFromMessages(messages, 'b', 'a', 0), 0);
    // Chưa có reply nào của b: m1 + m4 = 2 tin từ a.
    assert.equal(unreadFromMessages(messages.filter(m => m.from === 'a'), 'b', 'a', 0), 2);
});

test('đã đọc tới tin mới nhất: unread = 0, kể cả chưa reply', () => {
    const newest = Date.parse(at(5));
    assert.equal(unreadFromMessages(messages, 'a', 'b', newest), 0);
});

test('mốc đã đọc cũ hơn: tin mới hơn mốc vẫn tính unread', () => {
    const readAt = Date.parse(at(2));
    // a đọc tới phút 2, nhưng reply phút 4 đã là mốc cao hơn -> chỉ còn m5.
    assert.equal(unreadFromMessages(messages, 'a', 'b', readAt), 1);
    // Nếu chưa có reply nào, đọc tới phút 2 thì m3 + m5 còn unread.
    const noReply = messages.filter(m => m.from !== 'a');
    assert.equal(unreadFromMessages(noReply, 'a', 'b', readAt), 2);
});

test('hội thoại khác hoặc rỗng không ảnh hưởng', () => {
    assert.equal(unreadFromMessages([], 'a', 'b', 0), 0);
    assert.equal(unreadFromMessages(messages, 'a', 'c', 0), 0);
});
