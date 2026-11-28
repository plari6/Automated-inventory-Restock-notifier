import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoCatalog, demoConfig, startFakeShopify, startFakeWoo, advanceDay } from '../src/demo.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { runCheck, acquireLock } from '../src/monitor.js';

const D = 86_400_000;
const T0 = Date.UTC(2026, 10, 2, 7);

async function lab(t, mutate = (c) => c) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restock-mon-'));
  const catalog = demoCatalog();
  const shopify = await startFakeShopify(catalog);
  const woo = await startFakeWoo(catalog);
  const config = loadConfig({ fileConfig: mutate(demoConfig({ shopifyUrl: shopify.url, wooUrl: woo.url, dir })), env: {} });
  const db = openDb(config.dbPath);
  const sent = [];
  const capture = (name, fail = false) => ({ name, type: 'test', send: async (d) => { if (fail) throw new Error('boom'); sent.push({ name, d }); } });
  t.after(async () => {
    db.close();
    await shopify.close();
    await woo.close();
  });
  return { catalog, config, db, sent, capture, dir };
}

test('first run: open items go to the right warehouse team, state + report saved', async (t) => {
  const { config, db, sent, capture } = await lab(t);
  const channels = ['dubai-team', 'london-team', 'home-team'].map((n) => capture(n));
  const r = await runCheck({ config, db, channels, now: T0 });
  assert.equal(r.firstRun, true);
  assert.equal(r.items, 17);
  assert.equal(r.counts.ignored, 2, 'seasonal headlamp ignored at both locations');
  assert.ok(r.alerts.every((a) => a.kind === 'open' && a.delivered));
  const dubai = sent.find((s) => s.name === 'dubai-team').d;
  assert.ok(dubai.entries.every((e) => e.location === 'Dubai Warehouse'));
  assert.deepEqual(dubai.entries.map((e) => e.sku), ['TRS-44']);
  const home = sent.find((s) => s.name === 'home-team').d;
  assert.deepEqual(home.entries.map((e) => e.sku).sort(), ['APRON-SAND', 'WRAP-3']);
  assert.ok(home.summary.length > 10);
  assert.ok(fs.existsSync(r.reportFiles.html) && fs.existsSync(r.reportFiles.csv));
  assert.equal(db.alerts().length, r.alerts.length);
});

test('no repeat within remindHours; escalation and recovery alert', async (t) => {
  const { catalog, config, db, sent, capture } = await lab(t);
  const channels = ['dubai-team', 'london-team', 'home-team'].map((n) => capture(n));
  await runCheck({ config, db, channels, now: T0 });
  sent.length = 0;
  const r2 = await runCheck({ config, db, channels, now: T0 + 3_600_000 });
  assert.equal(r2.alerts.length, 0, 'same levels one hour later: silent');

  catalog.shopify.variants.find((v) => v.sku === 'TRS-44').stock[101] = 0; // sold out
  catalog.woo.products.find((p) => p.sku === 'WRAP-3').stock_quantity = 50; // delivery
  const r3 = await runCheck({ config, db, channels, now: T0 + 2 * 3_600_000 });
  const kinds = Object.fromEntries(r3.alerts.map((a) => [a.sku, a.kind]));
  assert.equal(kinds['TRS-44'], 'worse');
  assert.equal(kinds['WRAP-3'], 'recovered');
  const home = sent.find((s) => s.name === 'home-team').d;
  assert.equal(home.counts.recovered, 1);
});

test('undelivered alerts are retried on the next run; other channels still get theirs', async (t) => {
  const { config, db, capture } = await lab(t);
  const failing = [capture('dubai-team', true), capture('london-team'), capture('home-team')];
  const r1 = await runCheck({ config, db, channels: failing, now: T0 });
  assert.equal(r1.alerts.find((a) => a.sku === 'TRS-44').delivered, false);
  assert.equal(r1.alerts.find((a) => a.sku === 'WRAP-3').delivered, true);
  const ok = ['dubai-team', 'london-team', 'home-team'].map((n) => capture(n));
  const r2 = await runCheck({ config, db, channels: ok, now: T0 + 60_000 });
  assert.deepEqual(r2.alerts.map((a) => a.sku), ['TRS-44']);
});

test('dry run sends nothing and saves nothing', async (t) => {
  const { config, db, sent, capture } = await lab(t);
  const r = await runCheck({ config, db, channels: [capture('dubai-team')], now: T0, dryRun: true });
  assert.ok(r.alerts.length > 0);
  assert.ok(Object.keys(r.digests).length > 0, 'digests are built so --dry-run can print them');
  assert.equal(sent.length, 0);
  assert.equal(db.isEmpty(), true);
  assert.equal(db.lastRun(), null);
});

test('a failing store does not stop the others and the run is marked partial', async (t) => {
  const { config, db, capture } = await lab(t, (c) => ({ ...c, stores: [...c.stores, { id: 'broken', type: 'woocommerce', url: 'http://127.0.0.1:9', consumerKey: 'a', consumerSecret: 'b', timeoutMs: 500, retries: 0 }] }));
  const r = await runCheck({ config, db, channels: ['dubai-team', 'london-team', 'home-team'].map((n) => capture(n)), now: T0 });
  const broken = r.stores.find((s) => s.store === 'broken');
  assert.equal(broken.ok, false);
  assert.equal(r.items, 17);
  assert.equal(db.lastRun().status, 'partial');
});

test('velocity from daily snapshots feeds days-of-cover and reorder qty', async (t) => {
  const { catalog, config, db, capture } = await lab(t);
  const channels = ['dubai-team', 'london-team', 'home-team'].map((n) => capture(n));
  for (let d = 0; d < 4; d++) {
    if (d) advanceDay(catalog);
    await runCheck({ config, db, channels, now: T0 + d * D });
  }
  const trs = db.getItem('outdoor:9001@101');
  const a = JSON.parse(trs.data).analysis;
  assert.equal(a.velocity, 3);
  assert.equal(trs.available, 17);
  assert.equal(a.daysOfCover, 5.7);
  assert.equal(trs.level, 'at_risk', 'above 10 but gone before the 7-day lead time');
});

test('lock file blocks a second concurrent run', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'restock-lock-')), 'x.lock');
  const release = acquireLock(f);
  assert.ok(release);
  fs.writeFileSync(f, JSON.stringify({ pid: -1, at: Date.now() }));
  assert.equal(acquireLock(f), null);
  fs.writeFileSync(f, JSON.stringify({ pid: -1, at: Date.now() - 3_600_000 }));
  assert.ok(acquireLock(f), 'stale lock is taken over');
});
