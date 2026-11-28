import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createChannel, dispatch } from '../src/channels.js';
import { buildDigest, renderText, chunk } from '../src/format.js';

const now = Date.UTC(2026, 10, 20, 9);
const alert = (sku, available, level, extra = {}) => ({
  kind: extra.kind || 'new',
  item: { key: `s:${sku}`, sku, title: `Product <${sku}>`, variantTitle: 'Blue', location: 'Dubai Warehouse', storeId: 's', available, incoming: 0, unitCost: 5, currency: 'USD', adminUrl: `https://admin.example/${sku}` },
  analysis: { level, threshold: 10, velocity: 2, daysOfCover: available / 2, stockoutAt: now + (available / 2) * 86_400_000, reorderQty: 40, reorderCost: 200 },
  prevAvailable: extra.prev,
});

function fakeFetch() {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init.body });
    return new Response('{"ok":true}', { status: 200 });
  };
  fn.calls = calls;
  return fn;
}

const digest = () => buildDigest([alert('A', 0, 'out'), alert('B', 6, 'low'), alert('C', 30, 'ok', { kind: 'recovered', prev: 2 })], { now, summary: 'Reorder A first.' });

test('digest groups by severity and totals the reorder value', () => {
  const d = digest();
  assert.deepEqual(d.sections.map((s) => s.level), ['out', 'low', 'recovered']);
  assert.equal(d.title, 'Restock alert: 2 items need action');
  assert.equal(d.totalCost, 400);
  const text = renderText(d);
  assert.match(text, /0 left \(min 10\)/);
  assert.match(text, /now 30 in stock \(was 2\)/);
  assert.match(text, /Estimated reorder value: \$400/);
});

test('slack / discord / teams / telegram payloads', async () => {
  const f = fakeFetch();
  await createChannel({ name: 's', type: 'slack', url: 'https://hooks.slack/x' }, { fetchImpl: f }).send(digest());
  const slack = JSON.parse(f.calls[0].body);
  assert.match(slack.text, /<https:\/\/admin\.example\/A\|Product &lt;A&gt; \/ Blue>/);

  await createChannel({ name: 'd', type: 'discord', url: 'https://discord/x' }, { fetchImpl: f }).send(digest());
  const discord = JSON.parse(f.calls[1].body);
  assert.equal(discord.flags, 4);
  assert.ok(discord.content.length <= 2000);

  await createChannel({ name: 't', type: 'teams', url: 'https://teams/x' }, { fetchImpl: f }).send(digest());
  const teams = JSON.parse(f.calls[2].body);
  assert.equal(teams.attachments[0].content.type, 'AdaptiveCard');

  await createChannel({ name: 'tg', type: 'telegram', botToken: '123:abc', chatId: '-100', apiBase: 'https://tg.example' }, { fetchImpl: f }).send(digest());
  assert.equal(f.calls[3].url, 'https://tg.example/bot123:abc/sendMessage');
  const tg = JSON.parse(f.calls[3].body);
  assert.equal(tg.parse_mode, 'HTML');
  assert.match(tg.text, /<a href="https:\/\/admin\.example\/A">Product &lt;A&gt; \/ Blue<\/a>/);
});

test('long digests are split under the Discord limit', async () => {
  const many = Array.from({ length: 60 }, (_, i) => alert(`SKU-${i}`, 5, 'low'));
  const f = fakeFetch();
  await createChannel({ name: 'd', type: 'discord', url: 'https://discord/x' }, { fetchImpl: f }).send(buildDigest(many, { now, maxItems: 100 }));
  assert.ok(f.calls.length > 1);
  for (const c of f.calls) assert.ok(JSON.parse(c.body).content.length <= 2000);
  assert.deepEqual(chunk('a\nb\nc', 3), ['a\nb', 'c']);
});

test('webhook is HMAC-signed over timestamp.body', async () => {
  const f = fakeFetch();
  await createChannel({ name: 'w', type: 'webhook', url: 'https://n8n/x', secret: 's3cret' }, { fetchImpl: f }).send(digest());
  const { init, body } = f.calls[0];
  const ts = init.headers['x-restock-timestamp'];
  const expected = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(`${ts}.${body}`).digest('hex');
  assert.equal(init.headers['x-restock-signature'], expected);
  const json = JSON.parse(body);
  assert.equal(json.event, 'inventory.restock_alert');
  assert.equal(json.items[0].status, 'out');
  assert.equal(json.items[0].reorder_qty, 40);
});

test('email via SMTP transport and via Resend', async () => {
  const mails = [];
  await createChannel({ name: 'e', type: 'email', to: 'a@x.com, b@x.com', smtp: { host: 'smtp.x' } }, { mailer: { sendMail: async (m) => mails.push(m) } }).send(digest());
  assert.deepEqual(mails[0].to, ['a@x.com', 'b@x.com']);
  assert.match(mails[0].html, /<table/);
  assert.match(mails[0].subject, /Restock alert/);
  const f = fakeFetch();
  await createChannel({ name: 'r', type: 'email', to: 'a@x.com', resendApiKey: 're_1' }, { fetchImpl: f }).send(digest());
  assert.equal(f.calls[0].url, 'https://api.resend.com/emails');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer re_1');
});

test('dispatch isolates failures', async () => {
  const ok = { name: 'ok', send: async () => {} };
  const bad = { name: 'bad', send: async () => { throw new Error('HTTP 500'); } };
  const d = digest();
  const res = await dispatch({ ok: d, bad: d, missing: d }, [ok, bad]);
  const by = Object.fromEntries(res.map((r) => [r.channel, r]));
  assert.equal(by.ok.ok, true);
  assert.equal(by.bad.error, 'HTTP 500');
  assert.equal(by.missing.ok, false);
  assert.throws(() => createChannel({ name: 'x', type: 'slack' }), /missing "url"/);
});
