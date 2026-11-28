// CSV / JSON connector for ERPs, WMS exports, Google Sheets ("Publish to web" CSV link) or other platforms.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchJson, parseCsv, toNumber } from '../util.js';

const pick = (row, ...names) => {
  for (const n of names) if (row[n] !== undefined && row[n] !== '') return row[n];
  return undefined;
};

export function rowToItem(row, store) {
  const sku = String(pick(row, 'sku', 'item', 'item_code', 'code') ?? '').trim();
  const title = String(pick(row, 'title', 'name', 'product', 'product_name', 'description') ?? sku);
  const available = toNumber(pick(row, 'available', 'quantity', 'qty', 'stock', 'on_hand', 'stock_quantity', 'inventory'));
  if (!sku && !title) return null;
  if (available === null) return null;
  const location = String(pick(row, 'location', 'warehouse', 'site') ?? store.location ?? 'Main warehouse');
  const platform = {};
  for (const [k, names] of Object.entries({ threshold: ['threshold', 'min', 'min_stock', 'reorder_point'], critical: ['critical'], leadTimeDays: ['lead_time_days', 'lead_time'], packSize: ['pack_size', 'case_pack'], moq: ['moq', 'min_order'] })) {
    const n = toNumber(pick(row, ...names));
    if (n !== null) platform[k] = n;
  }
  const tags = pick(row, 'tags');
  return {
    key: `${store.id}:${sku || title}@${location}`,
    storeId: store.id,
    source: store.type,
    productId: sku || title,
    variantId: sku || title,
    sku,
    title,
    variantTitle: String(pick(row, 'variant', 'variant_title', 'option') ?? ''),
    vendor: String(pick(row, 'vendor', 'supplier', 'brand') ?? ''),
    productType: String(pick(row, 'product_type', 'category', 'type') ?? ''),
    tags: tags ? String(tags).split(/[|,]/).map((t) => t.trim()).filter(Boolean) : [],
    price: toNumber(pick(row, 'price')),
    unitCost: toNumber(pick(row, 'unit_cost', 'cost')),
    locationId: location,
    location,
    available,
    incoming: toNumber(pick(row, 'incoming', 'on_order')) ?? 0,
    committed: toNumber(pick(row, 'committed', 'reserved')) ?? 0,
    platform: Object.keys(platform).length ? platform : undefined,
    velocityHint: toNumber(pick(row, 'daily_sales', 'avg_daily_sales', 'velocity')) ?? undefined,
    adminUrl: pick(row, 'url', 'link', 'admin_url') || null,
  };
}

export async function fetchFile(store, { fetchImpl = fetch, cwd = process.cwd() } = {}) {
  let text;
  if (store.url) text = (await fetchJson(store.url, { fetchImpl, headers: { accept: '*/*' } })).text;
  else text = await fs.readFile(path.resolve(cwd, store.file), 'utf8');
  const isJson = store.type === 'json' || /^\s*[[{]/.test(text);
  let rows;
  if (isJson) {
    const parsed = JSON.parse(text);
    rows = (Array.isArray(parsed) ? parsed : parsed.items || []).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase().replace(/\s+/g, '_'), v])));
  } else rows = parseCsv(text);
  const items = [];
  let skipped = 0;
  for (const r of rows) {
    const it = rowToItem(r, store);
    if (it) items.push(it);
    else skipped++;
  }
  return { items, warnings: skipped ? [`${skipped} rows skipped (no sku/title or quantity)`] : [] };
}
