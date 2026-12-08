/**
 * Inventory Comparison Engine
 * Pure, deterministic reconciliation logic comparing KianSmart and TehranJanebi product inventories.
 */

/**
 * Safely normalize SKU for exact matching.
 * Trims surrounding whitespace without modifying characters or removing leading zeros.
 * @param {string|number} sku
 * @returns {string} Normalized SKU
 */
export function normalizeSku(sku) {
  if (sku === null || sku === undefined) {
    return '';
  }
  return String(sku).trim();
}

/**
 * Determine if a TehranJanebi product is explicitly available for purchase
 * @param {Object} product 
 * @returns {boolean} True if available
 */
export function isTehranJanebiAvailable(product) {
  if (!product) return false;
  if (typeof product.availableForSale === 'boolean') return product.availableForSale;

  // 1. Explicit quantity greater than zero takes precedence
  if (product.stock_quantity !== null && product.stock_quantity !== undefined) {
    return Number(product.stock_quantity) > 0;
  }

  // 2. Explicit instock status without known quantity
  if (product.stock_status === 'instock' || product.stock_status === 'in_stock') {
    return true;
  }

  // 3. Raw attribute check if present
  if (product.raw && (product.raw.is_available === true || product.raw.in_stock === true)) {
    return true;
  }

  return false;
}

/**
 * Determine if a TehranJanebi product is explicitly out of stock
 * @param {Object} product
 * @returns {boolean} True if definitely out of stock
 */
export function isTehranJanebiOutOfStock(product) {
  if (!product) return false;
  if (typeof product.availableForSale === 'boolean') return !product.availableForSale;

  if (product.stock_quantity !== null && product.stock_quantity !== undefined) {
    if (Number(product.stock_quantity) === 0) {
      return true;
    }
  }

  if (product.stock_status === 'outofstock' || product.stock_status === 'out_of_stock') {
    return true;
  }

  if (product.raw && (product.raw.is_available === false || product.raw.in_stock === false)) {
    return true;
  }

  return false;
}

/**
 * Reconcile KianSmart out-of-stock products with TehranJanebi inventory
 * 
 * @param {Object} params
 * @param {Array} params.kianSmartProducts Array of out-of-stock KianSmart products/variations
 * @param {Array} params.tehranJanebiProducts Array of TehranJanebi products from snapshot/API
 * @param {Array} [params.kianSmartUnmatched=[]] Optional pre-collected KianSmart items without SKU
 * @param {number|null} [params.tehranJanebiFeedLimit=null] Feed limit when the response reached its cap
 * @returns {Object} Comprehensive reconciliation report
 */
export function reconcileInventories({
  kianSmartProducts = [],
  tehranJanebiProducts = [],
  kianSmartUnmatched = [],
  tehranJanebiFeedLimit = null
} = {}) {
  if (!Array.isArray(kianSmartProducts)) {
    throw new TypeError('kianSmartProducts must be an Array');
  }
  if (!Array.isArray(tehranJanebiProducts)) {
    throw new TypeError('tehranJanebiProducts must be an Array');
  }

  // Step 1: Index TehranJanebi products in a Map by SKU
  const tjMap = new Map();
  const tjDuplicates = [];
  const tjUnmatched = [];

  for (const tjProd of tehranJanebiProducts) {
    const sku = normalizeSku(tjProd.sku);
    if (!sku) {
      tjUnmatched.push({
        id: tjProd.id,
        name: tjProd.name,
        url: tjProd.url,
        source: 'tehranjanebi',
        reason: 'Missing or empty SKU'
      });
      continue;
    }

    if (tjMap.has(sku)) {
      tjDuplicates.push({
        sku,
        existing: tjMap.get(sku),
        duplicate: tjProd,
        source: 'tehranjanebi'
      });
    } else {
      tjMap.set(sku, tjProd);
    }
  }

  // Step 2: Index and evaluate KianSmart products
  const ksMap = new Map();
  const ksDuplicates = [];
  const ksUnmatched = [...kianSmartUnmatched];

  const opportunities = [];
  const unavailableOnBoth = [];
  const unknownStatus = [];
  const missingOnTehranJanebi = [];

  for (const ksProd of kianSmartProducts) {
    const sku = normalizeSku(ksProd.sku);
    if (!sku) {
      ksUnmatched.push({
        id: ksProd.id,
        name: ksProd.name,
        url: ksProd.permalink || '',
        source: 'kiansmart',
        reason: 'Missing or empty SKU'
      });
      continue;
    }

    // Detect duplicate SKUs within KianSmart
    if (ksMap.has(sku)) {
      ksDuplicates.push({
        sku,
        existing: ksMap.get(sku),
        duplicate: ksProd,
        source: 'kiansmart'
      });
    } else {
      ksMap.set(sku, ksProd);
    }

    // Check presence in TehranJanebi Map
    const tjProd = tjMap.get(sku);

    if (!tjProd) {
      // SKU not found on TehranJanebi
      missingOnTehranJanebi.push({
        sku,
        kianSmartId: ksProd.id,
        kianSmartName: ksProd.name,
        kianSmartUrl: ksProd.permalink || '',
        kianSmartStockStatus: ksProd.stock_status || 'outofstock',
        reason: tehranJanebiFeedLimit
          ? 'SKU not found in the returned TehranJanebi feed'
          : 'SKU not found in TehranJanebi inventory'
      });
      continue;
    }

    // SKU exists on both platforms! Check availability on TehranJanebi
    const available = isTehranJanebiAvailable(tjProd);
    const outOfStock = isTehranJanebiOutOfStock(tjProd);

    const matchRecord = {
      sku,
      kianSmartId: ksProd.id,
      kianSmartName: ksProd.name,
      kianSmartUrl: ksProd.permalink || '',
      kianSmartStockStatus: ksProd.stock_status || 'outofstock',
      tehranJanebiId: tjProd.id,
      tehranJanebiName: tjProd.name,
      tehranJanebiUrl: tjProd.url || '',
      tehranJanebiStockStatus: tjProd.stock_status || (available ? 'instock' : 'outofstock'),
      tehranJanebiQuantity: tjProd.stock_quantity !== undefined ? tjProd.stock_quantity : null,
      tehranJanebiAvailable: available,
    };

    if (available) {
      // Main Objective: Available on TehranJanebi but out of stock on KianSmart
      opportunities.push(matchRecord);
    } else if (outOfStock) {
      // Out of stock on both sites
      unavailableOnBoth.push(matchRecord);
    } else {
      // Ambiguous or unknown availability
      unknownStatus.push({
        ...matchRecord,
        reason: 'Ambiguous or unconfirmed stock status on TehranJanebi'
      });
    }
  }

  const allDuplicates = [...ksDuplicates, ...tjDuplicates];
  const allUnmatched = [...ksUnmatched, ...tjUnmatched];

  return {
    timestamp: new Date().toISOString(),
    tehranJanebiFeedLimit,
    summary: {
      totalKianSmartOutOfStock: kianSmartProducts.length,
      totalTehranJanebiProducts: tehranJanebiProducts.length,
      opportunitiesCount: opportunities.length,
      unavailableOnBothCount: unavailableOnBoth.length,
      missingOnTehranJanebiCount: missingOnTehranJanebi.length,
      unknownStatusCount: unknownStatus.length,
      duplicateSkusCount: allDuplicates.length,
      unmatchedMissingSkuCount: allUnmatched.length,
    },
    opportunities,
    unavailableOnBoth,
    missingOnTehranJanebi,
    unknownStatus,
    duplicates: allDuplicates,
    unmatchedRecords: allUnmatched,
  };
}
