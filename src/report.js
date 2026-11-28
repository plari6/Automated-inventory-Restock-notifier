// Reports from the latest state: HTML stock dashboard, purchase-order CSV (by supplier), JSON.
import fs from 'node:fs';
import path from 'node:path';
import { LEVEL_META, rank } from './analyze.js';
import { escapeHtml, toCsv, isoDate } from './util.js';
import { fmtDate, fmtMoney, fmtQty } from './format.js';

export function reportRows(db, { store, all = false } = {}) {
  return db
    .items({ store })
    .filter((r) => r.data?.analysis)
    .map((r) => ({ ...r.data, level: r.level || r.data.analysis.level, levelSince: r.level_since, snoozedUntil: r.snoozed_until, a: r.data.analysis }))
    .filter((r) => all || rank(r.level) > 0 || r.a.level !== 'ok')
    .sort((x, y) => rank(y.level) - rank(x.level) || (x.a.daysOfCover ?? 1e9) - (y.a.daysOfCover ?? 1e9) || String(x.sku).localeCompare(String(y.sku)));
}

export const PO_COLUMNS = [
  { key: 'vendor', label: 'Supplier', value: (r) => r.vendor || '(no supplier)' },
  { key: 'sku', label: 'SKU' },
  { key: 'title', label: 'Product' },
  { key: 'variantTitle', label: 'Variant' },
  { key: 'location', label: 'Location' },
  { key: 'storeId', label: 'Store' },
  { key: 'level', label: 'Status' },
  { key: 'available', label: 'Available' },
  { key: 'incoming', label: 'Incoming' },
  { label: 'Threshold', value: (r) => r.a.threshold },
  { label: 'Daily sales', value: (r) => r.a.velocity ?? '' },
  { label: 'Days left', value: (r) => r.a.daysOfCover ?? '' },
  { label: 'Stockout date', value: (r) => (r.a.stockoutAt && r.available > 0 ? isoDate(r.a.stockoutAt) : '') },
  { label: 'Reorder qty', value: (r) => r.a.reorderQty },
  { label: 'Unit cost', value: (r) => r.unitCost ?? '' },
  { label: 'Line cost', value: (r) => r.a.reorderCost ?? '' },
  { label: 'Link', value: (r) => r.adminUrl || r.productUrl || '' },
];

export function purchaseOrderCsv(rows) {
  const lines = rows.filter((r) => r.a.reorderQty > 0).sort((x, y) => String(x.vendor).localeCompare(String(y.vendor)) || rank(y.level) - rank(x.level));
  return toCsv(lines, PO_COLUMNS);
}

