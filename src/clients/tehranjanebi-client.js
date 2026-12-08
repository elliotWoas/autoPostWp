import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';

const PRODUCT_FEED_HOST = 'panel.tehranjanebi.com';
const PRODUCT_FEED_BASE_URL = `https://${PRODUCT_FEED_HOST}`;
const PRODUCT_FEED_LIMIT = 500;

export class TehranJanebiClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.baseUrl] Base URL for TehranJanebi
   * @param {string} [options.apiKey] API Key (if required by endpoint)
   * @param {string} [options.authToken] Bearer or session token (if required)
   * @param {string} [options.productsEndpoint] Custom products endpoint path
   * @param {number} [options.timeout] Request timeout in ms (default 15000)
   * @param {number} [options.maxRetries] Retries on transient errors (default 3)
   * @param {string} [options.snapshotFile] Path to offline JSON file if available
   * @param {Object} [options.httpClient] Axios instance or mock for testing
   */
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || process.env.TEHRANJANEBI_API_BASE_URL || process.env.CUSTOM_SITE_BASE_URL || 'https://www.tehranjanebi.com').replace(/\/$/, '');
    this.apiKey = options.apiKey || process.env.TEHRANJANEBI_API_KEY || null;
    this.authToken = options.authToken || process.env.TEHRANJANEBI_AUTH_TOKEN || null;
    this.productsEndpoint = options.productsEndpoint || process.env.TEHRANJANEBI_PRODUCTS_ENDPOINT || '/api/products';
    this.isProductFeed = this.baseUrl === PRODUCT_FEED_BASE_URL && this.productsEndpoint === '/api/products';
    this.timeout = options.timeout || parseInt(process.env.TEHRANJANEBI_TIMEOUT_MS || '15000', 10);
    this.maxRetries = options.maxRetries !== undefined ? options.maxRetries : parseInt(process.env.TEHRANJANEBI_MAX_RETRIES || '3', 10);
    this.snapshotFile = options.snapshotFile || process.env.TEHRANJANEBI_SNAPSHOT_FILE || null;

    if (options.httpClient) {
      this.http = options.httpClient;
    } else {
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': this.isProductFeed ? 'application/json' : 'application/json, text/plain, */*',
      };

      if (this.apiKey) {
        headers['X-API-KEY'] = this.apiKey;
      }
      if (this.authToken) {
        headers['Authorization'] = `Bearer ${this.authToken}`;
      }

      this.http = axios.create({
        baseURL: this.baseUrl,
        timeout: this.timeout,
        headers,
        ...(this.isProductFeed ? { maxRedirects: 0 } : {}),
      });
    }
  }

  /**
   * Fetch wholesale inventory snapshot from TehranJanebi.
   * Supports paginated API, snapshot file, or configurable batch endpoint.
   * 
   * @param {Object} [options]
   * @param {number} [options.perPage=100] Items per page
   * @param {number} [options.maxPages] Maximum pages to fetch
   * @returns {Promise<{ products: Array, totalFetched: number, source: string }>}
   */
  async fetchInventorySnapshot({ perPage = 100, maxPages = null } = {}) {
    // 1. Check if snapshot file is configured and exists
    if (this.snapshotFile) {
      const resolvedPath = path.resolve(this.snapshotFile);
      if (fs.existsSync(resolvedPath)) {
        logger.info('TehranJanebi', `Loading inventory snapshot from local file: ${this.snapshotFile}`);
        try {
          const content = fs.readFileSync(resolvedPath, 'utf8');
          const rawList = JSON.parse(content);
          const rawItems = Array.isArray(rawList) ? rawList : (rawList.products || rawList.items || rawList.data || []);
          const normalized = rawItems.map(item => this._normalizeProduct(item));
          return {
            products: normalized,
            totalFetched: normalized.length,
            source: `file:${this.snapshotFile}`
          };
        } catch (fileErr) {
          logger.error('TehranJanebi', `Failed to read snapshot file: ${fileErr.message}`);
          throw new Error(`Failed to parse TehranJanebi snapshot file: ${fileErr.message}`);
        }
      } else {
        logger.warn('TehranJanebi', `Configured snapshot file not found (${this.snapshotFile}), proceeding to API.`);
      }
    }

    // 2. Fetch from wholesale API with pagination and retry backoff
    logger.info('TehranJanebi', `Connecting to TehranJanebi inventory endpoint: ${this.baseUrl}${this.productsEndpoint}...`);
    
    const allProducts = [];
    let page = 1;
    let totalPages = 1;

    try {
      if (this.isProductFeed) {
        const payload = await this._fetchPageWithRetry(1, PRODUCT_FEED_LIMIT);
        if (payload?.status !== 'success' || !Array.isArray(payload.data)) {
          throw new Error('TehranJanebi product feed returned an unexpected response. Expected a success status and a data array.');
        }

        const products = payload.data.map(item => this._normalizeProduct(item));
        return {
          products,
          totalFetched: products.length,
          source: 'api',
          limitReached: products.length >= PRODUCT_FEED_LIMIT ? PRODUCT_FEED_LIMIT : null,
        };
      }

      while (true) {
        if (maxPages && page > maxPages) {
          logger.info('TehranJanebi', `Reached configured maxPages (${maxPages}).`);
          break;
        }

        const data = await this._fetchPageWithRetry(page, perPage);
        const rawItems = Array.isArray(data) ? data : (data.products || data.items || data.data || []);

        if (!Array.isArray(rawItems) || rawItems.length === 0) {
          logger.info('TehranJanebi', `No items returned on page ${page}. Ending fetch.`);
          break;
        }

        for (const item of rawItems) {
          allProducts.push(this._normalizeProduct(item));
        }

        // Detect total pages if provided by API headers or payload
        if (data.total_pages) {
          totalPages = Number(data.total_pages);
        } else if (data.meta && data.meta.last_page) {
          totalPages = Number(data.meta.last_page);
        }

        if (rawItems.length < perPage || page >= totalPages) {
          break;
        }

        page++;
        // Polite delay between batch requests (100ms) to prevent server overload
        await new Promise(r => setTimeout(r, 100));
      }

      logger.info('TehranJanebi', `Successfully fetched ${allProducts.length} products from TehranJanebi.`);
      return {
        products: allProducts,
        totalFetched: allProducts.length,
        source: 'api'
      };

    } catch (err) {
      logger.error('TehranJanebi', 'Inventory retrieval failed', err);
      // Ensure failed API request is NEVER treated as empty inventory
      throw err;
    }
  }

  /**
   * Fetch single page with exponential backoff retries
   * @private
   */
  async _fetchPageWithRetry(page, perPage) {
    let attempts = 0;
    let delay = 1000;

    while (attempts <= this.maxRetries) {
      try {
        attempts++;
        const response = await this.http.get(this.productsEndpoint, {
          params: this.isProductFeed ? { limit: perPage } : {
            page,
            per_page: perPage,
            limit: perPage,
          }
        });

        return response.data;
      } catch (err) {
        const isLastAttempt = attempts > this.maxRetries;
        const status = err.response ? err.response.status : null;
        const isRetryable = !status || [408, 429, 500, 502, 503, 504].includes(status) || err.code === 'ECONNABORTED';

        if (isLastAttempt || !isRetryable) {
          this._handleApiError(err, `page ${page} (attempt ${attempts}/${this.maxRetries + 1})`);
        }

        logger.warn('TehranJanebi', `Transient error on page ${page} (status: ${status || err.code}). Retrying in ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
        delay *= 2; // Exponential backoff
      }
    }
  }

  /**
   * Normalize TehranJanebi product structure into standard schema
   * @private
   */
  _normalizeProduct(item) {
    if (!item || typeof item !== 'object') {
      return {
        id: null,
        name: 'Unknown Product',
        sku: '',
        stock_status: 'unknown',
        stock_quantity: null,
        url: '',
        raw: item,
      };
    }

    // 1. SKU extraction and normalization
    const rawSku = this.isProductFeed ? item.sku : item.sku || item.product_id || item.code || item.id;
    const sku = String(rawSku ?? '').trim();

    // 2. Product Name
    const name = item.name || item.title || item.product_name || 'Untitled TehranJanebi Product';

    // 3. Stock Status & Quantity
    let stock_status = 'unknown';
    let stock_quantity = null;

    if (item.stock_quantity !== undefined && item.stock_quantity !== null && item.stock_quantity !== '') {
      const parsedQty = Number(item.stock_quantity);
      if (!isNaN(parsedQty)) {
        stock_quantity = parsedQty;
      }
    } else if (item.quantity !== undefined && item.quantity !== null && item.quantity !== '') {
      const parsedQty = Number(item.quantity);
      if (!isNaN(parsedQty)) {
        stock_quantity = parsedQty;
      }
    } else if (item.stock !== undefined && item.stock !== null && item.stock !== '') {
      const parsedQty = Number(item.stock);
      if (!isNaN(parsedQty)) {
        stock_quantity = parsedQty;
      }
    }

    const rawStatus = String(item.stock_status || item.status || (item.is_available ? 'instock' : '') || '').toLowerCase().trim();

    const availableForSale = this.isProductFeed && typeof item.in_stock === 'boolean' ? item.in_stock : undefined;
    if (availableForSale !== undefined) {
      stock_status = availableForSale ? 'instock' : 'outofstock';
    } else if (rawStatus === 'instock' || rawStatus === 'in_stock' || rawStatus === 'available' || rawStatus === 'موجود') {
      stock_status = 'instock';
    } else if (rawStatus === 'outofstock' || rawStatus === 'out_of_stock' || rawStatus === 'unavailable' || rawStatus === 'ناموجود') {
      stock_status = 'outofstock';
    } else if (stock_quantity !== null) {
      stock_status = stock_quantity > 0 ? 'instock' : 'outofstock';
    } else if (item.is_available === true) {
      stock_status = 'instock';
    } else if (item.is_available === false) {
      stock_status = 'outofstock';
    }

    // 4. Product URL
    let productUrl = '';
    if (this.isProductFeed && typeof item.product_url === 'string') {
      const link = URL.canParse(item.product_url) ? new URL(item.product_url) : null;
      if (link?.protocol === 'https:' || link?.protocol === 'http:') {
        if (link.hostname === PRODUCT_FEED_HOST) {
          link.hostname = 'tehranjanebi.com';
        }
        productUrl = link.href;
      }
    } else if (item.url || item.permalink || item.link) {
      const link = item.url || item.permalink || item.link;
      productUrl = link.startsWith('http') ? link : `${this.baseUrl}${link.startsWith('/') ? '' : '/'}${link}`;
    } else if (item.slug) {
      productUrl = `${this.baseUrl}/product/${item.slug}`;
    } else if (sku && !this.isProductFeed) {
      // TehranJanebi standard product link pattern: /product/{sku}
      productUrl = `${this.baseUrl}/product/${encodeURIComponent(sku)}`;
    } else if (!this.isProductFeed) {
      productUrl = this.baseUrl;
    }

    return {
      id: item.id || null,
      name,
      sku,
      stock_status,
      stock_quantity,
      url: productUrl,
      ...(availableForSale !== undefined ? { availableForSale } : {}),
      raw: item,
    };
  }

  /**
   * Sanitize error message and throw
   * @private
   */
  _handleApiError(error, context) {
    if (error.response) {
      const { status, statusText } = error.response;
      if (status === 401 || status === 403) {
        throw new Error(`TehranJanebi API authentication failure (${status}) during ${context}. Check TEHRANJANEBI_API_KEY / TEHRANJANEBI_AUTH_TOKEN in .env.`);
      }
      if (status === 404) {
        throw new Error(`TehranJanebi API endpoint not found (404) at ${this.baseUrl}${this.productsEndpoint}. You can configure TEHRANJANEBI_PRODUCTS_ENDPOINT or TEHRANJANEBI_SNAPSHOT_FILE in .env.`);
      }
      throw new Error(`TehranJanebi API error (${status} ${statusText}) during ${context}.`);
    }

    if (error.code === 'ECONNABORTED' || error.message?.includes('timeout')) {
      throw new Error(`TehranJanebi API timeout during ${context}. Server did not respond within ${this.timeout}ms.`);
    }

    throw new Error(`TehranJanebi network error during ${context}: ${error.message}`);
  }
}
