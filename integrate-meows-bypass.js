/**
 * Tích hợp Meows Bypass với hệ thống
 * 
 * Cập nhật các file hiện tại để sử dụng Meows bypass
 */

const fs = require('fs');
const path = require('path');

// Cập nhật meows-shop.js để sử dụng bypass
const meowsShopPath = path.join(__dirname, 'meows-shop.js');
const meowsShopContent = fs.readFileSync(meowsShopPath, 'utf8');

// Thêm import cho meows-bypass
const updatedMeowsShopContent = meowsShopContent.replace(
    "const db = require('./database');\nconst services = require('./services');",
    "const db = require('./database');\nconst services = require('./services');\nconst meowsBypass = require('./meows-bypass');"
);

// Thay thế hàm apiRequest để sử dụng bypass
const newApiRequestFunction = `/**
 * Gọi API Meows với bypass bot detection.
 * Endpoint accounts có thể gọi công khai (vẫn gửi cookie nếu có);
 * mua/history bắt buộc dùng đúng cookie admin đã lưu, thiếu cookie thì báo lỗi ngay.
 */
async function apiRequest(pathname, {
    method = 'GET',
    body = null,
    auth = true,
    referer,
    timeout = 30000,
    includeReader = false,
    cooldownRetries = 2,
    sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
    // Sử dụng meows-bypass để tránh bị phát hiện là bot
    return await meowsBypass.callMeowsApi(pathname, {
        method,
        body,
        auth,
        referer,
        timeout,
        includeReader,
        cooldownRetries,
        sleep,
    });
}`;

// Thay thế hàm apiRequest cũ
const updatedMeowsShopContent2 = updatedMeowsShopContent.replace(
    /\/\*\*[\s\S]*?Gọi API Meows\. Endpoint accounts có thể gọi công khai \(vẫn gửi cookie nếu có\);\n \* mua\/history bắt buộc dùng đúng cookie admin đã lưu, thiếu cookie thì báo lỗi ngay\.\n \*\/[\s\S]*?async function apiRequest\(pathname, \{[\s\S]*?\} = \{\}\) \{[\s\S]*?\}/,
    newApiRequestFunction
);

// Thay thế hàm buyMeows để sử dụng bypass
const newBuyMeowsFunction = `/**
 * Mua account từ Meows khi có user mua (bypass bot detection)
 */
async function buyMeows(groupId, quantity, subType, userId) {
    return await meowsBypass.buyMeowsAccountWhenUserBuys(groupId, quantity, subType, userId);
}`;

// Thay thế hàm buyMeows cũ
const updatedMeowsShopContent3 = updatedMeowsShopContent2.replace(
    /\/\*\*[\s\S]*?Mua account từ Meows\. Trả \{ account, password, token, userId, copyText, details, message \}[\s\S]*?\} \*\/[\s\S]*?async function buyMeows\(groupId, quantity, subType, userId\) \{[\s\S]*?\}/,
    newBuyMeowsFunction
);

// Ghi lại file
fs.writeFileSync(meowsShopPath, updatedMeowsShopContent3);

console.log('Đã cập nhật meows-shop.js để sử dụng bypass');

// Cập nhật web.js để sử dụng meows bypass
const webPath = path.join(__dirname, 'web.js');
const webContent = fs.readFileSync(webPath, 'utf8');

// Thêm import cho meows-bypass
const updatedWebContent = webContent.replace(
    "const meowsShop = require('./meows-shop');",
    "const meowsShop = require('./meows-shop');\nconst meowsBypass = require('./meows-bypass');"
);

// Ghi lại file
fs.writeFileSync(webPath, updatedWebContent);

console.log('Đã cập nhật web.js để sử dụng meows bypass');

// Cập nhật server.js để sử dụng meows bypass
const serverPath = path.join(__dirname, 'server.js');
const serverContent = fs.readFileSync(serverPath, 'utf8');

// Thêm import cho meows-bypass
const updatedServerContent = serverContent.replace(
    "const meowsShop = require('./meows-shop');",
    "const meowsShop = require('./meows-shop');\nconst meowsBypass = require('./meows-bypass');"
);

// Ghi lại file
fs.writeFileSync(serverPath, updatedServerContent);

console.log('Đã cập nhật server.js để sử dụng meows bypass');

console.log('Hoàn thành tích hợp Meows bypass!');