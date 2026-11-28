// Turns alerts into one digest per channel and renders it for each chat/email format.
import { LEVEL_META } from './analyze.js';
import { escapeHtml, plural } from './util.js';

const SECTION_ORDER = ['out', 'critical', 'low', 'at_risk', 'recovered'];

export function fmtQty(n) {
  return Number.isInteger(n) ? String(n) : n == null ? '-' : n.toFixed(1);
}

export function fmtDate(ms, timeZone) {
  if (!ms) return '';
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone }).format(new Date(ms));
}

export function fmtMoney(n, currency) {
  if (n == null) return '';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${Math.round(n)} ${currency || ''}`.trim();
  }
}

/** One alert -> digest entry. */
export function toEntry(alert) {
  const { item, analysis: a, kind } = alert;
  return {
    key: item.key,
    section: kind === 'recovered' ? 'recovered' : a.level,
    kind,
    name: [item.title, item.variantTitle].filter(Boolean).join(' / '),
    sku: item.sku,
    store: item.storeName || item.storeId,
    location: item.location,
    vendor: item.vendor,
    available: item.available,
    incoming: item.incoming || 0,
    threshold: a.threshold,
    velocity: a.velocity,
    daysOfCover: a.daysOfCover,
    stockoutAt: a.stockoutAt,
    reorderQty: a.reorderQty,
    reorderCost: a.reorderCost,
    currency: item.currency,
    url: item.adminUrl || item.productUrl || null,
    prevAvailable: alert.prevAvailable,
  };
}

/** Build a channel-neutral digest. */
export function buildDigest(alerts, { maxItems = 25, timeZone, summary, reportPath, now = Date.now(), multiStore = false } = {}) {
  const entries = alerts.map(toEntry);
  entries.sort((x, y) => SECTION_ORDER.indexOf(x.section) - SECTION_ORDER.indexOf(y.section) || (x.daysOfCover ?? 1e9) - (y.daysOfCover ?? 1e9) || x.available - y.available);
  const shown = entries.slice(0, maxItems);
  const sections = SECTION_ORDER.map((s) => ({ level: s, ...LEVEL_META[s], entries: shown.filter((e) => e.section === s) })).filter((s) => s.entries.length);
  const open = entries.filter((e) => e.section !== 'recovered');
  const counts = Object.fromEntries(SECTION_ORDER.map((s) => [s, entries.filter((e) => e.section === s).length]));
  const totalCost = open.reduce((acc, e) => acc + (e.reorderCost || 0), 0);
  const currency = open.find((e) => e.currency)?.currency;
  let title;
  if (open.length) title = `Restock alert: ${plural(open.length, 'item')} need${open.length === 1 ? 's' : ''} action`;
  else title = `Restocked: ${plural(counts.recovered, 'item')} back in stock`;
  return { title, generatedAt: now, timeZone, counts, total: entries.length, sections, more: entries.length - shown.length, summary, reportPath, totalCost: totalCost || null, currency, multiStore, entries };
}

function details(e, d) {
  const bits = [];
  if (e.section === 'recovered') {
    bits.push(`now ${fmtQty(e.available)} in stock${e.prevAvailable != null ? ` (was ${fmtQty(e.prevAvailable)})` : ''}`);
    return bits;
  }
  bits.push(`${fmtQty(e.available)} left (min ${e.threshold})`);
  if (e.velocity) bits.push(`sells ~${fmtQty(e.velocity)}/day`);
  if (e.daysOfCover != null && e.available > 0) bits.push(`runs out ~${fmtDate(e.stockoutAt, d.timeZone)} (${fmtQty(e.daysOfCover)} d)`);
  if (e.incoming) bits.push(`${fmtQty(e.incoming)} incoming`);
  if (e.reorderQty) bits.push(`reorder ${e.reorderQty}${e.reorderCost ? ` (≈${fmtMoney(e.reorderCost, e.currency)})` : ''}`);
  if (e.kind === 'reminder') bits.push('still open');
  return bits;
}

const where = (e, d) => [e.sku ? `SKU ${e.sku}` : '', d.multiStore ? e.store : '', e.location].filter(Boolean).join(' · ');

function countsLine(d) {
  const c = d.counts;
  return [c.out && `${c.out} out of stock`, c.critical && `${c.critical} critical`, c.low && `${c.low} low`, c.at_risk && `${c.at_risk} at risk`, c.recovered && `${c.recovered} restocked`].filter(Boolean).join(', ');
}

function footer(d) {
  const lines = [];
  if (d.more > 0) lines.push(`+ ${d.more} more item${d.more === 1 ? '' : 's'}${d.reportPath ? `, full list in ${d.reportPath}` : ''}`);
  if (d.totalCost) lines.push(`Estimated reorder value: ${fmtMoney(d.totalCost, d.currency)}`);
  return lines;
}

export function renderText(d) {
  const out = [d.title, countsLine(d)];
  if (d.summary) out.push('', d.summary);
  for (const s of d.sections) {
    out.push('', `${s.emoji} ${s.label}`);
    for (const e of s.entries) out.push(`- ${e.name} [${where(e, d)}]: ${details(e, d).join(', ')}${e.url ? `\n  ${e.url}` : ''}`);
  }
  const f = footer(d);
  if (f.length) out.push('', ...f);
  return out.join('\n');
}

const slackEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderSlack(d) {
  const out = [`*${slackEsc(d.title)}*`, `_${countsLine(d)}_`];
  if (d.summary) out.push('', `> ${slackEsc(d.summary)}`);
  for (const s of d.sections) {
    out.push('', `${s.emoji} *${s.label}*`);
    for (const e of s.entries) {
      const name = e.url ? `<${e.url}|${slackEsc(e.name)}>` : `*${slackEsc(e.name)}*`;
      out.push(`• ${name} · ${slackEsc(where(e, d))}\n   ${slackEsc(details(e, d).join(' · '))}`);
    }
  }
  const f = footer(d);
  if (f.length) out.push('', ...f.map((x) => `_${slackEsc(x)}_`));
  return out.join('\n');
}

export function renderMarkdown(d) {
  // Discord and Teams (Adaptive Card TextBlock) both understand **bold** and [text](url).
  const esc = (s) => String(s ?? '').replace(/([*_`~[\]|])/g, '\\$1');
  const out = [`**${esc(d.title)}**`, countsLine(d)];
  if (d.summary) out.push('', `> ${esc(d.summary)}`);
  for (const s of d.sections) {
    out.push('', `${s.emoji} **${s.label}**`);
    for (const e of s.entries) {
      const name = e.url ? `[${esc(e.name)}](<${e.url}>)` : `**${esc(e.name)}**`;
      out.push(`- ${name} · ${esc(where(e, d))}: ${esc(details(e, d).join(' · '))}`);
    }
  }
  const f = footer(d);
  if (f.length) out.push('', ...f.map((x) => `*${esc(x)}*`));
  return out.join('\n');
}

