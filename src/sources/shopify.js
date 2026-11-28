// Shopify Admin GraphQL connector: reads every tracked variant with its per-location quantities.
// Required access scopes: read_products, read_inventory, read_locations.
import { fetchJson, sleep, HttpError, anyGlob } from '../util.js';

export const DEFAULT_API_VERSION = '2026-10';

const QUERY = `query RestockVariants($first: Int!, $after: String, $query: String, $levels: Int!) {
  productVariants(first: $first, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id sku title price inventoryQuantity
      product { id title handle vendor productType tags status }
      inventoryItem {
        id tracked
        unitCost { amount currencyCode }
        inventoryLevels(first: $levels) {
          nodes {
            location { id name }
            quantities(names: ["available", "incoming", "committed", "on_hand"]) { name quantity }
          }
        }
      }
    }
  }
}`;

export function normaliseShop(shop) {
  const s = String(shop).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return s.includes('.') ? s : `${s}.myshopify.com`;
}

export const numericId = (gid) => String(gid || '').split('/').pop();

function endpoint(store) {
  if (store.baseUrl) return `${store.baseUrl.replace(/\/$/, '')}/admin/api/${store.apiVersion || DEFAULT_API_VERSION}/graphql.json`;
  return `https://${normaliseShop(store.shop)}/admin/api/${store.apiVersion || DEFAULT_API_VERSION}/graphql.json`;
}

/** Run one GraphQL call, waiting out THROTTLED answers using Shopify's cost data. */
export async function shopifyGraphql(store, query, variables, { fetchImpl = fetch, maxThrottleRetries = 6 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchJson(endpoint(store), {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': store.token },
      body: { query, variables },
      fetchImpl,
      timeoutMs: store.timeoutMs || 30_000,
      retries: store.retries ?? 3,
    });
    const errors = res.data?.errors;
    if (!errors?.length) {
      if (!res.data?.data) throw new HttpError(`Shopify returned no data: ${res.text.slice(0, 200)}`, { status: res.status });
      return res.data;
    }
    const throttled = errors.some((e) => e.extensions?.code === 'THROTTLED');
    if (throttled && attempt < maxThrottleRetries) {
      const t = res.data?.extensions?.cost?.throttleStatus;
      const need = res.data?.extensions?.cost?.requestedQueryCost ?? 100;
      const waitMs = t ? Math.ceil(Math.max(0, need - t.currentlyAvailable) / Math.max(1, t.restoreRate)) * 1000 + 250 : 2000 * (attempt + 1);
      await sleep(Math.min(waitMs, 20_000));
      continue;
    }
    const msg = errors.map((e) => e.message).join('; ');
    const err = new HttpError(`Shopify GraphQL error: ${msg}`, { status: res.status, body: errors });
    err.code = errors[0]?.extensions?.code;
    throw err;
  }
}

/** Fetch inventory items from a Shopify store. */
export async function fetchShopify(store, { fetchImpl = fetch, settings = {} } = {}) {
  const mode = store.stockMode || settings.stockMode || 'location';
  const shopHandle = normaliseShop(store.shop || 'store').split('.')[0];
  const items = [];
  const warnings = [];
  let pageSize = store.pageSize || 40;
  let after = null;
  let pages = 0;
  const query = store.query ?? 'product_status:active';

  for (;;) {
    let data;
    try {
      data = await shopifyGraphql(store, QUERY, { first: pageSize, after, query: query || null, levels: store.maxLocations || 10 }, { fetchImpl });
    } catch (e) {
      // A shop with many locations can push one page over the 1000-point cost limit: halve the page and retry.
      if (e.code === 'MAX_COST_EXCEEDED' && pageSize > 5) {
        pageSize = Math.max(5, Math.floor(pageSize / 2));
        continue;
      }
      throw e;
    }
    pages++;
    const conn = data.data.productVariants;
    for (const v of conn.nodes) {
      if (!v.inventoryItem?.tracked) continue;
      const p = v.product || {};
      const base = {
        storeId: store.id,
        source: 'shopify',
        productId: numericId(p.id),
        variantId: numericId(v.id),
        inventoryItemId: numericId(v.inventoryItem.id),
        sku: v.sku || '',
        title: p.title || '',
        variantTitle: v.title && v.title !== 'Default Title' ? v.title : '',
        vendor: p.vendor || '',
        productType: p.productType || '',
        tags: p.tags || [],
        price: v.price != null ? Number(v.price) : null,
        unitCost: v.inventoryItem.unitCost?.amount != null ? Number(v.inventoryItem.unitCost.amount) : null,
        currency: v.inventoryItem.unitCost?.currencyCode || null,
        adminUrl: `https://admin.shopify.com/store/${shopHandle}/products/${numericId(p.id)}/variants/${numericId(v.id)}`,
      };
      let levels = (v.inventoryItem.inventoryLevels?.nodes || []).map((l) => {
        const q = Object.fromEntries((l.quantities || []).map((x) => [x.name, x.quantity]));
        return { locationId: numericId(l.location.id), location: l.location.name, available: q.available ?? 0, incoming: q.incoming ?? 0, committed: q.committed ?? 0, onHand: q.on_hand ?? null };
      });
      if (store.locations?.length) levels = levels.filter((l) => anyGlob(store.locations, l.location) || store.locations.includes(l.locationId));
      if (!levels.length) {
        if (!store.locations?.length) levels = [{ locationId: 'all', location: 'All locations', available: v.inventoryQuantity ?? 0, incoming: 0, committed: 0, onHand: null }];
        else continue;
      }
      if (mode === 'total') {
        const sum = (k) => levels.reduce((a, l) => a + (l[k] || 0), 0);
        items.push({ ...base, key: `${store.id}:${base.variantId}`, locationId: 'all', location: levels.length === 1 ? levels[0].location : 'All locations', available: sum('available'), incoming: sum('incoming'), committed: sum('committed') });
      } else {
        for (const l of levels) items.push({ ...base, key: `${store.id}:${base.variantId}@${l.locationId}`, ...l });
      }
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
    if (store.maxPages && pages >= store.maxPages) {
      warnings.push(`stopped after ${pages} pages (maxPages)`);
      break;
    }
  }
  return { items, warnings };
}
