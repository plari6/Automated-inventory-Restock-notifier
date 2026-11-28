import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLMRouter } from '../src/ai/index.js';
import { buildDigest } from '../src/format.js';
import { summarize, ruleSummary, grounded } from '../src/summary.js';

const now = Date.UTC(2026, 10, 20);
const a = (sku, available, level, velocity) => ({
  kind: 'new',
  item: { key: sku, sku, title: sku, location: 'Dubai', storeId: 's', available, incoming: 0 },
  analysis: { level, threshold: 10, velocity, daysOfCover: velocity ? available / velocity : null, stockoutAt: null, reorderQty: 30, reorderCost: null },
});
const digest = () => buildDigest([a('SHOE', 0, 'out', 4), a('SOCK', 2, 'critical', 9), a('CAP', 7, 'low', 0.5)], { now });

const router = (replies) => {
  let i = 0;
  const provider = (name) => ({ configured: true, complete: async () => ({ text: replies[i++] ?? '' }) });
  return createLLMRouter({ chain: [{ provider: 'p1', model: 'm' }, { provider: 'p2', model: 'm' }], providers: { p1: provider('p1'), p2: provider('p2') } });
};

test('rule summary puts out-of-stock first, then what runs out soonest', () => {
  const s = ruleSummary(digest());
  assert.match(s, /^1 out of stock, 1 critical, 1 low\./);
  assert.match(s, /Reorder first: SHOE @ Dubai \(0 left, ~4\/day\); SOCK @ Dubai \(2 left, ~9\/day\)/);
});

test('grounding rejects invented numbers', () => {
  const allowed = new Set(['4', '9', '0', '2']);
  assert.equal(grounded('SHOE is out and sells 4 a day.', allowed), true);
  assert.equal(grounded('Order 500 units of SHOE.', allowed), false);
});

test('AI summary: an ungrounded answer falls through to the next model', async () => {
  const r = router(['Order 500 SHOE units by Friday 12th, this is very urgent right now.', 'SHOE is already out and sells about 4 a day, so reorder it first; SOCK has 2 left at 9 a day.']);
  const s = await summarize(digest(), { router: r, enabled: true });
  assert.equal(s.by, 'ai');
  assert.match(s.text, /^SHOE is already out/);
});

test('AI summary: every model failing -> rule summary, never an exception', async () => {
  const r = router(['', 'Buy 1000 now, it costs 99999 dollars and ships on the 31st.']);
  const s = await summarize(digest(), { router: r, enabled: true });
  assert.equal(s.by, 'rules');
  assert.match(s.text, /Reorder first/);
  assert.equal((await summarize(digest(), { router: null, enabled: true })).by, 'rules');
});
