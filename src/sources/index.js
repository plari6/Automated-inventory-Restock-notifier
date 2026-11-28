import { fetchShopify } from './shopify.js';
import { fetchWooCommerce } from './woocommerce.js';
import { fetchFile } from './file.js';

/** Read one store. Returns { items, warnings }; throws on connection/auth errors. */
export async function fetchStore(store, opts = {}) {
  switch (store.type) {
    case 'shopify':
      return fetchShopify(store, opts);
    case 'woocommerce':
      return fetchWooCommerce(store, opts);
    case 'csv':
    case 'json':
      return fetchFile(store, opts);
    default:
      throw new Error(`Unknown store type ${store.type}`);
  }
}
