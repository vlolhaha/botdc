/**
 * Chọn đúng 1 kênh Discord để gửi thông báo (không gửi mọi kênh, không DM hàng loạt).
 *
 * Thứ tự:
 * 1. ANNOUNCEMENT_CHANNEL_ID (env override, mặc định DEFAULT_ANNOUNCEMENT_CHANNEL_ID).
 * 2. Kênh text có tên chứa "thông báo"/"thong bao"/"announcement" (bỏ dấu),
 *    ưu tiên kênh có 📢.
 * 3. Không có -> webhook ANNOUNCEMENT_WEBHOOK_URL hoặc báo lỗi cụ thể.
 */

// Kênh thông báo mặc định của server; env ANNOUNCEMENT_CHANNEL_ID vẫn override.
const DEFAULT_ANNOUNCEMENT_CHANNEL_ID = '1583870901051596870';

/** ID kênh thông báo đang dùng: env (nếu có) hoặc mặc định. */
function announcementChannelId(value) {
    return String(value == null ? '' : value).trim() || DEFAULT_ANNOUNCEMENT_CHANNEL_ID;
}

/**
 * Bỏ dấu tiếng Việt, lowercase, đổi mọi ký tự phân cách (・, -, _, emoji...)
 * thành khoảng trắng để so tên kênh.
 */
function normalizeName(value) {
    return String(value == null ? '' : value)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function isAnnouncementName(name) {
    const normalized = normalizeName(name);
    return normalized.includes('thong bao') || normalized.includes('announcement');
}

/**
 * Chọn kênh từ danh sách { id, name }.
 * Kênh có id trong env được ưu tiên; sau đó theo tên, ưu tiên 📢.
 */
function pickAnnouncementChannel(channels, channelId = '') {
    const list = (Array.isArray(channels) ? channels : []).filter(Boolean);
    const wanted = String(channelId || '').trim();
    if (wanted) {
        const byId = list.find(ch => String(ch.id) === wanted);
        if (byId) return byId;
    }
    const candidates = list.filter(ch => isAnnouncementName(ch.name));
    if (!candidates.length) return null;
    return candidates.find(ch => String(ch.name).includes('📢')) || candidates[0];
}

/**
 * Quyết định đích gửi: { channel } | { webhook } | { error }.
 * `canSend` kiểm tra quyền gửi (mặc định coi như được).
 */
function chooseAnnouncementTarget({ channels = [], channelId = '', webhookUrl = '', canSend = () => true } = {}) {
    const wanted = announcementChannelId(channelId);
    const channel = pickAnnouncementChannel(channels, wanted);
    if (channel && canSend(channel)) return { channel };
    const webhook = String(webhookUrl || '').trim();
    if (webhook) return { webhook };
    if (channel) {
        return {
            error: `Kênh thông báo ${channel.name || wanted} (${wanted}) không gửi được: bot thiếu quyền Xem kênh/Gửi tin nhắn.`,
        };
    }
    return {
        error: `Không tìm thấy kênh thông báo ${wanted}: bot chưa vào server chứa kênh, ID sai hoặc kênh đã bị xoá. Đặt ANNOUNCEMENT_CHANNEL_ID, tạo kênh tên "thông báo" hoặc đặt ANNOUNCEMENT_WEBHOOK_URL.`,
    };
}

module.exports = {
    DEFAULT_ANNOUNCEMENT_CHANNEL_ID,
    announcementChannelId,
    normalizeName,
    isAnnouncementName,
    pickAnnouncementChannel,
    chooseAnnouncementTarget,
};
