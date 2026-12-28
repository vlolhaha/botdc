# Auto Buy System - Hướng dẫn sử dụng

## Tổng quan

Auto Buy System được thiết kế để tự động mua cloud devices (CTVM, UG, Meows) khi có user mua, tránh bị phát hiện là bot.

## Các thành phần chính

### 1. CTVM Provider
- **File**: `services.js` (hàm `claimVmosTrial`)
- **Backend**: CTVM
- **Tính năng**: 
  - Manual captcha solving
  - Hỗ trợ VMOS claims
  - Định dạng: `email|password`

### 2. UG Provider
- **File**: `ug-provider.js`
- **Backend**: UG
- **Tính năng**:
  - Cookie-based authentication
  - Hỗ trợ UGPhone trials
  - Định dạng: Local Storage data
  - Chỉ chạy khi có user mua

### 3. Meows Bypass
- **File**: `meows-bypass.js`
- **Backend**: Meows
- **Tính năng**:
  - Proxy rotation
  - User-agent rotation
  - Bypass bot detection
  - Chỉ chạy khi có user mua

### 4. Auto Buy Handler
- **File**: `auto-buy-handler.js`
- **Tính năng**:
  - Xử lý tự động mua khi có user mua
  - Quản lý pending purchases
  - Retry mechanism
  - Logging

## Cấu hình

### 1. API Keys

#### CTVM API Key
- Địa điểm: Admin panel → API key CTVM (claim VMOS)
- Environment variable: `CTVM_API_KEY`
- Cách lấy: Từ CTVM dashboard

#### UG API Key
- Địa điểm: Admin panel → API key UG (UGPhone)
- Environment variable: `UG_API_KEY`
- Cách lấy: Từ UG dashboard

### 2. Cookies

#### Meows Cookie
- Địa điểm: Admin panel → Cookie dịch vụ nhanh
- Cách lấy: Từ Meows website

## Sử dụng

### 1. Web Interface

#### Mua Cloud
1. Vào trang Buy Device
2. Chọn provider và backend:
   - VMOS: Hanami hoặc CTVM
   - UGPhone: Hanami hoặc UG
3. Nhập dữ liệu:
   - VMOS: `email|password`
   - UGPhone: Local Storage data
4. Bấm "Mua Cloud"

#### Admin Panel
1. Cấu hình API keys:
   - CTVM API Key
   - UG API Key
2. Cấu hình cookies:
   - Meows Cookie
3. Theo dõi status

### 2. Discord Commands

#### /buycloud
```
/buycloud provider: VM_CTVM
/server: SG
/lay_link_share: false
```

#### /reg
```
/reg:vmos (CTVM)
/reg:ug (UG)
```

### 3. Auto Buy Handler

#### Xử lý pending purchases
```javascript
const autoBuyHandler = require('./auto-buy-handler');

// Xử lý pending purchases
await autoBuyHandler.processPendingPurchases();

// Thêm pending purchase
await autoBuyHandler.addPendingPurchase(
    'user-id',
    'VM',
    'email|password',
    { region: 'SG' }
);
```

## Bảo mật

### 1. Bot Detection Prevention

#### User-Agent Rotation
- Sử dụng nhiều user-agents khác nhau
- Rotation giữa các requests

#### Proxy Rotation
- Sử dụng nhiều proxies khác nhau
- Rotation giữa các requests

#### Timing
- Random delays giữa các requests
- Avoid pattern recognition

### 2. Data Protection

#### API Keys
- Lưu trong database hoặc environment variables
- Không hardcode trong code
- Regular rotation

#### Cookies
- Lưu trong database
- Regular update
- Secure storage

## Debugging

### 1. Logs

#### Auto Buy Logs
- Location: Database → `auto_buy_log_*`
- Format: JSON
- Contains: userId, provider, success/failure, error messages

#### Pending Purchases
- Location: Database → `pending_purchase_*`
- Format: JSON
- Contains: purchase details, retry count, error messages

### 2. Debug Commands

#### Test CTVM
```javascript
const result = await services.claimVmosTrial('email|password');
console.log(result);
```

#### Test UG
```javascript
const result = await ugProvider.buyUgPhoneWhenUserBuys('localStorage-data', 'SG', 'user-id');
console.log(result);
```

#### Test Meows
```javascript
const result = await meowsBypass.buyMeowsAccountWhenUserBuys(24, 1, 'Gmail thường', 'user-id');
console.log(result);
```

## Troubleshooting

### 1. Common Issues

#### CTVM Issues
- **Error**: "API key không hợp lệ"
- **Solution**: Kiểm tra API key trong admin panel

#### UG Issues
- **Error**: "Session cookie không hợp lệ"
- **Solution**: Kiểm tra Local Storage data

#### Meows Issues
- **Error**: "Cloudflare protection"
- **Solution**: Kiểm tra proxy và user-agent rotation

### 2. Performance Issues

#### Slow Response
- **Solution**: Tăng timeout values
- **Solution**: Số lượng concurrent requests

#### High CPU Usage
- **Solution**: Giảm số lượng retries
- **Solution**: Tăng delays giữa requests

## Best Practices

### 1. Rate Limiting
- Sử dụng rate limiting cho các API calls
- Avoid hitting rate limits

### 2. Error Handling
- Implement retry mechanism
- Log all errors
- Monitor success/failure rates

### 3. Security
- Regular API key rotation
- Secure cookie storage
- Monitor for suspicious activity

### 4. Monitoring
- Monitor success rates
- Track error patterns
- Set up alerts for failures

## Tương lai

### 1. Features to Add
- More provider support
- Advanced bot detection prevention
- Analytics dashboard
- Automated scaling

### 2. Improvements
- Better error handling
- More efficient retry mechanism
- Enhanced logging
- Performance optimization

## Liên hệ

- Email: support@example.com
- Discord: support server
- Documentation: https://docs.example.com