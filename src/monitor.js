// One check run: read every store, update state, decide alerts, send one digest per channel.
import fs from 'node:fs';
import path from 'node:path';
import { fetchStore } from './sources/index.js';
import { settingsFor, channelsFor } from './config.js';
import { analyze, salesVelocity, decideAlert } from './analyze.js';
import { buildDigest, renderText } from './format.js';
import { createChannels, dispatch } from './channels.js';
import { summarize } from './summary.js';
import { writeReports } from './report.js';
import { mapLimit, DAY_MS } from './util.js';

/** Cross-process lock so a cron tick and a manual `check` never run at the same time. */
export function acquireLock(file, { staleMs = 30 * 60_000, now = Date.now() } = {}) {
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: now }), { flag: 'wx' });
  } catch {
    let info = {};
    try {
      info = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* unreadable lock = stale */
    }
    if (info.at && now - info.at < staleMs && info.pid !== process.pid) return null;
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: now }));
  }
  return () => fs.rmSync(file, { force: true });
}

/**
 * @param {object} o
 * @param {object} o.config  from loadConfig()
 * @param {object} o.db      from openDb()
 */
export async function runCheck({
  config,
  db,
  fetchImpl = fetch,
  router = null,
  channels: channelOverride,
  mailer,
  now = Date.now(),
  dryRun = false,
  notify = true,
  storeIds,
  log = () => {},
  writeReport = true,
}) {
  const runId = dryRun ? null : db.startRun(now);
  const stores = config.stores.filter((s) => !storeIds?.length || storeIds.includes(s.id));
  if (!stores.length) throw new Error(config.stores.length ? `No store matches ${storeIds.join(', ')}` : 'No stores configured. Set SHOPIFY_* / WC_* / INVENTORY_CSV in .env or add stores to restock.config.json (see README).');

  const firstRun = db.isEmpty();
  const storeResults = [];
  const allItems = [];
  const alerts = [];

  await mapLimit(stores, 3, async (store) => {
    const t0 = Date.now();
    try {
      const { items, warnings } = await fetchStore(store, { fetchImpl, settings: config.defaults });
      for (const it of items) it.storeName = store.name;
      allItems.push(...items);
      storeResults.push({ store: store.id, ok: true, items: items.length, warnings, ms: Date.now() - t0 });
      log(`[${store.id}] ${items.length} items in ${Date.now() - t0} ms${warnings.length ? ` (${warnings.join('; ')})` : ''}`);
    } catch (e) {
      storeResults.push({ store: store.id, ok: false, error: e.message, ms: Date.now() - t0 });
      log(`[${store.id}] FAILED: ${e.message}`);
    }
  });

  const pending = []; // state rows saved after dispatch, so undelivered alerts are retried next run
  const counts = { ok: 0, at_risk: 0, low: 0, critical: 0, out: 0, ignored: 0 };

  for (const item of allItems) {
    const s = settingsFor(item, config);
    if (s.ignore) {
      counts.ignored++;
      continue;
    }
    const prev = db.getItem(item.key);
    if (!dryRun) db.snapshot(item.key, item.available, item.incoming, now);
    const points = db.history(item.key, now - (s.velocityDays + 30) * DAY_MS);
    if (!points.length || points[points.length - 1].taken_at < now) points.push({ taken_at: now, available: item.available });
    const velocity = salesVelocity(points, { now, windowDays: s.velocityDays });
    const a = analyze(item, s, { velocity, now });
    counts[a.level]++;
    const decision = decideAlert(prev, a.level, s, { now, firstRun });
    let alert = null;
    if (decision) {
      alert = { item, analysis: a, kind: decision.kind, prevLevel: prev?.level ?? null, prevAvailable: prev?.available ?? null, channels: channelsFor(item, config), delivered: false };
      alerts.push(alert);
    }
    pending.push({ item, a, prev, alert });
  }

  // ---- digests: one per channel, containing only the items routed to it ----
  const byChannelAlerts = {};
  for (const al of alerts) for (const ch of al.channels.length ? al.channels : ['console']) (byChannelAlerts[ch] ||= []).push(al);

  const reportLink = config.publicBaseUrl ? `${config.publicBaseUrl.replace(/\/$/, '')}/report` : null;
  const willWriteReport = writeReport && !dryRun && allItems.length > 0;
  const reportHtml = willWriteReport ? path.join(config.reportDir, 'stock-report.html') : null;

  const summaries = new Map();
  const digests = {};
  for (const [ch, list] of Object.entries(byChannelAlerts)) {
    const d = buildDigest(list, { maxItems: config.digestMaxItems, timeZone: config.timezone, reportPath: reportLink || reportHtml, now, multiStore: stores.length > 1 });
    const sig = list.map((x) => x.item.key).sort().join('|');
    if (!summaries.has(sig)) summaries.set(sig, await summarize(d, { router, enabled: config.aiSummary, log }));
    d.summary = summaries.get(sig).text;
    digests[ch] = d;
  }

  let deliveries = [];
  if (alerts.length && notify && !dryRun) {
    let channels = channelOverride;
    if (!channels) {
      const made = createChannels(config.channels, { fetchImpl, mailer });
      for (const e of made.errors) log(`[channel] ${e}`);
      channels = made.channels;
    }
    if (byChannelAlerts.console || !channels.length) channels = [...channels, { name: 'console', type: 'console', send: async (d) => log(`\n${renderText(d)}\n`) }];
    deliveries = await dispatch(digests, channels);
    for (const r of deliveries) log(`[notify] ${r.channel}: ${r.ok ? 'sent' : `FAILED ${r.error}`}`);
    const okSet = new Set(deliveries.filter((r) => r.ok).map((r) => r.channel));
    for (const al of alerts) al.delivered = (al.channels.length ? al.channels : ['console']).some((c) => okSet.has(c));
  } else if (alerts.length && !dryRun) {
    for (const al of alerts) al.delivered = true; // --no-notify: record as handled so it is not re-sent
  }

  // ---- persist state ----
  if (!dryRun) {
    for (const { item, a, prev, alert } of pending) {
      const undelivered = alert && !alert.delivered;
      const level = undelivered ? prev?.level ?? null : a.level;
      db.saveItem({
        key: item.key,
        store_id: item.storeId,
        sku: item.sku,
        title: item.title,
        variant_title: item.variantTitle || '',
        location: item.location,
        vendor: item.vendor || '',
        available: item.available,
        incoming: item.incoming || 0,
        level,
        level_since: prev && prev.level === level ? prev.level_since : now,
        last_alert_at: alert && !undelivered ? now : prev?.last_alert_at ?? null,
        last_alert_level: alert && !undelivered ? (alert.kind === 'recovered' ? 'ok' : a.level) : prev?.last_alert_level ?? null,
        snoozed_until: prev?.snoozed_until && prev.snoozed_until > now ? prev.snoozed_until : null,
        last_seen_at: now,
        data: { ...pick(item), analysis: a },
      });
      if (alert && alert.delivered) {
        db.addAlert({ runId, key: item.key, sku: item.sku, title: [item.title, item.variantTitle].filter(Boolean).join(' / '), location: item.location, kind: alert.kind, level: a.level, prevLevel: alert.prevLevel, available: item.available, threshold: a.threshold, reorderQty: a.reorderQty, channels: alert.channels.join(','), at: now });
      }
    }
    for (const r of storeResults) if (r.ok) db.forgetStale(r.store, now - 7 * DAY_MS);
    db.prune(now);
  }
  // Reports are written after the state is saved, so they show this run's numbers.
  const reportFiles = willWriteReport ? writeReports(db, config, { now, dir: config.reportDir, formats: ['html', 'csv'] }) : null;

  const summary = {
    runId,
    firstRun,
    stores: storeResults,
    items: allItems.length,
    counts,
    open: counts.at_risk + counts.low + counts.critical + counts.out,
    alerts: alerts.map((a) => ({ key: a.item.key, sku: a.item.sku, kind: a.kind, level: a.analysis.level, delivered: a.delivered })),
    deliveries,
    digests,
    reportFiles,
    dryRun,
  };
  if (!dryRun) {
    const failed = storeResults.filter((r) => !r.ok).length;
    db.finishRun(runId, { now: Date.now(), status: failed ? (failed === storeResults.length ? 'failed' : 'partial') : 'ok', items: allItems.length, alerts: alerts.length, summary: { stores: storeResults, counts } });
  }
  return summary;
}

function pick(item) {
  const { key, storeId, storeName, source, productId, variantId, sku, title, variantTitle, vendor, productType, tags, location, locationId, available, incoming, committed, price, unitCost, currency, adminUrl, productUrl } = item;
  return { key, storeId, storeName, source, productId, variantId, sku, title, variantTitle, vendor, productType, tags, location, locationId, available, incoming, committed, price, unitCost, currency, adminUrl, productUrl };
}