export function renderTelegram(d) {
  const out = [`<b>${escapeHtml(d.title)}</b>`, `<i>${escapeHtml(countsLine(d))}</i>`];
  if (d.summary) out.push('', `<blockquote>${escapeHtml(d.summary)}</blockquote>`);
  for (const s of d.sections) {
    out.push('', `${s.emoji} <b>${s.label}</b>`);
    for (const e of s.entries) {
      const name = e.url ? `<a href="${escapeHtml(e.url)}">${escapeHtml(e.name)}</a>` : `<b>${escapeHtml(e.name)}</b>`;
      out.push(`• ${name} · ${escapeHtml(where(e, d))}\n   ${escapeHtml(details(e, d).join(' · '))}`);
    }
  }
  const f = footer(d);
  if (f.length) out.push('', ...f.map((x) => `<i>${escapeHtml(x)}</i>`));
  return out.join('\n');
}

export function renderEmailHtml(d) {
  const rows = d.sections
    .map(
      (s) => `<tr><td colspan="6" style="padding:14px 8px 6px;font-weight:700;color:${s.color}">${s.emoji} ${escapeHtml(s.label)} (${s.entries.length})</td></tr>` +
        s.entries
          .map(
            (e) => `<tr style="border-top:1px solid #e5e7eb">
<td style="padding:6px 8px">${e.url ? `<a href="${escapeHtml(e.url)}">${escapeHtml(e.name)}</a>` : escapeHtml(e.name)}<div style="color:#6b7280;font-size:12px">${escapeHtml(where(e, d))}</div></td>
<td style="padding:6px 8px;text-align:right;font-weight:700;color:${s.color}">${fmtQty(e.available)}</td>
<td style="padding:6px 8px;text-align:right">${e.section === 'recovered' ? '' : e.threshold}</td>
<td style="padding:6px 8px;text-align:right">${e.velocity ? `${fmtQty(e.velocity)}/day` : '-'}</td>
<td style="padding:6px 8px">${e.daysOfCover != null && e.available > 0 ? `${fmtDate(e.stockoutAt, d.timeZone)} (${fmtQty(e.daysOfCover)} d)` : '-'}</td>
<td style="padding:6px 8px;text-align:right;font-weight:700">${e.reorderQty || '-'}</td></tr>`,
          )
          .join(''),
    )
    .join('');
  const f = footer(d);
  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#111827;max-width:820px">
<h2 style="margin:0 0 4px">${escapeHtml(d.title)}</h2>
<p style="margin:0 0 12px;color:#4b5563">${escapeHtml(countsLine(d))}</p>
${d.summary ? `<p style="background:#f3f4f6;border-left:4px solid #2563eb;padding:10px 12px">${escapeHtml(d.summary)}</p>` : ''}
<table style="border-collapse:collapse;width:100%;font-size:14px">
<tr style="text-align:left;color:#6b7280;font-size:12px"><th style="padding:6px 8px">Product</th><th style="padding:6px 8px;text-align:right">In stock</th><th style="padding:6px 8px;text-align:right">Min</th><th style="padding:6px 8px;text-align:right">Sales</th><th style="padding:6px 8px">Runs out</th><th style="padding:6px 8px;text-align:right">Reorder</th></tr>
${rows}</table>
${f.map((x) => `<p style="color:#4b5563">${escapeHtml(x)}</p>`).join('')}
<p style="color:#9ca3af;font-size:12px">Sent by Inventory Restock Notifier</p></body></html>`;
}

/** JSON body for generic webhooks (n8n, Make, Zapier, ERP). */
export function renderJson(d) {
  return {
    event: 'inventory.restock_alert',
    title: d.title,
    generated_at: new Date(d.generatedAt).toISOString(),
    counts: d.counts,
    summary: d.summary || null,
    estimated_reorder_value: d.totalCost,
    currency: d.currency || null,
    items: d.entries.map((e) => ({
      key: e.key,
      status: e.section,
      alert: e.kind,
      name: e.name,
      sku: e.sku,
      store: e.store,
      location: e.location,
      vendor: e.vendor,
      available: e.available,
      incoming: e.incoming,
      threshold: e.threshold,
      daily_sales: e.velocity,
      days_of_cover: e.daysOfCover,
      stockout_date: e.stockoutAt ? new Date(e.stockoutAt).toISOString().slice(0, 10) : null,
      reorder_qty: e.reorderQty,
      reorder_cost: e.reorderCost,
      url: e.url,
    })),
  };
}

/** Split long text on line breaks so each part fits a channel's limit. */
export function chunk(text, max) {
  if (text.length <= max) return [text];
  const parts = [];
  let cur = '';
  for (const line of text.split('\n')) {
    const l = line.length > max ? line.slice(0, max - 1) + '…' : line;
    if (cur.length + l.length + 1 > max) {
      parts.push(cur);
      cur = l;
    } else cur = cur ? `${cur}\n${l}` : l;
  }
  if (cur) parts.push(cur);
  return parts;
}

