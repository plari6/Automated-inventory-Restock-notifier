// Long-running mode: node-cron schedule + HTTP server (health, live report, store webhooks).
import http from 'node:http';
import crypto from 'node:crypto';
import cron from 'node-cron';
import { runCheck } from './monitor.js';
import { reportRows, renderHtmlReport, purchaseOrderCsv } from './report.js';
import { normaliseShop } from './sources/shopify.js';

/** Constant-time check of a base64 HMAC-SHA256 header (Shopify and WooCommerce both use this form). */
export function verifyHmacBase64(rawBody, secret, header) {
  if (!secret || !header) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  let got;
  try {
    got = Buffer.from(String(header), 'base64');
  } catch {
    return false;
  }
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/**
 * Serialises check runs: at most one at a time; requests during a run are merged into one follow-up run.
 */
export function createRunner(runOnce, { debounceMs = 15_000, log = () => {} } = {}) {
  let running = null;
  let queued = null; // Set of store ids, or 'all'
  let timer = null;
  let last = null;

  async function drain() {
    while (queued) {
      const ids = queued === 'all' ? undefined : [...queued];
      queued = null;
      try {
        last = await runOnce(ids);
      } catch (e) {
        log(`[run] failed: ${e.message}`);
        last = { error: e.message };
      }
    }
    running = null;
  }

  function request(storeIds, { immediate = false } = {}) {
    if (!storeIds) queued = 'all';
    else if (queued !== 'all') {
      queued ||= new Set();
      storeIds.forEach((s) => queued.add(s));
    }
    clearTimeout(timer);
    const go = () => {
      if (!running) running = drain();
    };
    if (immediate) go();
    else timer = setTimeout(go, debounceMs);
    return running;
  }

  return {
    request,
    runNow: () => {
      request(undefined, { immediate: true });
      return running;
    },
    get busy() {
      return Boolean(running);
    },
    get last() {
      return last;
    },
    stop: () => clearTimeout(timer),
  };
}

function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createServer({ config, db, runner, router, log = () => {} }) {
  const tokenOk = (url, req) => !config.reportToken || url.searchParams.get('token') === config.reportToken || req.headers.authorization === `Bearer ${config.reportToken}`;
  const shopStore = (domain) => config.stores.find((s) => s.type === 'shopify' && normaliseShop(s.shop) === String(domain || '').toLowerCase());
  const wooStore = (source) => config.stores.find((s) => s.type === 'woocommerce' && String(source || '').replace(/\/$/, '').toLowerCase() === s.url.replace(/\/$/, '').toLowerCase());

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        const lastRun = db.lastRun();
        const stale = lastRun && Date.now() - lastRun.started_at > 6 * 3_600_000;
        return send(stale ? 503 : 200, {
          ok: !stale,
          busy: runner.busy,
          lastRun: lastRun && { id: lastRun.id, status: lastRun.status, startedAt: new Date(lastRun.started_at).toISOString(), items: lastRun.items, alerts: lastRun.alerts },
          stores: config.stores.map((s) => s.id),
          ai: config.aiSummary && router ? router.status().map((t) => ({ id: t.id, state: t.state })) : undefined,
        });
      }
      if (req.method === 'GET' && (url.pathname === '/report' || url.pathname === '/purchase-order.csv')) {
        if (!tokenOk(url, req)) return send(401, { error: 'token required' });
        const rows = reportRows(db, { all: url.searchParams.get('all') === '1' });
        if (url.pathname === '/report') return send(200, renderHtmlReport(rows, { timeZone: config.timezone }), 'text/html; charset=utf-8');
        res.setHeader('content-disposition', 'attachment; filename="purchase-order.csv"');
        return send(200, purchaseOrderCsv(rows), 'text/csv; charset=utf-8');
      }
      if (req.method === 'POST' && url.pathname === '/run') {
        if (!config.reportToken || !tokenOk(url, req)) return send(401, { error: 'set REPORT_TOKEN and pass it to trigger runs' });
        runner.runNow();
        return send(202, { queued: true });
      }
      if (req.method === 'POST' && url.pathname === '/webhooks/shopify') {
        const raw = await readBody(req);
        if (!verifyHmacBase64(raw, config.webhookSecrets.shopify, req.headers['x-shopify-hmac-sha256'])) return send(401, { error: 'bad signature' });
        const store = shopStore(req.headers['x-shopify-shop-domain']);
        log(`[webhook] shopify ${req.headers['x-shopify-topic'] || ''} ${req.headers['x-shopify-shop-domain'] || ''}`.trim());
        runner.request(store ? [store.id] : undefined); // debounced: a burst of updates = one check
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/webhooks/woocommerce') {
        const raw = await readBody(req);
        const sig = req.headers['x-wc-webhook-signature'];
        // WooCommerce sends an unsigned "webhook_id=…" ping when the webhook is saved.
        if (!sig && /^webhook_id=\d+$/.test(raw.toString().trim())) return send(200, { ok: true, ping: true });
        if (!verifyHmacBase64(raw, config.webhookSecrets.woocommerce, sig)) return send(401, { error: 'bad signature' });
        const store = wooStore(req.headers['x-wc-webhook-source']);
        log(`[webhook] woocommerce ${req.headers['x-wc-webhook-topic'] || ''}`);
        runner.request(store ? [store.id] : undefined);
        return send(200, { ok: true });
      }
      send(404, { error: 'not found' });
    } catch (e) {
      log(`[http] ${e.message}`);
      send(500, { error: 'internal error' });
    }
  });
}

/** Start cron + HTTP. Returns a handle with stop(). */
export async function startService({ config, db, router, port, runNow = false, log = console.log, fetchImpl = fetch }) {
  if (!cron.validate(config.cron)) throw new Error(`Invalid cron expression "${config.cron}"`);
  const runner = createRunner(
    async (storeIds) => {
      const r = await runCheck({ config, db, router, fetchImpl, storeIds, log });
      log(`[run] ${r.items} items, ${r.open} open, ${r.alerts.length} alerts${r.stores.some((s) => !s.ok) ? `, store errors: ${r.stores.filter((s) => !s.ok).map((s) => s.store).join(', ')}` : ''}`);
      return r;
    },
    { log },
  );
  const task = cron.schedule(config.cron, () => runner.runNow(), { timezone: config.timezone, name: 'restock-check', noOverlap: true });
  log(`[cron] "${config.cron}"${config.timezone ? ` (${config.timezone})` : ''} - watching ${config.stores.map((s) => s.id).join(', ')}`);
  let server = null;
  if (port) {
    server = createServer({ config, db, runner, router, log });
    await new Promise((r) => server.listen(port, r));
    log(`[http] listening on :${server.address().port} (/health, /report, /purchase-order.csv, /webhooks/shopify, /webhooks/woocommerce)`);
  }
  if (runNow) runner.runNow();
  return {
    runner,
    server,
    stop: async () => {
      task.stop();
      runner.stop();
      if (server) await new Promise((r) => server.close(r));
    },
  };
}
