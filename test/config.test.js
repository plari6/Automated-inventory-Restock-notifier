import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, settingsFor, channelsFor, interpolate } from '../src/config.js';

test('interpolate ${VAR} and ${VAR:-default}', () => {
  assert.deepEqual(interpolate({ a: '${X}', b: ['${Y:-fallback}'], c: 5 }, { X: 'x' }), { a: 'x', b: ['fallback'], c: 5 });
});

test('env-only setup: stores, channels and threshold from .env', () => {
  const c = loadConfig({
    fileConfig: {},
    env: {
      SHOPIFY_STORE: 'acme',
      SHOPIFY_ADMIN_TOKEN: 'shpat_x',
      WC_URL: 'https://shop.example',
      WC_CONSUMER_KEY: 'ck',
      WC_CONSUMER_SECRET: 'cs',
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/x',
      TELEGRAM_BOT_TOKEN: '1:a',
      TELEGRAM_CHAT_ID: '-100',
      LOW_STOCK_THRESHOLD: '15',
    },
  });
  assert.deepEqual(c.stores.map((s) => s.type), ['shopify', 'woocommerce']);
  assert.deepEqual(c.channels.map((x) => x.name), ['slack', 'telegram']);
  assert.equal(c.defaults.threshold, 15);
  assert.equal(c.defaults.critical, 3);
});

test('settings priority: defaults < store < platform threshold < rules', () => {
  const c = loadConfig({
    env: {},
    fileConfig: {
      defaults: { threshold: 10 },
      stores: [{ id: 'w', type: 'woocommerce', url: 'https://x', consumerKey: 'a', consumerSecret: 'b', threshold: 12, leadTimeDays: 14 }],
      rules: [
        { match: { sku: 'MUG-*' }, threshold: 25, critical: 5 },
        { match: { tag: 'clearance' }, ignore: true },
        { match: { nonsense: 'x' }, threshold: 999 },
      ],
    },
  });
  const base = { storeId: 'w', sku: 'TEE-1', tags: [] };
  assert.equal(settingsFor(base, c).threshold, 12);
  assert.equal(settingsFor(base, c).leadTimeDays, 14);
  assert.equal(settingsFor({ ...base, platform: { threshold: 6 } }, c).threshold, 6);
  const mug = settingsFor({ ...base, sku: 'mug-blue', platform: { threshold: 6 } }, c);
  assert.equal(mug.threshold, 25, 'rules beat the platform value; globs are case-insensitive');
  assert.equal(mug.critical, 5);
  assert.equal(settingsFor({ ...base, tags: ['Clearance'] }, c).ignore, true);
  assert.notEqual(settingsFor(base, c).threshold, 999, 'unknown match keys never match');
});

test('routes send each location to its own team; unmatched items go to every channel', () => {
  const c = loadConfig({
    env: {},
    fileConfig: {
      stores: [{ id: 'csv', type: 'csv', file: 'x.csv' }],
      channels: [
        { name: 'dubai', type: 'slack', url: 'https://a' },
        { name: 'london', type: 'slack', url: 'https://b' },
        { name: 'buyers', type: 'email', to: 'a@b.c', resendApiKey: 'k' },
      ],
      routes: [
        { match: { location: 'Dubai*' }, channels: ['dubai', 'buyers'] },
        { match: { location: 'London*' }, channels: ['london'] },
      ],
    },
  });
  assert.deepEqual(channelsFor({ location: 'Dubai Warehouse' }, c), ['dubai', 'buyers']);
  assert.deepEqual(channelsFor({ location: 'London Warehouse' }, c), ['london']);
  assert.deepEqual(channelsFor({ location: 'Riyadh' }, c), ['dubai', 'london', 'buyers']);
});

test('config errors are explicit', () => {
  assert.throws(() => loadConfig({ env: {}, fileConfig: { stores: [{ type: 'magento' }] } }), /unknown type/);
  assert.throws(() => loadConfig({ env: {}, fileConfig: { stores: [{ type: 'shopify', shop: 'x' }] } }), /needs "shop" and "token"/);
  assert.throws(() => loadConfig({ env: {}, fileConfig: { routes: [{ match: {}, channels: ['nope'] }] } }), /unknown channel/);
  assert.throws(() => loadConfig({ env: {}, fileConfig: { stores: [{ id: 'a', type: 'csv', file: 'x' }, { id: 'a', type: 'csv', file: 'y' }] } }), /Duplicate store/);
});
