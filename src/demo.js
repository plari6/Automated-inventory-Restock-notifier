// Offline demo lab: fake Shopify (GraphQL) and WooCommerce (REST) servers that sell stock day by day,
// so the demo and the tests exercise the real connectors without any keys.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DAY_MS } from './util.js';

const gid = (type, id) => `gid://shopify/${type}/${id}`;

export function demoCatalog() {
  return {
    shopify: {
      token: 'shpat_demo',
      locations: [
        { id: 101, name: 'Dubai Warehouse' },
        { id: 102, name: 'London Warehouse' },
      ],
      // daily: units sold per day at each location
      variants: [
        { id: 9001, productId: 501, product: 'Trail Running Shoe', title: 'Size 42', sku: 'TRS-42', vendor: 'Stride Co', price: '129.00', cost: 48, stock: { 101: 26, 102: 40 }, daily: { 101: 3, 102: 2 } },
        { id: 9002, productId: 501, product: 'Trail Running Shoe', title: 'Size 44', sku: 'TRS-44', vendor: 'Stride Co', price: '129.00', cost: 48, stock: { 101: 9, 102: 30 }, daily: { 101: 1, 102: 1 } },
        { id: 9003, productId: 502, product: 'Hydration Vest 5L', title: 'Default Title', sku: 'HV-5L', vendor: 'PeakGear', price: '89.00', cost: 31, stock: { 101: 60, 102: 14 }, daily: { 101: 2, 102: 1.5 }, incoming: { 102: 0 } },
        { id: 9004, productId: 503, product: 'Merino Running Socks', title: '3-pack', sku: 'SOCK-M3', vendor: 'WoolWorks', price: '24.00', cost: 7.5, stock: { 101: 120, 102: 90 }, daily: { 101: 9, 102: 6 } },
        { id: 9005, productId: 504, product: 'Headlamp 400lm', title: 'Default Title', sku: 'HL-400', vendor: 'PeakGear', price: '45.00', cost: 16, stock: { 101: 3, 102: 22 }, daily: { 101: 0.5, 102: 0.6 }, tags: ['seasonal'] },
        { id: 9006, productId: 505, product: 'Energy Gel Box', title: 'Citrus', sku: 'GEL-CIT', vendor: 'FuelLab', price: '36.00', cost: 12, stock: { 101: 15, 102: 11 }, daily: { 101: 1.6, 102: 1.4 }, incoming: { 101: 40 } },
        { id: 9007, productId: 506, product: 'Gift Card', title: '$50', sku: 'GIFT-50', vendor: 'Store', price: '50.00', tracked: false, stock: { 101: 0, 102: 0 }, daily: {} },
      ],
    },
    woo: {
      key: 'ck_demo',
      secret: 'cs_demo',
      products: [
        { id: 11, name: 'Ceramic Pour-Over Set', sku: 'POUR-SET', type: 'simple', manage_stock: true, stock_quantity: 12, low_stock_amount: null, price: '54', daily: 1.2, brands: [{ name: 'Kiln & Co' }] },
        { id: 12, name: 'Linen Apron', sku: 'APRON', type: 'variable', manage_stock: false, stock_quantity: null, price: '39', brands: [{ name: 'Loom' }],
          variations: [
            { id: 121, sku: 'APRON-SAND', attributes: [{ option: 'Sand' }], manage_stock: true, stock_quantity: 7, price: '39', daily: 0.8 },
            { id: 122, sku: 'APRON-CHAR', attributes: [{ option: 'Charcoal' }], manage_stock: true, stock_quantity: 25, price: '39', daily: 0.4 },
          ] },
        { id: 13, name: 'Cast Iron Skillet 26cm', sku: 'SKILLET-26', type: 'simple', manage_stock: true, stock_quantity: 40, low_stock_amount: 20, price: '79', daily: 2.5, brands: [{ name: 'Forge' }] },
        { id: 14, name: 'Beeswax Wraps', sku: 'WRAP-3', type: 'variable', manage_stock: true, stock_quantity: 5, price: '19', daily: 1,
          variations: [{ id: 141, sku: 'WRAP-3-FLORAL', attributes: [{ option: 'Floral' }], manage_stock: 'parent', stock_quantity: null, price: '19' }] },
        { id: 15, name: 'Digital Recipe eBook', sku: 'EBOOK', type: 'simple', manage_stock: false, stock_quantity: null, price: '9' },
      ],
    },
  };
}

