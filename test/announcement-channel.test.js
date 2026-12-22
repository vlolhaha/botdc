const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DEFAULT_ANNOUNCEMENT_CHANNEL_ID,
    announcementChannelId,
    normalizeName,
    isAnnouncementName,
    pickAnnouncementChannel,
    chooseAnnouncementTarget,
} = require('../announcement-channel');

const channels = [
    { id: '1', name: 'general' },
    { id: '2', name: '📢・thông-báo' },
    { id: '3', name: 'thong bao khac' },
    { id: '4', name: 'announcements' },
];

test('normalizeName: bỏ dấu tiếng Việt, lowercase', () => {
    assert.equal(normalizeName('📢・Thông Báo'), 'thong bao');
    assert.equal(normalizeName('ĐẶC BIỆT'), 'dac biet');
});

test('isAnnouncementName: nhận thông báo/announcement', () => {
    assert.equal(isAnnouncementName('📢・thông-báo'), true);
    assert.equal(isAnnouncementName('thong bao'), true);
    assert.equal(isAnnouncementName('Announcements'), true);
    assert.equal(isAnnouncementName('general'), false);
});

test('pick: ưu tiên env id, rồi theo tên, ưu tiên 📢', () => {
    assert.equal(pickAnnouncementChannel(channels, '1').id, '1');
    // env id không tồn tại -> theo tên, kênh 📢 thắng
    assert.equal(pickAnnouncementChannel(channels, '999').id, '2');
    // không có 📢 -> kênh đầu tiên khớp tên
    assert.equal(pickAnnouncementChannel([{ id: '5', name: 'thong bao A' }, { id: '6', name: 'announcement B' }]).id, '5');
    assert.equal(pickAnnouncementChannel([{ id: '1', name: 'general' }]), null);
});

test('channel id: mặc định khi env trống, env vẫn override', () => {
    assert.equal(DEFAULT_ANNOUNCEMENT_CHANNEL_ID, '1583870901051596870');
    assert.equal(announcementChannelId(''), DEFAULT_ANNOUNCEMENT_CHANNEL_ID);
    assert.equal(announcementChannelId(null), DEFAULT_ANNOUNCEMENT_CHANNEL_ID);
    assert.equal(announcementChannelId('123'), '123');
});

test('choose target: env > tên > webhook > lỗi', () => {
    const env = chooseAnnouncementTarget({ channels, channelId: '1', webhookUrl: 'https://wh.test' });
    assert.equal(env.channel.id, '1');

    const byName = chooseAnnouncementTarget({ channels, webhookUrl: 'https://wh.test' });
    assert.equal(byName.channel.id, '2');

    const webhook = chooseAnnouncementTarget({ channels: [], webhookUrl: 'https://wh.test' });
    assert.equal(webhook.webhook, 'https://wh.test');

    const noPermission = chooseAnnouncementTarget({
        channels, webhookUrl: 'https://wh.test', canSend: () => false,
    });
    assert.equal(noPermission.webhook, 'https://wh.test');

    const error = chooseAnnouncementTarget({ channels: [] });
    assert.match(error.error, /Không tìm thấy kênh thông báo 1583870901051596870/);
});
