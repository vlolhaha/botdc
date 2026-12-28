/**
 * Meows API wrapper using curl-cffi for better rate limit handling
 */
'use strict';

const CurlRequest = require('./curl-request');

class MeowsApiCurl {
    constructor(options = {}) {
        this.curl = new CurlRequest(options);
        this.apiBase = String(process.env.MEOWS_SHOP_API_BASE || 'https://meows.vn').replace(/\/+$/, '');
        
        // Cloudflare session handling
        this.cfSessionId = options.cfSessionId || '';
        this.userAgent = options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    }

    /**
     * Set cookies for authentication
     */
    setCookies(cookies) {
        if (!this.curl.options.headers) {
            this.curl.options.headers = {};
        }
        this.curl.options.headers.Cookie = cookies;
    }

    /**
     * Set Cloudflare session ID
     */
    setCfSessionId(cfSessionId) {
        this.cfSessionId = cfSessionId;
        if (cfSessionId) {
            this.curl.options.headers['_cfPre_tabId'] = cfSessionId;
        }
    }

    /**
     * Get accounts with curl-cffi
     */
    async getAccounts(options = {}) {
        const url = `${this.apiBase}/api/accounts`;
        const headers = {
            'User-Agent': this.userAgent,
            'Accept': 'application/json, text/plain, */*',
            'Origin': this.apiBase,
            'Referer': `${this.apiBase}/client/account`
        };

        const response = await this.curl.get(url, { headers });
        
        if (!response.ok) {
            throw new Error(`Failed to get accounts: ${response.status} ${response.statusText}`);
        }

        return response.data;
    }

    /**
     * Place buy order with curl-cffi
     */
    async placeBuy(groupId, data, options = {}) {
        const url = `${this.apiBase}/api/buy/${groupId}`;
        const headers = {
            'User-Agent': this.userAgent,
            'Accept': 'application/json, text/plain, */*',
            'Content-Type': 'application/json',
            'Origin': this.apiBase,
            'Referer': `${this.apiBase}/client/account`
        };

        console.log('Placing buy order for:', data.subType);
        console.log('Cookies set:', this.curl.options.headers?.Cookie);
        
        const response = await this.curl.post(url, data, { 
            headers,
            ...options 
        });

        console.log('Buy response status:', response.status);
        console.log('Buy response data:', response.data);

        if (!response.ok) {
            if (response.status === 429) {
                throw new Error(`Rate limited: ${response.text}`);
            }
            throw new Error(`Failed to place order: ${response.status} ${response.statusText} - ${response.text}`);
        }

        return response.data;
    }

    /**
     * Get order history with curl-cffi
     */
    async getOrderHistory(orderId, options = {}) {
        const encodedId = encodeURIComponent(orderId);
        const url = `${this.apiBase}/api/history-order-accounts/${encodedId}`;
        const headers = {
            'User-Agent': this.userAgent,
            'Accept': 'application/json, text/plain, */*',
            'Origin': this.apiBase,
            'Referer': `${this.apiBase}/client/history/order/${encodedId}`
        };

        const response = await this.curl.get(url, { headers, ...options });
        
        if (!response.ok) {
            throw new Error(`Failed to get order history: ${response.status} ${response.statusText}`);
        }

        return response.data;
    }

    /**
     * Parse accounts from history response
     */
    parseAccountsFromHistory(data) {
        const rows = Array.isArray(data) ? data : (data && data.data ? data.data : []);
        const accounts = [];

        for (const row of rows) {
            const accountInfo = row.account_info || row.account;
            if (accountInfo) {
                if (Array.isArray(accountInfo)) {
                    accounts.push(...accountInfo);
                } else if (typeof accountInfo === 'object') {
                    accounts.push(accountInfo.email || accountInfo.account || accountInfo);
                } else {
                    accounts.push(accountInfo);
                }
            }
        }

        return accounts.filter(Boolean);
    }

    /**
     * Wait for order completion with curl-cffi
     */
    async waitForOrder(orderId, expectedCount, options = {}) {
        const { timeoutMs = 30000, intervalMs = 1200 } = options;
        const deadline = Date.now() + timeoutMs;
        let lastResult = { rows: [], accounts: [] };

        while (Date.now() < deadline) {
            try {
                const history = await this.getOrderHistory(orderId);
                const accounts = this.parseAccountsFromHistory(history);
                
                lastResult = { 
                    rows: Array.isArray(history) ? history : (history && history.data ? history.data : []),
                    accounts,
                    data: history
                };

                if (accounts.length >= expectedCount) {
                    return { 
                        ready: true, 
                        ...lastResult 
                    };
                }
            } catch (error) {
                console.log(`Error checking order ${orderId}:`, error.message);
            }

            await new Promise(resolve => setTimeout(resolve, Math.max(100, intervalMs)));
        }

        return { 
            ready: false, 
            ...lastResult 
        };
    }
}

module.exports = MeowsApiCurl;