/** Sell one day of stock (fractional rates accumulate). restock = { sku: qty } adds units. */
export function advanceDay(catalog, restock = {}) {
  const sell = (obj, key, rate) => {
    obj._acc ||= {};
    obj._acc[key] = (obj._acc[key] || 0) + (rate || 0);
    const whole = Math.floor(obj._acc[key]);
    obj._acc[key] -= whole;
    return whole;
  };
  for (const v of catalog.shopify.variants) {
    for (const loc of Object.keys(v.stock)) v.stock[loc] = Math.max(0, v.stock[loc] - sell(v, loc, v.daily[loc]));
    if (restock[v.sku]) for (const [loc, q] of Object.entries(restock[v.sku])) v.stock[loc] += q;
  }
  for (const p of catalog.woo.products) {
    if (p.manage_stock) p.stock_quantity = Math.max(0, p.stock_quantity - sell(p, 'q', p.daily));
    for (const v of p.variations || []) if (v.manage_stock === true) v.stock_quantity = Math.max(0, v.stock_quantity - sell(v, 'q', v.daily));
    if (restock[p.sku] && p.manage_stock) p.stock_quantity += restock[p.sku];
    for (const v of p.variations || []) if (restock[v.sku]) v.stock_quantity += restock[v.sku];
  }
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** Fake Shopify Admin GraphQL endpoint. opts.throttleFirst = n -> first n calls answer THROTTLED. */
export async function startFakeShopify(catalog, { throttleFirst = 0 } = {}) {
  const shop = catalog.shopify;
  const stats = { calls: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      stats.calls++;
      const json = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.headers['x-shopify-access-token'] !== shop.token) return json(401, { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' });
      if (!/\/admin\/api\/[\d-]+\/graphql\.json$/.test(req.url)) return json(404, { errors: 'Not Found' });
      if (stats.calls <= throttleFirst) {
        return json(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 50, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 49, restoreRate: 100 } } } });
      }
      const { variables } = JSON.parse(body || '{}');
      const start = variables.after ? Number(Buffer.from(variables.after, 'base64').toString()) : 0;
      const page = shop.variants.slice(start, start + variables.first);
      const next = start + page.length;
      json(200, {
        data: {
          productVariants: {
            pageInfo: { hasNextPage: next < shop.variants.length, endCursor: Buffer.from(String(next)).toString('base64') },
            nodes: page.map((v) => ({
              id: gid('ProductVariant', v.id),
              sku: v.sku,
              title: v.title,
              price: v.price,
              inventoryQuantity: Object.values(v.stock).reduce((a, b) => a + b, 0),
              product: { id: gid('Product', v.productId), title: v.product, handle: v.sku.toLowerCase(), vendor: v.vendor, productType: 'Running', tags: v.tags || [], status: 'ACTIVE' },
              inventoryItem: {
                id: gid('InventoryItem', v.id + 70000),
                tracked: v.tracked !== false,
                unitCost: v.cost != null ? { amount: String(v.cost), currencyCode: 'USD' } : null,
                inventoryLevels: {
                  nodes: shop.locations.map((l) => ({
                    location: { id: gid('Location', l.id), name: l.name },
                    quantities: [
                      { name: 'available', quantity: v.stock[l.id] ?? 0 },
                      { name: 'incoming', quantity: v.incoming?.[l.id] ?? 0 },
                      { name: 'committed', quantity: 0 },
                      { name: 'on_hand', quantity: v.stock[l.id] ?? 0 },
                    ],
                  })),
                },
              },
            })),
          },
        },
        extensions: { cost: { requestedQueryCost: 50, actualQueryCost: 20, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1980, restoreRate: 100 } } },
      });
    });
  });
  const url = await listen(server);
  return { url, stats, close: () => new Promise((r) => server.close(r)) };
}