export function renderHtmlReport(rows, { now = Date.now(), timeZone, title = 'Inventory restock report' } = {}) {
  const open = rows.filter((r) => rank(r.level) > 0);
  const count = (l) => open.filter((r) => r.level === l).length;
  const total = open.reduce((a, r) => a + (r.a.reorderCost || 0), 0);
  const currency = open.find((r) => r.currency)?.currency;
  const card = (label, n, color) => `<div class="card"><div class="n" style="color:${color}">${n}</div><div>${label}</div></div>`;
  const body = rows
    .map((r) => {
      const m = LEVEL_META[r.level] || LEVEL_META.ok;
      const name = [r.title, r.variantTitle].filter(Boolean).join(' / ');
      const link = r.adminUrl || r.productUrl;
      return `<tr data-level="${r.level}">
<td><span class="pill" style="background:${m.color}">${escapeHtml(m.label)}</span>${r.snoozedUntil && r.snoozedUntil > now ? ' <span class="muted">snoozed</span>' : ''}</td>
<td>${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>` : escapeHtml(name)}<div class="muted">${escapeHtml(r.sku || '')}</div></td>
<td>${escapeHtml(r.location || '')}<div class="muted">${escapeHtml(r.storeName || r.storeId)}</div></td>
<td>${escapeHtml(r.vendor || '')}</td>
<td class="num b">${fmtQty(r.available)}</td><td class="num">${r.incoming ? fmtQty(r.incoming) : ''}</td><td class="num">${r.a.threshold}</td>
<td class="num">${r.a.velocity != null ? fmtQty(r.a.velocity) : '-'}</td>
<td>${r.a.daysOfCover != null && r.available > 0 ? `${fmtQty(r.a.daysOfCover)} d · ${fmtDate(r.a.stockoutAt, timeZone)}` : r.available <= 0 ? 'now' : '-'}</td>
<td class="num b">${r.a.reorderQty || ''}</td><td class="num">${r.a.reorderCost != null && r.a.reorderQty ? fmtMoney(r.a.reorderCost, r.currency) : ''}</td></tr>`;
    })
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#111827;--mut:#6b7280;--line:#e5e7eb;--card:#f9fafb}
@media(prefers-color-scheme:dark){:root{--bg:#0b0f17;--fg:#e5e7eb;--mut:#9ca3af;--line:#1f2937;--card:#111827}}
body{font:14px/1.45 -apple-system,Segoe UI,Roboto,Arial,sans-serif;background:var(--bg);color:var(--fg);margin:24px}
h1{margin:0 0 4px;font-size:22px}.muted{color:var(--mut);font-size:12px}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;min-width:120px}.card .n{font-size:26px;font-weight:700}
table{border-collapse:collapse;width:100%}th,td{padding:8px;border-bottom:1px solid var(--line);vertical-align:top;text-align:left}th{font-size:12px;color:var(--mut);position:sticky;top:0;background:var(--bg)}
.num{text-align:right;font-variant-numeric:tabular-nums}.b{font-weight:700}.pill{color:#fff;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:700;white-space:nowrap}
a{color:#2563eb}input{padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);width:260px}
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<div class="muted">Generated ${escapeHtml(new Date(now).toLocaleString('en-GB', { timeZone }))}</div>
<div class="cards">${card('Out of stock', count('out'), LEVEL_META.out.color)}${card('Critical', count('critical'), LEVEL_META.critical.color)}${card('Low', count('low'), LEVEL_META.low.color)}${card('Running out soon', count('at_risk'), LEVEL_META.at_risk.color)}${total ? card('Reorder value', fmtMoney(total, currency), 'inherit') : ''}</div>
<p><input id="q" placeholder="Filter by product, SKU, location, supplier" oninput="const v=this.value.toLowerCase();for(const tr of document.querySelectorAll('tbody tr'))tr.style.display=tr.textContent.toLowerCase().includes(v)?'':'none'"></p>
<table><thead><tr><th>Status</th><th>Product</th><th>Location</th><th>Supplier</th><th class="num">Available</th><th class="num">Incoming</th><th class="num">Min</th><th class="num">Sales/day</th><th>Runs out</th><th class="num">Reorder</th><th class="num">Cost</th></tr></thead>
<tbody>${body || '<tr><td colspan="11">Everything is above its threshold.</td></tr>'}</tbody></table>
</body></html>`;
}

/** Write the reports to `dir`. Returns the file paths. */
export function writeReports(db, config, { now = Date.now(), dir = config.reportDir, formats = ['html', 'csv', 'json'], all = false, store } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const rows = reportRows(db, { all, store });
  const out = {};
  if (formats.includes('html')) {
    out.html = path.join(dir, 'stock-report.html');
    fs.writeFileSync(out.html, renderHtmlReport(rows, { now, timeZone: config.timezone }));
  }
  if (formats.includes('csv')) {
    out.csv = path.join(dir, 'purchase-order.csv');
    fs.writeFileSync(out.csv, purchaseOrderCsv(rows));
  }
  if (formats.includes('json')) {
    out.json = path.join(dir, 'stock.json');
    fs.writeFileSync(out.json, JSON.stringify(rows.map(({ a, ...r }) => ({ ...r, analysis: a })), null, 2));
  }
  return out;
}
