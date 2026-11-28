// WooCommerce REST API v3 connector: simple products, variable products (shared parent stock or
// per-variation stock) and the product's own "Low stock threshold" field.
import { fetchJson, mapLimit, toNumber } from '../util.js';

function client(store, fetchImpl) {
  const base = store.url.replace(/\/$/, '');
  const auth = 'Basic ' + Buffer.from(`${store.consumerKey}:${store.consumerSecret}`).toString('base64');
  return async (pathname, params = {}) => {
    const u = new URL(`${base}/wp-json/wc/v3${pathname}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
    const headers = {};
    // Some hosts strip the Authorization header; query-string auth is the documented workaround (HTTPS only).
    if (store.queryStringAuth) {
      u.searchParams.set('consumer_key', store.consumerKey);
      u.searchParams.set('consumer_secret', store.consumerSecret);
    } else headers.authorization = auth;
    return fetchJson(u.toString(), { headers, fetchImpl, timeoutMs: store.timeoutMs || 30_000, retries: store.retries ?? 3 });
  };
}

async function allPages(get, pathname, params) {
  const out = [];
  for (let page = 1; ; page++) {
    const res = await get(pathname, { per_page: 100, page, ...params });
    const rows = Array.isArray(res.data) ? res.data : [];
    out.push(...rows);
    const total = toNumber(res.headers.get('x-wp-totalpages'));
    if (total !== null ? page >= total : rows.length < 100) break;
    if (page >= 500) break; // safety net
  }
  return out;
}

const variationLabel = (v) => (v.name && !/^#?\d+$/.test(v.name) ? v.name : (v.attributes || []).map((a) => a.option).filter(Boolean).join(' / '));

function unitCost(p) {
  const meta = (p.meta_data || []).find((m) => m.key === '_wc_cog_cost' || m.key === '_alg_wc_cog_cost');
  const cogs = p.cost_of_goods_sold?.total_value ?? meta?.value;
  return toNumber(cogs);
}

export async function fetchWooCommerce(store, { fetchImpl = fetch } = {}) {
  const get = client(store, fetchImpl);
  const base = store.url.replace(/\/$/, '');
  const location = store.location || 'Main warehouse';
  const useStoreThreshold = store.useStoreThreshold !== false;
  const warnings = [];
  const products = await allPages(get, '/products', { status: store.status || 'publish' });
  const items = [];
  let unmanaged = 0;

  const mk = (p, extra) => {
    // Woo's own rule is "stock <= low_stock_amount"; ours is "available < threshold", so +1 keeps Woo's meaning.
    const low = toNumber(extra.lowStock ?? p.low_stock_amount);
    return {
      storeId: store.id,
      source: 'woocommerce',
      productId: String(p.id),
      sku: p.sku || '',
      title: p.name || '',
      variantTitle: '',
      vendor: p.brands?.[0]?.name || '',
      productType: p.categories?.[0]?.name || '',
      tags: (p.tags || []).map((t) => t.name),
      price: toNumber(p.price),
      unitCost: unitCost(p),
      locationId: 'main',
      location,
      incoming: 0,
      committed: 0,
      platform: useStoreThreshold && low !== null ? { threshold: low + 1 } : undefined,
      adminUrl: `${base}/wp-admin/post.php?post=${p.id}&action=edit`,
      productUrl: p.permalink || null,
      ...extra.fields,
    };
  };

  const variable = [];
  for (const p of products) {
    if (p.manage_stock === true) {
      // Simple product, or a variable product whose stock is managed on the parent (shared by all variations).
      items.push(mk(p, { fields: { key: `${store.id}:${p.id}`, variantId: String(p.id), available: toNumber(p.stock_quantity) ?? 0 } }));
    } else if (p.type !== 'variable') unmanaged++;
    if (p.type === 'variable') variable.push(p);
  }

  await mapLimit(variable, store.concurrency || 4, async (p) => {
    let vars;
    try {
      vars = await allPages(get, `/products/${p.id}/variations`, {});
    } catch (e) {
      warnings.push(`variations of product ${p.id}: ${e.message}`);
      return;
    }
    for (const v of vars) {
      if (v.manage_stock !== true) {
        if (v.manage_stock !== 'parent' && p.manage_stock !== true) unmanaged++;
        continue;
      }
      items.push(
        mk(p, {
          lowStock: v.low_stock_amount ?? p.low_stock_amount,
          fields: {
            key: `${store.id}:${v.id}`,
            variantId: String(v.id),
            sku: v.sku || p.sku || '',
            variantTitle: variationLabel(v),
            price: toNumber(v.price),
            unitCost: unitCost(v) ?? unitCost(p),
            available: toNumber(v.stock_quantity) ?? 0,
            productUrl: v.permalink || p.permalink || null,
          },
        }),
      );
    }
  });

  if (unmanaged) warnings.push(`${unmanaged} products/variations have "Manage stock" off and are not watched`);
  return { items, warnings };
}
