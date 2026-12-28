/**
 * Test UG Provider - Chỉ chạy khi có user mua
 * 
 * Script này để test UG provider khi có user mua
 */

const ugProvider = require('./ug-provider');

async function testUgProvider() {
    console.log('Testing UG Provider...');
    
    try {
        // Test API key
        const apiKey = await ugProvider.getUgApiKey();
        console.log('UG API Key:', apiKey ? 'Set' : 'Not set');
        
        if (!apiKey) {
            console.log('Please set UG API key in admin panel or environment variable');
            return;
        }
        
        // Test session cookie retrieval
        const testLocalStorage = '{"test": "data"}';
        console.log('Testing session cookie retrieval...');
        
        const cookieResult = await ugProvider.getUgSessionCookie(testLocalStorage);
        console.log('Cookie result:', cookieResult);
        
        if (cookieResult.ok) {
            console.log('Session cookie retrieved successfully');
            
            // Test trial purchase
            console.log('Testing trial purchase...');
            const trialResult = await ugProvider.buyUgTrial(cookieResult.cookie, 'SG');
            console.log('Trial result:', trialResult);
            
            if (trialResult.ok) {
                console.log('Trial purchase successful');
            } else {
                console.log('Trial purchase failed:', trialResult.message);
            }
        } else {
            console.log('Failed to retrieve session cookie:', cookieResult.message);
        }
        
    } catch (error) {
        console.error('Error testing UG Provider:', error);
    }
}

// Test khi có user mua (ví dụ)
async function simulateUserPurchase(userId, inputData, region = 'SG') {
    console.log(`Simulating user purchase for user ${userId}...`);
    
    try {
        const result = await ugProvider.buyUgPhoneWhenUserBuys(inputData, region, userId);
        console.log('Purchase result:', result);
        return result;
    } catch (error) {
        console.error('Error simulating user purchase:', error);
        throw error;
    }
}

// Run tests
if (require.main === module) {
    testUgProvider();
    
    // Simulate a user purchase
    setTimeout(() => {
        simulateUserPurchase('test-user-123', '{"test": "localStorage-data"}', 'SG')
            .then(() => console.log('User purchase simulation completed'))
            .catch(err => console.error('User purchase simulation failed:', err));
    }, 5000);
}

module.exports = {
    testUgProvider,
    simulateUserPurchase,
};