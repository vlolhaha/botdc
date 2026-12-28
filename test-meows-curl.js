/**
 * Test curl-cffi with Meows API
 */
'use strict';

const MeowsApiCurl = require('./meows-api-curl');

async function testMeowsCurl() {
    console.log('=== Testing curl-cffi with Meows API ===');
    
    // Cookie valid từ account của bạn
    const cookie = '.COOKIESECURITY=WARNING_DO_NOT_SHARE_THIS_ZXlKaGJHY2lPaUpJVXpVeE1pSXNJblI1Y0NJNklrMUZUMWRUSWl3aWRtVnlJam95TENKcmFXUWlPaUk1WWpkbFlUbGtOakUzTVdRNFkyRmtJbjAuZXlKMWFXUWlPaUkxWVRrelkyWmhaaTAzTlRRNExUUXlaakV0T0RKbE5TMHhNalF6TVRNNVlqVmxPV1FpTENKbGJXRnBiQ0k2SW5GMU5HNDFjMEJuYldGcGJDNWpiMjBpTENKcFlYUWlPakUzT1RnME5qRTBPRGd3T1RJc0ltVjRjQ0k2TVRjNU9UQTJOakk0T0RBNU1pd2libTl1WTJVaU9pSmpabUl6TVRBeFptRmpPV0prWkRFMk9EUmhaV1V5TUdZNU5UaGpPVFEwTW1OaU16UmpNR1JsWVRCaFlUY3dNemRsTWpRellqQmxNREl6WVROak5qSXpJaXdpYzJsa0lqb2lOMlUxT1RVeU56azJZekF5T0RWbU1UY3pNRGxsTm1SbU1XRmxPREkyWlRSaU4ySXpZbVkzTnpWa1lqSm1ZbVJrSWl3aVpXNTBJam9pYm1wcmNpMVlOWEZ0ZVRJNU5XWXpka2hoU0RGZlp5SXNJblpsY2lJNkluWXlJaXdpWkdWMmFXTmxJam9pZFc1cmJtOTNiaUlzSW1acGJtZGxjbkJ5YVc1MElqb2laRFkwWldGak1qZGxOekV4TWpBeE9UVTNZVGxsWWpKaUluMC5PekFnU0VvOS1DMG42dVBKWUY4OWd1TktlV19uX2RKYlJpcU1XYWFaaDFvLmlBS1UxZy1SMU9KU25RM0F2cHh5eXVtanFlbDVZMzVKM3dzbGNlX29FWkNETjNVZEw4bFZvMHJOYlE2a3gxTU5QQlNZd0wyTGJZY2tsZ2Mxd3dSQkFn';
    
    try {
        // Initialize curl API
        const curlApi = new MeowsApiCurl({
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        });
        
        // Set cookies
        curlApi.setCookies(cookie);
        
        // Test accounts API
        console.log('\n1. Testing accounts API...');
        const accounts = await curlApi.getAccounts();
        console.log(`✅ Found ${accounts.length} account groups`);
        
        // Find Gmail group
        const gmailGroups = accounts.filter(g => g.group_id === 24);
        console.log(`✅ Gmail groups: ${gmailGroups.length}`);
        
        if (gmailGroups.length > 0) {
            const selectedGroup = gmailGroups[0];
            console.log(`Selected: ${selectedGroup.service_name}`);
            console.log(`Stock: ${selectedGroup.count}`);
            console.log(`Price: ${selectedGroup.price}`);
            
            // Test buy API
            console.log('\n2. Testing buy API...');
            const buyResult = await curlApi.placeBuy(24, {
                quantity: 1,
                subType: selectedGroup.service_name
            });
            
            console.log(`✅ Order placed: ${buyResult.orderId}`);
            console.log(`   - Total price: ${buyResult.totalPrice} coins`);
            console.log(`   - Service: ${buyResult.service_name}`);
        }
        
        console.log('\n=== Test completed successfully! ===');
        
    } catch (error) {
        console.error('❌ Test failed:', error.message);
        console.error('Stack:', error.stack);
    }
}

// Run test
if (require.main === module) {
    testMeowsCurl();
}

module.exports = { testMeowsCurl };