/**
 * HTTP request wrapper using curl-cffi for better bot detection bypass
 * Supports impersonation and Cloudflare session handling
 */
'use strict';

const curl_cffi = require('curl-cffi');

class CurlRequest {
    constructor(options = {}) {
        this.defaultHeaders = {
            'Accept': 'application/json, text/plain, */*',
            'Content-Type': 'application/json',
            'Origin': 'https://meows.vn',
            'Referer': 'https://meows.vn/client/account'
        };
        
        this.defaultOptions = {
            timeout: 30000,
            impersonate: 'chrome120'
        };
        
        this.options = { ...this.defaultOptions, ...options };
    }

    /**
     * Make HTTP GET request
     */
    async get(url, options = {}) {
        return this.request(url, { ...options, method: 'GET' });
    }

    /**
     * Make HTTP POST request
     */
    async post(url, data = {}, options = {}) {
        return this.request(url, { ...options, method: 'POST', body: data });
    }

    /**
     * Make HTTP request with curl-cffi
     */
    async request(url, options = {}) {
        const mergedOptions = {
            ...this.defaultOptions,
            ...this.options,
            ...options,
            headers: {
                ...this.defaultHeaders,
                ...(this.options && this.options.headers),
                ...options.headers
            }
        };

        // Handle cookies (không gộp option cookie thô vào curl_cffi fetch)
        if (!mergedOptions.headers.Cookie && mergedOptions.cookie) {
            mergedOptions.headers.Cookie = mergedOptions.cookie;
        }
        delete mergedOptions.cookie;

        // Handle body data
        if (mergedOptions.body && typeof mergedOptions.body === 'object') {
            mergedOptions.body = JSON.stringify(mergedOptions.body);
        }

        try {
            // Không log headers/cookie thật (chứa .COOKIESECURITY) ra log/server.
            console.log('Making request to:', url);
            
            const response = await curl_cffi.fetch(url, mergedOptions);
            
            console.log('Response status:', response.status);
            
            // Get response data as text
            const responseData = response.data;
            const responseText = typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
            
            // Try to parse as JSON if content-type indicates JSON
            const contentType = response.headers?.get?.('content-type') || '';
            let data = responseData;
            
            if (contentType.includes('application/json') && typeof responseData === 'string') {
                try {
                    data = JSON.parse(responseData);
                } catch (e) {
                    // Keep as string if parsing fails
                }
            }

            return {
                ok: response.status >= 200 && response.status < 300,
                status: response.status,
                statusText: response.statusText || 'OK',
                headers: response.headers ? Object.fromEntries(response.headers.headers) : {},
                data: data,
                text: responseText,
                url: response.url || url
            };
        } catch (error) {
            console.error('Request failed:', error);
            console.error('Error stack:', error.stack);
            return {
                ok: false,
                status: 0,
                statusText: 'Network Error',
                headers: {},
                data: null,
                text: error.message,
                url: url,
                error: error
            };
        }
    }

    /**
     * Make request with retry logic for rate limiting
     */
    async requestWithRetry(url, options = {}, maxRetries = 3, baseDelay = 1000) {
        let lastError;
        
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const response = await this.request(url, options);
                
                // If rate limited (429), retry with delay
                if (response.status === 429) {
                    const delay = baseDelay * Math.pow(2, attempt - 1); // Exponential backoff
                    console.log(`Rate limited, retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`);
                    
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }
                
                return response;
            } catch (error) {
                lastError = error;
                console.log(`Request failed (attempt ${attempt}/${maxRetries}):`, error.message);
                
                if (attempt < maxRetries) {
                    const delay = baseDelay * Math.pow(2, attempt - 1);
                    await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
        }
        
        throw lastError || new Error('All retry attempts failed');
    }
}

module.exports = CurlRequest;