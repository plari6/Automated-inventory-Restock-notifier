// Command-line interface: restock <command> [options]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { runCheck, acquireLock } from './monitor.js';
import { writeReports, reportRows } from './report.js';
import { createChannels, dispatch } from './channels.js';
import { fetchStore } from './sources/index.js';
import { buildDigest, renderText, fmtQty, fmtDate } from './format.js';
import { LEVEL_META } from './analyze.js';
import { runDemo } from './demo.js';
import { startService } from './server.js';
import { createRouterFromEnv } from './ai/index.js';
import { DAY_MS, shorten } from './util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Inventory Restock Notifier - alerts warehouse teams before products run out.

Usage: restock <command> [options]

  demo [--days 8] [--every-day]     Offline demo: fake Shopify + WooCommerce stores selling stock for N days
  check [--store a,b] [--dry-run] [--no-notify] [--json]
                                    Read stock now, alert on low / critical / out / running-out-soon
  start [--cron "*/30 * * * *"] [--port 8080] [--run-now]
                                    Run on a schedule (node-cron) + health/report/webhook server
  status [--all] [--store id] [--json]
                                    Items that need attention (from the last check)
  report [--format html,csv,json] [--all] [--out dir]
                                    Stock dashboard (HTML) + purchase-order CSV by supplier
  history <sku|key> [--days 30]     Stock history and sales rate of one item
  alerts [--limit 30]               Alert log
  snooze <sku|pattern> [--days 7]   Mute alerts for an item (e.g. discontinued); unsnooze <sku>
  stores                            Test the connection to every store
  notify-test [--channel name]      Send a sample alert to every channel (or one)
  doctor [--ping]                   Check config, channels and the AI chain
  init                              Create restock.config.json and .env from the examples

