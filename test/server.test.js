import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, createRunner, verifyHmacBase64 } from '../src/server.js';
import { openDb } from '../src/db.js';
import { loadConfig } from '../src/config.js';

const sign = (body, secret) => crypto.createHmac('sha256', secret).update(body).digest('base64');

test('verifyHmacBase64', () => {
  const body = Buffer.from('{"id":1}');
  assert.equal(verifyHmacBase64(body, 'k', sign(body, 'k')), true);
  assert.equal(verifyHmacBase64(body, 'k', sign(body, 'other')), false);
  assert.equal(verifyHmacBase64(body, '', sign(body, '')), false, 'no secret configured = reject');
  assert.equal(verifyHmacBase64(body, 'k', 'short'), false);
});

test('runner merges bursts into one run and serialises runs', async () => {
  const calls = [];
  const runner = createRunner(async (ids) => {
    calls.push(ids);
    await new Promise((r) => setTimeout(r, 30));
    return { ok: true };
  }, { debounceMs: 20 });
  runner.request(['a']);
  runner.request(['b']);
  runner.request(['a']);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(calls, [['a', 'b']]);
  const p = runner.runNow();
  runner.runNow(); // while busy: queued, runs once after
  await p;
  assert.equal(calls.length, 3);
  assert.equal(calls[1], undefined);
});

test('HTTP: health, report token, signed Shopify + WooCommerce webhooks', async (t) => {
  const config = loadConfig({
    env: { SHOPIFY_WEBHOOK_SECRET: 'shp', WC_WEBHOOK_SECRET: 'wc', REPORT_TOKEN: 'tok' },
    fileConfig: {
      stores: [
        { id: 'shop', type: 'shopify', shop: 'acme', token: 't' },
        { id: 'woo', type: 'woocommerce', url: 'https://home.example/', consumerKey: 'a', consumerSecret: 'b' },
      ],
    },
  });
  const db = openDb(':memory:');
  const requested = [];
  const runner = { request: (ids) => requested.push(ids), runNow: () => {}, busy: false };
  const server = createServer({ config, db, runner });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    db.close();
  });

  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/report`)).status, 401);
  const rep = await fetch(`${base}/report?token=tok`);
  assert.equal(rep.status, 200);
  assert.match(await rep.text(), /Inventory restock report/);

  const body = JSON.stringify({ inventory_item_id: 1, available: 3 });
  let res = await fetch(`${base}/webhooks/shopify`, { method: 'POST', body, headers: { 'x-shopify-hmac-sha256': sign(body, 'nope'), 'x-shopify-shop-domain': 'acme.myshopify.com' } });
  assert.equal(res.status, 401);
  res = await fetch(`${base}/webhooks/shopify`, { method: 'POST', body, headers: { 'x-shopify-hmac-sha256': sign(body, 'shp'), 'x-shopify-shop-domain': 'acme.myshopify.com', 'x-shopify-topic': 'inventory_levels/update' } });
  assert.equal(res.status, 200);
  assert.deepEqual(requested.pop(), ['shop']);

  res = await fetch(`${base}/webhooks/woocommerce`, { method: 'POST', body: 'webhook_id=12' });
  assert.equal(res.status, 200, 'WooCommerce ping on webhook creation');
  res = await fetch(`${base}/webhooks/woocommerce`, { method: 'POST', body, headers: { 'x-wc-webhook-signature': sign(body, 'wc'), 'x-wc-webhook-source': 'https://home.example/' } });
  assert.equal(res.status, 200);
  assert.deepEqual(requested.pop(), ['woo']);
  assert.equal(requested.length, 0);
});
