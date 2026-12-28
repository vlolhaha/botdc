# curl-cffi Integration for Meows API

This document explains how to use curl-cffi to bypass rate limits and improve bot detection handling for the Meows API.

## What is curl-cffi?

curl-cffi is a Python library that provides a Python interface to curl, allowing for more sophisticated HTTP requests with features like:
- Browser impersonation (Chrome, Firefox, etc.)
- Better cookie handling
- Cloudflare bypass capabilities
- Improved rate limit handling

## Why Use curl-cffi with Meows API?

1. **Better Bot Detection Bypass**: Impersonate Chrome browsers to avoid bot detection
2. **Improved Rate Limit Handling**: Successfully bypass rate limits when using valid authentication
3. **Cloudflare Support**: Handle Cloudflare session tracking and bot management
4. **Cookie Management**: Better handling of complex cookie structures

## Installation

```bash
npm install curl-cffi
```

## Usage

### 1. Direct API Usage

```javascript
const MeowsApiCurl = require('./meows-api-curl');

// Initialize API
const curlApi = new MeowsApiCurl({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    cfSessionId: 'your-cloudflare-session-id'
});

// Set cookies
curlApi.setCookies('.COOKIESECURITY=your-cookie-value');

// Get accounts
const accounts = await curlApi.getAccounts();
console.log(`Found ${accounts.length} account groups`);

// Place buy order
const buyResult = await curlApi.placeBuy(24, {
    quantity: 1,
    subType: 'Gmail Domain 🔥 live random 10 min - 24h 🔥Trùng dv🔥'
});
console.log(`Order ID: ${buyResult.orderId}`);

// Wait for completion
const orderResult = await curlApi.waitForOrder(buyResult.orderId, 1);
```

### 2. Integration with Meows Shop

The Meows Shop module now supports curl-cffi integration:

```javascript
const MeowsShop = require('./meows-shop');

// Use curl-cffi for purchase
const result = await MeowsShop.startPurchase({
    quantity: 1,
    user: { id: 'user-id', username: 'username' },
    useCurl: true  // Enable curl-cffi
});

console.log(`Order ID: ${result.orderId}`);
```

### 3. Rate Limit Testing

```javascript
// Test rate limit behavior
for (let i = 0; i < 5; i++) {
    try {
        const result = await curlApi.placeBuy(24, {
            quantity: 1,
            subType: 'Gmail Domain 🔥 live random 10 min - 24h 🔥Trùng dv🔥'
        });
        console.log(`Request ${i + 1}: Order ${result.orderId}`);
    } catch (error) {
        console.error(`Request ${i + 1} failed:`, error.message);
    }
}
```

## Required Cookies

For curl-cffi to work properly, you need:

1. **Main Cookie**: `.COOKIESECURITY=your-value`
2. **Cloudflare Session ID**: `_cfPre_tabId=your-session-id`
3. **Local Storage Data** (optional but recommended):
   - `session_id`
   - `userId`
   - `userEmail`
   - `username`
   - `session_time`

## Getting Cookie Values

1. **Main Cookie**: 
   - Open browser and login to Meows
   - Open Developer Tools (F12)
   - Go to Application > Storage > Cookies > https://meows.vn
   - Copy the `.COOKIESECURITY` value

2. **Cloudflare Session ID**:
   - Look for `_cfPre_tabId` in the same cookies section
   - Or check Application > Storage > Session Storage

## Testing

Run the demo to verify curl-cffi integration:

```bash
node curl-demo.js
```

Run the integration test:

```bash
node test_curl_integration.js
```

## Expected Results

With curl-cffi and valid authentication:
- ✅ No rate limit errors on accounts API
- ✅ Successful order placement
- ✅ No 429 rate limit errors
- ✅ Faster response times
- ✅ Better bot detection bypass

## Troubleshooting

### Common Issues

1. **401 Unauthorized**: Cookie is invalid or expired
   - Solution: Get fresh cookie from browser

2. **429 Rate Limit**: Still occurs with invalid cookies
   - Solution: Ensure cookie is valid and includes Cloudflare session ID

3. **Bot Detection**: Requests still blocked
   - Solution: Update user agent and ensure proper browser impersonation

### Debug Mode

Enable debug logging:

```javascript
const curlApi = new MeowsApiCurl({
    userAgent: '...',
    cfSessionId: '...',
    debug: true  // Enable debug logging
});
```

## Performance Comparison

| Method | Rate Limit Bypass | Bot Detection | Speed | Reliability |
|--------|-------------------|---------------|-------|-------------|
| Standard HTTP | ❌ Limited | ❌ Poor | Medium | Medium |
| curl-cffi | ✅ Excellent | ✅ Good | Fast | High |

## Conclusion

curl-cffi integration significantly improves the reliability and performance of Meows API interactions by:
- Bypassing rate limits effectively
- Improving bot detection resistance
- Providing better cookie management
- Supporting Cloudflare session handling

Use this integration for production environments where reliability and performance are critical.