Global: --config <file> (default ./restock.config.json or $RESTOCK_CONFIG), --db <file>, --verbose
Stores and channels can also come only from .env (see .env.example).`;

const OPTIONS = {
  config: { type: 'string' },
  db: { type: 'string' },
  store: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'no-notify': { type: 'boolean' },
  json: { type: 'boolean' },
  cron: { type: 'string' },
  port: { type: 'string' },
  'run-now': { type: 'boolean' },
  all: { type: 'boolean' },
  format: { type: 'string' },
  out: { type: 'string' },
  days: { type: 'string' },
  limit: { type: 'string' },
  channel: { type: 'string' },
  ping: { type: 'boolean' },
  'every-day': { type: 'boolean' },
  'simulate-outage': { type: 'string' },
  verbose: { type: 'boolean', short: 'v' },
  help: { type: 'boolean', short: 'h' },
};

function loadEnv() {
  if (process.env.RESTOCK_SKIP_DOTENV === '1') return;
  for (const f of [path.join(process.cwd(), '.env'), path.join(ROOT, '.env')]) {
    if (fs.existsSync(f)) {
      process.loadEnvFile(f);
      return;
    }
  }
}

function makeRouter(opts, log) {
  return createRouterFromEnv(process.env, {
    simulate: opts['simulate-outage'] ? opts['simulate-outage'].split(',') : [],
    onEvent: (e) => {
      if (e.type === 'failure') log(`[ai] ${e.target} ${e.kind} -> next model`);
    },
  });
}

const pad = (s, n) => String(s ?? '').padEnd(n).slice(0, n);
const padL = (s, n) => String(s ?? '').padStart(n).slice(-n);

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    console.error(`${e.message}\n\n${HELP}`);
    return 2;
  }
  const { values: o, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (!cmd || o.help || cmd === 'help') {
    console.log(HELP);
    return 0;
  }
  loadEnv();
  const log = (...a) => console.error(...a);
  const vlog = o.verbose ? log : () => {};

  try {
    if (cmd === 'demo') return await cmdDemo(o);
    if (cmd === 'init') return cmdInit();

    const config = loadConfig({ file: o.config });
    if (o.db) config.dbPath = path.resolve(o.db);
    if (o.cron) config.cron = o.cron;

    switch (cmd) {
      case 'check': {
        const db = openDb(config.dbPath);
        const release = o['dry-run'] ? () => {} : acquireLock(`${config.dbPath}.lock`);
        if (!release) {
          log('Another check is running (lock file present). Try again shortly.');
          db.close();
          return 3;
        }
        try {
          const router = config.aiSummary ? makeRouter(o, vlog) : null;
          const r = await runCheck({ config, db, router, dryRun: o['dry-run'], notify: !o['no-notify'], storeIds: list(o.store), log });
          if (o.json) console.log(JSON.stringify({ ...r, digests: undefined }, null, 2));
          else printRun(r, o['dry-run']);
          return r.stores.some((s) => !s.ok) ? 1 : 0;
        } finally {
          release();
          db.close();
        }
      }
      case 'start': {
        const db = openDb(config.dbPath);
        const router = config.aiSummary ? makeRouter(o, log) : null;
        const port = o.port ? Number(o.port) : process.env.PORT ? Number(process.env.PORT) : null;
        const svc = await startService({ config, db, router, port, runNow: o['run-now'], log });
        const shutdown = async () => {
          log('stopping...');
          await svc.stop();
          db.close();
          process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
        await new Promise(() => {}); // keep running
        return 0;
      }
      case 'status': {
        const db = openDb(config.dbPath);
        const rows = reportRows(db, { all: o.all, store: o.store });
        const last = db.lastRun();
        db.close();
        if (o.json) {
          console.log(JSON.stringify(rows, null, 2));
          return 0;
        }
        if (!last) {
          console.log('No check has run yet. Run: restock check');
          return 0;
        }
        console.log(`Last check: ${new Date(last.started_at).toLocaleString()} (${last.status}, ${last.items} items)\n`);
        printTable(rows, config.timezone);
        return 0;
      }
      case 'report': {
        const db = openDb(config.dbPath);
        const files = writeReports(db, config, { dir: o.out ? path.resolve(o.out) : config.reportDir, formats: list(o.format) || ['html', 'csv', 'json'], all: o.all });
        db.close();
        for (const [k, f] of Object.entries(files)) console.log(`${k.padEnd(5)} ${f}`);
        return 0;
      }
      case 'history': {
        if (!rest[0]) throw new Error('Usage: restock history <sku|key>');
        const db = openDb(config.dbPath);
        const matches = db.items({ sku: rest[0] }).concat(db.getItem(rest[0]) ? [db.getItem(rest[0])] : []);
        const days = Number(o.days) || 30;
        if (!matches.length) console.log(`No item matches "${rest[0]}"`);
        const seen = new Set();
        for (const it of matches) {
          if (seen.has(it.key)) continue;
          seen.add(it.key);
          const a = (typeof it.data === 'string' ? JSON.parse(it.data) : it.data)?.analysis || {};
          console.log(`\n${it.title}${it.variant_title ? ` / ${it.variant_title}` : ''} [${it.sku}] @ ${it.location}  (${it.key})`);
          console.log(`now ${it.available}, level ${it.level}, sales ~${a.velocity ?? '?'}/day, reorder ${a.reorderQty ?? '-'}`);
          for (const p of db.history(it.key, Date.now() - days * DAY_MS)) console.log(`  ${new Date(p.taken_at).toISOString().slice(0, 16).replace('T', ' ')}  ${padL(p.available, 6)}${p.incoming ? `  (+${p.incoming} incoming)` : ''}`);
        }
        db.close();
        return 0;
      }
      case 'alerts': {
        const db = openDb(config.dbPath);
        for (const a of db.alerts({ limit: Number(o.limit) || 30 })) {
          console.log(`${new Date(a.created_at).toISOString().slice(0, 16).replace('T', ' ')}  ${pad(a.kind, 9)} ${pad(a.level, 8)} ${padL(a.available, 5)}  ${pad(a.sku, 14)} ${pad(a.title, 34)} ${pad(a.location, 18)} -> ${a.channels}`);
        }
        db.close();
        return 0;
      }
      case 'snooze':
      case 'unsnooze': {
        if (!rest[0]) throw new Error(`Usage: restock ${cmd} <sku|pattern>`);
        const db = openDb(config.dbPath);
        const until = cmd === 'snooze' ? Date.now() + (Number(o.days) || 7) * DAY_MS : null;
        const n = db.snooze(rest[0], until);
        db.close();
        console.log(n ? `${cmd === 'snooze' ? `Snoozed until ${new Date(until).toISOString().slice(0, 10)}` : 'Unsnoozed'}: ${n} item(s)` : `No item matches "${rest[0]}" (run a check first)`);
        return n ? 0 : 1;
      }
      case 'stores': {
        let bad = 0;
        for (const s of config.stores) {
          const t0 = Date.now();
          try {
            const { items, warnings } = await fetchStore(s, { settings: config.defaults });
            const locs = [...new Set(items.map((i) => i.location))];
            console.log(`OK   ${s.id} (${s.type}): ${items.length} tracked items, locations: ${locs.join(', ') || '-'} [${Date.now() - t0} ms]`);
            for (const w of warnings) console.log(`     note: ${w}`);
          } catch (e) {
            bad++;
            console.log(`FAIL ${s.id} (${s.type}): ${shorten(e.message, 300)}`);
            console.log(`     ${hint(s, e)}`);
          }
        }
        if (!config.stores.length) console.log('No stores configured (see .env.example / restock.config.example.json).');
        return bad || !config.stores.length ? 1 : 0;
      }
      case 'notify-test': {
        const targets = config.channels.filter((c) => !o.channel || c.name === o.channel);
        if (!targets.length) {
          console.log(o.channel ? `No channel named "${o.channel}"` : 'No channels configured. Set SLACK_WEBHOOK_URL, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, ... in .env');
          return 1;
        }
        const { channels, errors } = createChannels(targets);
        errors.forEach((e) => console.log(`FAIL ${e}`));
        const d = sampleDigest(config);
        const res = await dispatch(Object.fromEntries(channels.map((c) => [c.name, d])), channels);
        for (const r of res) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.channel}${r.error ? `: ${r.error}` : ''}`);
        return res.every((r) => r.ok) && !errors.length ? 0 : 1;
      }
      case 'doctor':
        return await cmdDoctor(config, o);
      default:
        console.error(`Unknown command "${cmd}"\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    console.error(`Error: ${e.message}`);
    if (o.verbose) console.error(e.stack);
    return 1;
  }
}

const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

function hint(store, e) {
  if (e.status === 401 || e.status === 403) {
    return store.type === 'shopify'
      ? 'Check the Admin API access token and that the app has read_products, read_inventory and read_locations scopes.'
      : 'Check the consumer key/secret (Read permission). If the host strips the Authorization header, set "queryStringAuth": true.';
  }
  if (e.status === 404) return store.type === 'shopify' ? 'Check the shop domain and SHOPIFY_API_VERSION.' : 'Check the site URL and that permalinks are not set to "Plain" (the REST API needs pretty permalinks).';
  return 'Check the URL and network access from this machine.';
}

function printRun(r, dry) {
  const ok = r.stores.filter((s) => s.ok);
  console.log(`\n${dry ? '[dry run] ' : ''}${r.items} items from ${ok.length}/${r.stores.length} stores. ` +
    `Out ${r.counts.out}, critical ${r.counts.critical}, low ${r.counts.low}, at risk ${r.counts.at_risk}, ok ${r.counts.ok}${r.counts.ignored ? `, ignored ${r.counts.ignored}` : ''}.`);
  for (const s of r.stores.filter((x) => !x.ok)) console.log(`Store ${s.store} failed: ${s.error}`);
  if (dry) {
    for (const [ch, d] of Object.entries(r.digests)) console.log(`\n--- would send to ${ch} ---\n${renderText(d)}`);
    if (!r.alerts.length) console.log('No alerts would be sent.');
  } else {
    console.log(`${r.alerts.length} alert(s)${r.deliveries.length ? `; sent: ${r.deliveries.map((d) => `${d.channel} ${d.ok ? 'ok' : 'FAILED'}`).join(', ')}` : ''}.`);
    if (r.reportFiles?.html) console.log(`Report: ${r.reportFiles.html}\nPurchase order: ${r.reportFiles.csv}`);
  }
}

function printTable(rows, timeZone) {
  const open = rows;
  if (!open.length) {
    console.log('Everything is above its threshold.');
    return;
  }
  console.log(`${pad('STATUS', 21)} ${pad('SKU', 14)} ${pad('PRODUCT', 34)} ${pad('LOCATION', 18)} ${padL('AVAIL', 6)} ${padL('MIN', 4)} ${padL('/DAY', 5)} ${pad(' RUNS OUT', 15)} ${padL('REORDER', 7)}`);
  for (const r of open) {
    const m = LEVEL_META[r.level] || LEVEL_META.ok;
    const runs = r.a.daysOfCover != null && r.available > 0 ? ` ${fmtDate(r.a.stockoutAt, timeZone)} (${fmtQty(r.a.daysOfCover)}d)` : r.available <= 0 ? ' now' : ' -';
    console.log(`${pad(`${m.emoji} ${m.label}`, 21)} ${pad(r.sku, 14)} ${pad([r.title, r.variantTitle].filter(Boolean).join(' / '), 34)} ${pad(r.location, 18)} ${padL(fmtQty(r.available), 6)} ${padL(r.a.threshold, 4)} ${padL(r.a.velocity != null ? fmtQty(r.a.velocity) : '-', 5)} ${pad(runs, 15)} ${padL(r.a.reorderQty || '', 7)}`);
  }
}

function sampleDigest(config) {
  const now = Date.now();
  const mk = (sku, title, available, level, extra = {}) => ({
    item: { key: `test:${sku}`, sku, title, location: 'Main Warehouse', storeId: 'test', available, incoming: 0, adminUrl: null, ...extra.item },
    analysis: { level, threshold: config.defaults.threshold, velocity: extra.v ?? null, daysOfCover: extra.v ? available / extra.v : null, stockoutAt: extra.v ? now + (available / extra.v) * DAY_MS : null, reorderQty: extra.q ?? 0, reorderCost: null },
    kind: extra.kind || 'new',
  });
  const d = buildDigest([mk('TEST-OUT', 'Test product (out of stock)', 0, 'out', { v: 3, q: 120 }), mk('TEST-LOW', 'Test product (low)', 6, 'low', { v: 1.5, q: 50 })], { timeZone: config.timezone, now });
  d.title = `[TEST] ${d.title}`;
  d.summary = 'This is a test message from Inventory Restock Notifier. If you can read it, alerts will reach this channel.';
  return d;
}

async function cmdDoctor(config, o) {
  let bad = 0;
  console.log(`Config: ${config.source || '(environment only)'}`);
  console.log(`DB: ${config.dbPath}`);
  console.log(`Defaults: threshold ${config.defaults.threshold}, critical ${config.defaults.critical}, lead time ${config.defaults.leadTimeDays} d, cover ${config.defaults.coverDays} d, predictive ${config.defaults.predictive}, mode ${config.defaults.stockMode}`);
  console.log(`Schedule: ${config.cron}${config.timezone ? ` (${config.timezone})` : ''}`);
  console.log(`\nStores (${config.stores.length}):`);
  if (!config.stores.length) {
    bad++;
    console.log('  none - set SHOPIFY_STORE + SHOPIFY_ADMIN_TOKEN, WC_URL + keys, or INVENTORY_CSV');
  }
  for (const s of config.stores) console.log(`  ${s.id} (${s.type}) ${s.shop || s.url || s.file || ''}`);
  console.log(`\nChannels (${config.channels.length}):`);
  const made = createChannels(config.channels);
  for (const c of made.channels) console.log(`  ok   ${c.name} (${c.type})`);
  for (const e of made.errors) {
    bad++;
    console.log(`  FAIL ${e}`);
  }
  if (!config.channels.length) console.log('  none - alerts will only print to the console');
  console.log(`Routes: ${config.routes.length ? config.routes.map((r) => `${JSON.stringify(r.match)} -> ${r.channels.join(',')}`).join('; ') : 'none (every alert to every channel)'}`);
  console.log(`Rules: ${config.rules.length}`);
  console.log(`\nAI summary: ${config.aiSummary ? 'on' : 'off (AI_SUMMARY=true to enable; rule summary is used)'}`);
  if (config.aiSummary || o.ping) {
    const router = makeRouter(o, () => {});
    for (const t of router.status()) {
      let line = `  ${pad(t.id, 52)} ${t.enabled ? 'configured' : `skipped (${t.disabledReason})`}`;
      if (o.ping && t.enabled) {
        const t0 = Date.now();
        try {
          await router.generate({ only: t.id, messages: [{ role: 'user', content: 'Reply with OK' }], maxTokens: 1024, timeoutMs: 15_000 });
          line += `  ping OK ${Date.now() - t0} ms`;
        } catch (e) {
          line += `  ping FAIL ${shorten(e.message, 80)}`;
        }
      }
      console.log(line);
    }
  }
  return bad ? 1 : 0;
}

function cmdInit() {
  const made = [];
  for (const [src, dst] of [
    ['restock.config.example.json', 'restock.config.json'],
    ['.env.example', '.env'],
  ]) {
    const to = path.join(process.cwd(), dst);
    if (fs.existsSync(to)) console.log(`exists  ${dst} (left unchanged)`);
    else {
      fs.copyFileSync(path.join(ROOT, src), to);
      made.push(dst);
      console.log(`created ${dst}`);
    }
  }
  console.log('\nNext: fill in .env, edit restock.config.json, then run `restock stores` and `restock check --dry-run`.');
  return 0;
}

async function cmdDemo(o) {
  const dir = path.resolve(o.out || path.join(ROOT, 'data'));
  const days = Math.max(2, Number(o.days) || 8);
  const captured = {};
  const channels = ['dubai-team', 'london-team', 'home-team'].map((name) => ({ name, type: 'console', send: async (d) => (captured[name] = d) }));
  console.log(`Demo: 2 fake stores (Shopify "Acme Outdoor" with Dubai + London warehouses, WooCommerce "Acme Home"),\n${days} simulated days, one check per day, a delivery on day 6. Each warehouse team gets its own channel.\n`);
  const { results, config } = await runDemo({
    days,
    dir,
    loadConfig,
    openDb,
    runCheck,
    channels,
    log: o.verbose ? (...a) => console.error(...a) : () => {},
    onDay: (r) => {
      const c = r.counts;
      const kinds = r.alerts.reduce((acc, a) => ((acc[a.kind] = (acc[a.kind] || 0) + 1), acc), {});
      console.log(`Day ${r.day} ${new Date(r.now).toISOString().slice(0, 10)}: ${r.items} items | out ${c.out}, critical ${c.critical}, low ${c.low}, at risk ${c.at_risk}, ok ${c.ok} | alerts: ${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}`);
      if (o['every-day'] || r.day === days) {
        for (const [name, d] of Object.entries(captured)) console.log(`\n=== message to #${name} (day ${r.day}) ===\n${renderText(d)}`);
      }
      for (const k of Object.keys(captured)) delete captured[k];
    },
  });
  const last = results[results.length - 1];
  console.log(`\nReport:         ${last.reportFiles?.html}\nPurchase order: ${last.reportFiles?.csv}\nDemo DB:        ${config.dbPath}  (try: restock status --db "${config.dbPath}")`);
  return 0;
}
