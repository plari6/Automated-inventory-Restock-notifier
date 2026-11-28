import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, salesVelocity, decideAlert, roundUpTo } from '../src/analyze.js';
import { DEFAULTS } from '../src/config.js';

const D = 86_400_000;
const NOW = Date.UTC(2026, 10, 20);
const s = (o = {}) => ({ ...DEFAULTS, ...o });

test('levels follow the "below 10 units" rule', () => {
  assert.equal(analyze({ available: 10 }, s()).level, 'ok');
  assert.equal(analyze({ available: 9 }, s()).level, 'low');
  assert.equal(analyze({ available: 3 }, s()).level, 'critical');
  assert.equal(analyze({ available: 0 }, s()).level, 'out');
  assert.equal(analyze({ available: -2 }, s()).level, 'out', 'oversold counts as out');
});

test('predictive: above threshold but runs out within lead time -> at_risk', () => {
  const a = analyze({ available: 30 }, s({ leadTimeDays: 7 }), { velocity: 5, now: NOW });
  assert.equal(a.level, 'at_risk');
  assert.equal(a.daysOfCover, 6);
  assert.equal(new Date(a.stockoutAt).toISOString().slice(0, 10), '2026-11-26');
  assert.equal(analyze({ available: 30 }, s({ predictive: false }), { velocity: 5 }).level, 'ok');
});

test('sales velocity ignores restocks and time at zero stock', () => {
  const pts = [
    { taken_at: NOW - 4 * D, available: 20 },
    { taken_at: NOW - 3 * D, available: 16 }, // sold 4
    { taken_at: NOW - 2 * D, available: 60 }, // delivery: ignored
    { taken_at: NOW - 1 * D, available: 56 }, // sold 4
    { taken_at: NOW, available: 52 }, // sold 4
  ];
  assert.equal(salesVelocity(pts, { now: NOW }), 3); // 12 sold over 4 days
  const withOutage = [
    { taken_at: NOW - 4 * D, available: 2 },
    { taken_at: NOW - 3 * D, available: 0 }, // sold 2 in 1 day
    { taken_at: NOW - 1 * D, available: 0 }, // 2 days out of stock: not counted
    { taken_at: NOW, available: 0 },
  ];
  assert.equal(salesVelocity(withOutage, { now: NOW }), 2);
  assert.equal(salesVelocity([{ taken_at: NOW - 3_600_000, available: 5 }, { taken_at: NOW, available: 4 }], { now: NOW }), null, 'under a day of history is not enough');
});

test('velocity window keeps a baseline point before the window', () => {
  const pts = [
    { taken_at: NOW - 30 * D, available: 100 },
    { taken_at: NOW - 5 * D, available: 100 },
    { taken_at: NOW, available: 90 },
  ];
  // window 14 d: the -30d point is the baseline (clipped to -14d), so the flat 9 days count: 10 sold / 14 days
  assert.equal(salesVelocity(pts, { now: NOW, windowDays: 14 }), 10 / 14);
  // without the baseline, the flat period would be lost and demand overstated (10 / 5 = 2)
  assert.equal(salesVelocity(pts.slice(1), { now: NOW, windowDays: 14 }), 2);
});

test('reorder quantity covers lead time + cover days + safety, minus stock and incoming', () => {
  const a = analyze({ available: 5, incoming: 10 }, s({ leadTimeDays: 7, coverDays: 21, safetyDays: 2 }), { velocity: 2 });
  // target = 2 * (7 + 21) + 2 * 2 = 60 ; need = 60 - 5 - 10 = 45
  assert.equal(a.reorderQty, 45);
  assert.equal(a.reorderPoint, 18);
  const noIncoming = analyze({ available: 5, incoming: 10 }, s({ leadTimeDays: 7, coverDays: 21, safetyDays: 2, countIncoming: false }), { velocity: 2 });
  assert.equal(noIncoming.reorderQty, 55);
});

test('reorder respects pack size, MOQ, unit cost and the no-history fallback', () => {
  assert.equal(roundUpTo(45, 12), 48);
  const a = analyze({ available: 4, unitCost: 2.5 }, s({ restockTo: 30, packSize: 12, moq: 0 }));
  assert.equal(a.reorderQty, 36); // 30 - 4 = 26 -> 36 (3 cases)
  assert.equal(a.reorderCost, 90);
  assert.equal(analyze({ available: 28 }, s({ restockTo: 30, moq: 50 })).reorderQty, 50);
  assert.equal(analyze({ available: 100 }, s()).reorderQty, 0);
  assert.equal(analyze({ available: 3, velocityHint: 4 }, s()).velocity, 4, 'supplied daily sales wins');
});

test('alert decisions: new, worse, reminder, recovered, snoozed', () => {
  const st = s({ remindHours: 24 });
  assert.deepEqual(decideAlert(null, 'low', st, { now: NOW }), { kind: 'new' });
  assert.deepEqual(decideAlert(null, 'low', st, { now: NOW, firstRun: true }), { kind: 'open' });
  assert.equal(decideAlert(null, 'ok', st, { now: NOW }), null);
  const prev = { level: 'low', last_alert_at: NOW - 3_600_000 };
  assert.deepEqual(decideAlert(prev, 'critical', st, { now: NOW }), { kind: 'worse' });
  assert.equal(decideAlert(prev, 'low', st, { now: NOW }), null, 'no repeat within remindHours');
  assert.deepEqual(decideAlert({ ...prev, last_alert_at: NOW - 25 * 3_600_000 }, 'low', st, { now: NOW }), { kind: 'reminder' });
  assert.equal(decideAlert({ level: 'out', last_alert_at: NOW - 3_600_000 }, 'critical', st, { now: NOW }), null, 'improving but still open is quiet');
  assert.deepEqual(decideAlert(prev, 'ok', st, { now: NOW }), { kind: 'recovered' });
  assert.equal(decideAlert(prev, 'ok', s({ notifyRecovered: false }), { now: NOW }), null);
  assert.equal(decideAlert({ level: 'at_risk' }, 'ok', st, { now: NOW }), null, 'an at-risk warning clearing is not news');
  assert.equal(decideAlert({ level: 'ok', snoozed_until: NOW + D }, 'out', st, { now: NOW }), null);
});
