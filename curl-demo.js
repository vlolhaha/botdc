/**
 * Demo: Using curl-cffi for better rate limit handling with Meows API
 */
'use strict';

const MeowsApiCurl = require('./meows-api-curl');

async function demoCurlUsage() {
    console.log('=== curl-cffi Demo for Meows API ===');
    
    // Cookie valid từ account của bạn
    const cookie = '.COOKIESECURITY=WARNING_DO_NOT_SHARE_THIS_ZXlKaGJHY2lPaUpJVXpVeE1pSXNJblI1Y0NJNklrMUZUMWRUSWl3aWRtVnlJam95TENKcmFXUWlPaUk1WWpkbFlUbGtOakUzTVdRNFkyRmtJbjAuZXlKMWFXUWlPaUkxWVRrelkyWmhaaTAzTlRRNExUUXlaakV0T0RKbE5TMHhNalF6TVRNNVlqVmxPV1FpTENKbGJXRnBiQ0k2SW5GMU5HNDFjMEJuYldGcGJDNWpiMjBpTENKcFlYUWlPakUzT1RnME5qRTBPRGd3T1RJc0ltVjRjQ0k2TVRjNU9UQTJOakk0T0RBNU1pd2libTl1WTJVaU9pSmpabUl6TVRBeFptRmpPV0prWkRFMk9EUmhaV1V5TUdZNU5UaGpPVFEwTW1OaU16UmpNR1JsWVRCaFlUY3dNemRsTWpRellqQmxNREl6WVROak5qSXpJaXdpYzJsa0lqb2lOMlUxT1RVeU56azJZekF5T0RWbU1UY3pNRGxsTm1SbU1XRmxPREkyWlRSaU4ySXpZbVkzTnpWa1lqSm1ZbVJrSWl3aVpXNTBJam9pYm1wcmNpMVlOWEZ0ZVRJNU5XWXpka2hoU0RGZlp5SXNJblpsY2lJNkluWXlJaXdpWkdWMmFXTmxJam9pZFc1cmJtOTNiaUlzSW1acGJtZGxjbkJ5YVc1MElqb2laRFkwWldGak1qZGxOekV4TWpBeE9UVTNZVGxsWWpKaUluMC5PekFnU0VvOS1DMG42dVBKWUY4OWd1TktlV19uX2RKYlJpcU1XYWFaaDFvLmlBS1UxZy1SMU9KU25RM0F2cHh5eXVtanFlbDVZMzVKM3dzbGNlX29FWkNETjNVZEw4bFZvMHJOYlE2a3gxTU5QQlNZd0wyTGJZY2tsZ2Mxd3dSQkFn';
    
    // Cloudflare session ID từ trình duyệt
    const cfSessionId = 'cfcfce0b-d7e0-4194-964d-5c422b18c4da';
    
    // Initialize curl API
    const curlApi = new MeowsApiCurl({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        cfSessionId: cfSessionId
    });
    
    // Set cookies
    curlApi.setCookies(cookie);
    
    try {
        // Demo 1: Get accounts (no rate limit expected)
        console.log('\n1. Getting accounts...');
        const accounts = await curlApi.getAccounts();
        console.log(`✅ Found ${accounts.length} account groups`);
        
        // Find Gmail group
        const gmailGroups = accounts.filter(g => g.group_id === 24);
        console.log(`✅ Gmail groups: ${gmailGroups.length}`);
        
        for (const group of gmailGroups) {
            console.log(`   - ${group.service_name}: ${group.count} accounts @ ${group.price} coins`);
        }
        
        // Demo 2: Place buy order
        if (gmailGroups.length > 0) {
            console.log('\n2. Placing buy order...');
            const selectedGroup = gmailGroups[0];
            const buyResult = await curlApi.placeBuy(24, {
                quantity: 1,
                subType: selectedGroup.service_name
            });
            
            console.log(`✅ Order placed: ${buyResult.orderId}`);
            console.log(`   - Total price: ${buyResult.totalPrice} coins`);
            console.log(`   - Service: ${buyResult.service_name}`);
            
            // Demo 3: Wait for order completion
            console.log('\n3. Waiting for order completion...');
            const orderResult = await curlApi.waitForOrder(
                buyResult.orderId, 
                1, 
                { timeoutMs: 30000, intervalMs: 2000 }
            );
            
            if (orderResult.ready) {
                console.log(`✅ Order completed! Got ${orderResult.accounts.length} accounts`);
                console.log('   First account:', orderResult.accounts[0]);
            } else {
                console.log('⏳ Order still pending...');
                console.log('   Got', orderResult.accounts.length, 'accounts so far');
            }
        }
        
        // Demo 4: Rate limit test (should not happen with curl-cffi)
        console.log('\n4. Testing rate limit behavior...');
        const startTime = Date.now();
        for (let i = 0; i < 3; i++) {
            const result = await curlApi.placeBuy(24, {
                quantity: 1,
                subType: 'Gmail Domain 🔥 live random 10 min - 24h 🔥Trùng dv🔥'
            });
            console.log(`   Request ${i + 1}: Order ${result.orderId}`);
        }
        const endTime = Date.now();
        console.log(`✅ All requests completed in ${(endTime - startTime) / 1000} seconds`);
        
        console.log('\n=== Demo completed successfully! ===');
        
    } catch (error) {
        console.error('❌ Demo failed:', error.message);
        console.error('Stack:', error.stack);
    }
}

// Run demo
if (require.main === module) {
    demoCurlUsage();
}

module.exports = { demoCurlUsage };