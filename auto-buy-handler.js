/**
 * Auto Buy Handler - Chỉ chạy khi có user mua
 * 
 * Xử lý tự động mua CTVM, UG, và Meows khi có user mua
 */

const db = require('./database');
const services = require('./services');
const ugProvider = require('./ug-provider');
const meowsBypass = require('./meows-bypass');

/**
 * Xử lý tự động mua CTVM khi có user mua
 */
async function handleCtvmPurchase(userId, inputData) {
    console.log(`[CTVM] User ${userId} is purchasing...`);
    
    try {
        const result = await services.withStockMessage(() => services.claimVmosTrial(inputData));
        
        if (!result.ok) {
            throw new Error(result.message || 'CTVM purchase failed');
        }
        
        console.log(`[CTVM] User ${userId} purchase successful`);
        
        return {
            ok: true,
            message: result.message,
            copyText: result.copyText,
        };
        
    } catch (error) {
        console.error(`[CTVM] Error for user ${userId}:`, error);
        throw error;
    }
}

/**
 * Xử lý tự động mua UG khi có user mua
 */
async function handleUgPurchase(userId, inputData, region = 'SG') {
    console.log(`[UG] User ${userId} is purchasing...`);
    
    try {
        const result = await ugProvider.buyUgPhoneWhenUserBuys(inputData, region, userId);
        
        if (!result.ok) {
            throw new Error(result.message || 'UG purchase failed');
        }
        
        console.log(`[UG] User ${userId} purchase successful`);
        
        return {
            ok: true,
            message: result.message,
            copyText: result.copyText,
        };
        
    } catch (error) {
        console.error(`[UG] Error for user ${userId}:`, error);
        throw error;
    }
}

/**
 * Xử lý tự động mua Meows khi có user mua
 */
async function handleMeowsPurchase(userId, groupId, quantity, subType) {
    console.log(`[Meows] User ${userId} is purchasing...`);
    
    try {
        const result = await meowsBypass.buyMeowsAccountWhenUserBuys(groupId, quantity, subType, userId);
        
        if (!result.ok) {
            throw new Error(result.message || 'Meows purchase failed');
        }
        
        console.log(`[Meows] User ${userId} purchase successful`);
        
        return {
            ok: true,
            message: result.message,
            accounts: result.accounts,
        };
        
    } catch (error) {
        console.error(`[Meows] Error for user ${userId}:`, error);
        throw error;
    }
}

/**
 * Xử lý tự động mua khi có user mua
 */
async function handleAutoBuy(userId, provider, inputData, options = {}) {
    console.log(`[AutoBuy] User ${userId} is purchasing ${provider}...`);
    
    try {
        let result;
        
        switch (provider.toUpperCase()) {
            case 'VM':
                // CTVM backend cho VMOS
                result = await handleCtvmPurchase(userId, inputData);
                break;
                
            case 'UG':
                // UG backend cho UGPhone
                result = await handleUgPurchase(userId, inputData, options.region || 'SG');
                break;
                
            case 'MEOWS':
                // Meows bypass
                result = await handleMeowsPurchase(userId, options.groupId, options.quantity, options.subType);
                break;
                
            default:
                throw new Error(`Unsupported provider: ${provider}`);
        }
        
        // Ghi log purchase
        await logPurchase(userId, provider, result);
        
        return result;
        
    } catch (error) {
        console.error(`[AutoBuy] Error for user ${userId}:`, error);
        throw error;
    }
}

/**
 * Ghi log purchase
 */
async function logPurchase(userId, provider, result) {
    try {
        const logData = {
            userId,
            provider,
            timestamp: new Date().toISOString(),
            success: result.ok,
            message: result.message,
            copyText: result.copyText,
            accounts: result.accounts,
        };
        
        // Lưu vào database
        await db.setKv(`auto_buy_log_${Date.now()}`, JSON.stringify(logData));
        
        console.log(`[AutoBuy] Logged purchase for user ${userId}:`, logData);
        
    } catch (error) {
        console.error('[AutoBuy] Error logging purchase:', error);
    }
}

/**
 * Kiểm tra và xử lý các pending purchases
 */
async function processPendingPurchases() {
    try {
        // Lấy danh sách pending purchases từ database
        const pendingPurchases = await getPendingPurchases();
        
        console.log(`[AutoBuy] Found ${pendingPurchases.length} pending purchases`);
        
        for (const purchase of pendingPurchases) {
            try {
                await handleAutoBuy(
                    purchase.userId,
                    purchase.provider,
                    purchase.inputData,
                    purchase.options
                );
                
                // Xóa purchase sau khi xử lý thành công
                await removePendingPurchase(purchase.id);
                
            } catch (error) {
                console.error(`[AutoBuy] Failed to process purchase ${purchase.id}:`, error);
                
                // KHÔNG retry lại — tránh spam gọi Meows và trừ coin lặp lại
                // Xóa đơn pending luôn, không để dang cho lần sau
                await removePendingPurchase(purchase.id);
            }
        }
        
    } catch (error) {
        console.error('[AutoBuy] Error processing pending purchases:', error);
    }
}

/**
 * Lấy danh sách pending purchases
 */
async function getPendingPurchases() {
    // Đây là ví dụ, cần implement theo cách lưu trữ thực tế
    const purchases = [];
    
    // Ví dụ: lấy từ database
    const keys = await db.getKeys('pending_purchase_*');
    
    for (const key of keys) {
        const data = await db.getKv(key);
        if (data) {
            purchases.push(JSON.parse(data));
        }
    }
    
    return purchases;
}

/**
 * Xóa pending purchase
 */
async function removePendingPurchase(id) {
    await db.deleteKv(`pending_purchase_${id}`);
}

/**
 * Thử lại pending purchase
 */
async function retryPendingPurchase(id, errorMessage) {
    // Lấy purchase data
    const data = await db.getKv(`pending_purchase_${id}`);
    if (!data) return;
    
    const purchase = JSON.parse(data);
    
    // Tăng retry count
    purchase.retryCount = (purchase.retryCount || 0) + 1;
    purchase.lastError = errorMessage;
    purchase.lastRetryAt = new Date().toISOString();
    
    // Nếu retry count > 3, xóa purchase
    if (purchase.retryCount > 3) {
        await removePendingPurchase(id);
        return;
    }
    
    // Lưu lại
    await db.setKv(`pending_purchase_${id}`, JSON.stringify(purchase));
    
    // Lên lịch retry sau 1 phút
    setTimeout(() => {
        processPendingPurchases();
    }, 60000);
}

/**
 * Thêm pending purchase
 */
async function addPendingPurchase(userId, provider, inputData, options = {}) {
    const id = Date.now().toString();
    const purchase = {
        id,
        userId,
        provider,
        inputData,
        options,
        createdAt: new Date().toISOString(),
        retryCount: 0,
    };
    
    await db.setKv(`pending_purchase_${id}`, JSON.stringify(purchase));
    
    console.log(`[AutoBuy] Added pending purchase for user ${userId}: ${id}`);
    
    return id;
}

// Export functions
module.exports = {
    handleAutoBuy,
    processPendingPurchases,
    addPendingPurchase,
    handleCtvmPurchase,
    handleUgPurchase,
    handleMeowsPurchase,
};

// Run periodically if this file is run directly — TẮT TẠM ĐỂ TRÁNH KHOÁ MUA MÁY MEOWS
if (require.main === module) {
    // Kiểm tra và xử lý pending purchases mỗi 30 giây
    // setInterval(processPendingPurchases, 30000);
    
    // console.log('Auto Buy Handler started...');
    
    // Chạy lần đầu
    // processPendingPurchases();
}