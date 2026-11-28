import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoCatalog, startFakeShopify, startFakeWoo } from '../src/demo.js';
import { fetchShopify, normaliseShop } from '../src/sources/shopify.js';
import { fetchWooCommerce } from '../src/sources/woocommerce.js';
import { fetchFile } from '../src/sources/file.js';

const shopStore = (url, extra = {}) => ({ id: 's', type: 'shopify', shop: 'acme', token: 'shpat_demo', baseUrl: url, ...extra });

test('normaliseShop', () => {
  assert.equal(normaliseShop('acme'), 'acme.myshopify.com');
  assert.equal(normaliseShop('https://acme.myshopify.com/admin'), 'acme.myshopify.com');
});

test('shopify: pages through variants, one item per location, skips untracked', async () => {
  const fake = await startFakeShopify(demoCatalog());
  try {
    const { items } = await fetchShopify(shopStore(fake.url, { pageSize: 2 }));
    assert.equal(fake.stats.calls, 4, '7 variants / 2 per page');
    assert.equal(items.length, 12, '6 tracked variants x 2 locations');
    const tr = items.find((i) => i.sku === 'TRS-42' && i.location === 'Dubai Warehouse');
    assert.equal(tr.available, 26);
    assert.equal(tr.variantTitle, 'Size 42');
    assert.equal(tr.unitCost, 48);
    assert.equal(tr.key, 's:9001@101');
    assert.match(tr.adminUrl, /admin\.shopify\.com\/store\/acme\/products\/501\/variants\/9001/);
    assert.equal(items.find((i) => i.sku === 'HV-5L').variantTitle, '', '"Default Title" is hidden');
    assert.equal(items.find((i) => i.sku === 'GEL-CIT' && i.locationId === '101').incoming, 40);
    assert.ok(!items.some((i) => i.sku === 'GIFT-50'));
  } finally {
    await fake.close();
  }
});

test('shopify: total mode, location filter, throttling and bad token', async () => {
  const fake = await startFakeShopify(demoCatalog(), { throttleFirst: 1 });
  try {
    const t0 = Date.now();
    const total = await fetchShopify(shopStore(fake.url, { stockMode: 'total' }));
    assert.ok(Date.now() - t0 >= 900, 'waited for the throttle bucket to refill');
    assert.equal(total.items.find((i) => i.sku === 'TRS-42').available, 66);
    assert.equal(total.items.length, 6);
    const london = await fetchShopify(shopStore(fake.url, { locations: ['London*'] }));
    assert.ok(london.items.every((i) => i.location === 'London Warehouse'));
    await assert.rejects(fetchShopify(shopStore(fake.url, { token: 'wrong' })), (e) => e.status === 401);
  } finally {
    await fake.close();
  }
});

test('woocommerce: pagination, variations, parent-managed stock, low_stock_amount', async () => {
  const fake = await startFakeWoo(demoCatalog(), { perPage: 2 });
  try {
    const { items, warnings } = await fetchWooCommerce({ id: 'w', url: fake.url, consumerKey: 'ck_demo', consumerSecret: 'cs_demo' });
    const skus = items.map((i) => i.sku).sort();
    assert.deepEqual(skus, ['APRON-CHAR', 'APRON-SAND', 'POUR-SET', 'SKILLET-26', 'WRAP-3']);
    const sand = items.find((i) => i.sku === 'APRON-SAND');
    assert.equal(sand.variantTitle, 'Sand');
    assert.equal(sand.available, 7);
    assert.equal(sand.vendor, 'Loom');
    assert.equal(items.find((i) => i.sku === 'WRAP-3').available, 5, 'variable product with stock on the parent');
    assert.deepEqual(items.find((i) => i.sku === 'SKILLET-26').platform, { threshold: 21 }, 'Woo "stock <= 20" == our "< 21"');
    assert.match(warnings.join(), /1 products\/variations have "Manage stock" off/);
  } finally {
    await fake.close();
  }
});

test('woocommerce: query-string auth and auth failure', async () => {
  const fake = await startFakeWoo(demoCatalog());
  try {
    const { items } = await fetchWooCommerce({ id: 'w', url: fake.url, consumerKey: 'ck_demo', consumerSecret: 'cs_demo', queryStringAuth: true });
    assert.equal(items.length, 5);
    await assert.rejects(fetchWooCommerce({ id: 'w', url: fake.url, consumerKey: 'x', consumerSecret: 'y' }), (e) => e.status === 401 && !/cs_demo/.test(e.message));
  } finally {
    await fake.close();
  }
});

test('csv: semicolons, European decimals, header aliases, per-row thresholds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restock-'));
  const f = path.join(dir, 'stock.csv');
  fs.writeFileSync(f, '﻿SKU;Product Name;Warehouse;Qty;Min Stock;Supplier;Unit Cost;Daily Sales\nA-1;"Mug; blue";Riyadh;4;8;Clay Co;2,50;1,5\nB-2;Plate;Riyadh;20;;Clay Co;;\n;;;;;\n');
  const { items } = await fetchFile({ id: 'c', type: 'csv', file: f });
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Mug; blue');
  assert.equal(items[0].location, 'Riyadh');
  assert.equal(items[0].unitCost, 2.5);
  assert.equal(items[0].velocityHint, 1.5);
  assert.deepEqual(items[0].platform, { threshold: 8 });
  assert.equal(items[1].platform, undefined);
});