/** Fake WooCommerce REST v3. opts.perPage overrides page size to test pagination. */
export async function startFakeWoo(catalog, { perPage } = {}) {
  const woo = catalog.woo;
  const stats = { calls: 0 };
  const server = http.createServer((req, res) => {
    stats.calls++;
    const u = new URL(req.url, 'http://x');
    const json = (code, obj, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };
    const auth = req.headers.authorization;
    const expected = 'Basic ' + Buffer.from(`${woo.key}:${woo.secret}`).toString('base64');
    const qsOk = u.searchParams.get('consumer_key') === woo.key && u.searchParams.get('consumer_secret') === woo.secret;
    if (auth !== expected && !qsOk) return json(401, { code: 'woocommerce_rest_cannot_view', message: 'Sorry, you cannot list resources.', data: { status: 401 } });
    const size = perPage || Number(u.searchParams.get('per_page')) || 10;
    const page = Number(u.searchParams.get('page')) || 1;
    const paged = (rows) => json(200, rows.slice((page - 1) * size, page * size), { 'x-wp-total': String(rows.length), 'x-wp-totalpages': String(Math.max(1, Math.ceil(rows.length / size))) });
    const strip = ({ daily, variations, _acc, ...rest }) => rest;
    let m;
    if (u.pathname === '/wp-json/wc/v3/products') {
      return paged(woo.products.map((p) => ({ ...strip(p), permalink: `https://home.example/product/${p.sku.toLowerCase()}`, tags: [], categories: [{ name: 'Kitchen' }] })));
    }
    if ((m = u.pathname.match(/^\/wp-json\/wc\/v3\/products\/(\d+)\/variations$/))) {
      const p = woo.products.find((x) => x.id === Number(m[1]));
      if (!p) return json(404, { code: 'woocommerce_rest_product_invalid_id' });
      return paged((p.variations || []).map((v) => ({ ...strip(v), low_stock_amount: null })));
    }
    json(404, { code: 'rest_no_route' });
  });
  const url = await listen(server);
  return { url, stats, close: () => new Promise((r) => server.close(r)) };
}

/** Config object for the demo stores. */
export function demoConfig({ shopifyUrl, wooUrl, dir }) {
  return {
    defaults: { threshold: 10, critical: 3, leadTimeDays: 7, coverDays: 21, remindHours: 24 },
    stores: [
      { id: 'outdoor', name: 'Acme Outdoor (Shopify)', type: 'shopify', shop: 'acme-outdoor.myshopify.com', token: 'shpat_demo', baseUrl: shopifyUrl, pageSize: 4 },
      { id: 'home', name: 'Acme Home (WooCommerce)', type: 'woocommerce', url: wooUrl, consumerKey: 'ck_demo', consumerSecret: 'cs_demo', location: 'Main Warehouse' },
    ],
    rules: [
      { match: { sku: 'SOCK-*' }, threshold: 40, critical: 15, packSize: 12, note: 'fast mover: higher minimum, ordered in cases of 12' },
      { match: { tag: 'seasonal' }, ignore: true, note: 'seasonal items are reordered by hand' },
    ],
    channels: [
      { name: 'dubai-team', type: 'console' },
      { name: 'london-team', type: 'console' },
      { name: 'home-team', type: 'console' },
    ],
    routes: [
      { match: { location: 'Dubai*' }, channels: ['dubai-team'] },
      { match: { location: 'London*' }, channels: ['london-team'] },
      { match: { store: 'home' }, channels: ['home-team'] },
    ],
    db: path.join(dir, 'demo.db'),
    reportDir: path.join(dir, 'demo-report'),
  };
}

/**
 * Simulate `days` days of trading: one check per day, a delivery on day 5.
 * Returns the per-day results; the caller decides what to print.
 */
export async function runDemo({ days = 8, dir, loadConfig, openDb, runCheck, onDay = () => {}, log = () => {}, channels }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['demo.db', 'demo.db-wal', 'demo.db-shm']) fs.rmSync(path.join(dir, f), { force: true });
  const catalog = demoCatalog();
  const shopify = await startFakeShopify(catalog);
  const woo = await startFakeWoo(catalog, { perPage: 3 });
  const config = loadConfig({ fileConfig: demoConfig({ shopifyUrl: shopify.url, wooUrl: woo.url, dir }), env: {} });
  const db = openDb(config.dbPath);
  const start = Date.UTC(2026, 10, 2, 7, 0, 0); // fixed dates -> same output every run
  const results = [];
  try {
    for (let day = 0; day < days; day++) {
      if (day > 0) advanceDay(catalog, day === 5 ? { 'TRS-44': { 101: 24 }, 'POUR-SET': 30 } : {});
      const now = start + day * DAY_MS;
      const r = await runCheck({ config, db, now, log, channels, notify: true });
      results.push({ day: day + 1, now, ...r });
      await onDay(results[results.length - 1]);
    }
  } finally {
    db.close();
    await shopify.close();
    await woo.close();
  }
  return { results, config };
}
