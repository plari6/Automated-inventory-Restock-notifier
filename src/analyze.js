// Stock level, sales velocity, days of cover, stockout date and reorder quantity for one item.
import { DAY_MS } from './util.js';

export const LEVELS = ['ok', 'at_risk', 'low', 'critical', 'out'];
export const rank = (level) => LEVELS.indexOf(level ?? 'ok');
export const isOpen = (level) => rank(level) > 0;

export const LEVEL_META = {
  out: { label: 'OUT OF STOCK', emoji: '⛔', color: '#b91c1c' },
  critical: { label: 'CRITICAL', emoji: '🔴', color: '#dc2626' },
  low: { label: 'LOW STOCK', emoji: '🟠', color: '#d97706' },
  at_risk: { label: 'WILL RUN OUT SOON', emoji: '🟡', color: '#ca8a04' },
  ok: { label: 'OK', emoji: '🟢', color: '#15803d' },
  recovered: { label: 'RESTOCKED', emoji: '✅', color: '#15803d' },
};

/**
 * Units sold per day from stock snapshots. Only decreases count as sales; increases are restocks
 * and are ignored, so a delivery in the middle of the window does not hide demand.
 * @param {{taken_at:number, available:number}[]} points ascending by time, current reading included
 */
export function salesVelocity(points, { now = Date.now(), windowDays = 14, minSpanDays = 1 } = {}) {
  const from = now - windowDays * DAY_MS;
  // Keep the last point before the window as a baseline so the first in-window drop is counted.
  let start = 0;
  for (let i = 0; i < points.length; i++) if (points[i].taken_at <= from) start = i;
  const pts = points.slice(start).filter((p) => Number.isFinite(p.available));
  if (pts.length < 2) return null;
  // Time spent at zero stock is excluded: nothing could sell then, so counting it would hide real demand.
  let sold = 0;
  let spanMs = 0;
  for (let i = 1; i < pts.length; i++) {
    const t0 = Math.max(pts[i - 1].taken_at, from);
    const dt = Math.max(0, pts[i].taken_at - t0);
    if (pts[i - 1].available > 0) spanMs += dt;
    sold += Math.max(0, pts[i - 1].available - pts[i].available);
  }
  if (spanMs / DAY_MS < minSpanDays) return null;
  return sold / (spanMs / DAY_MS);
}

export function roundUpTo(n, step) {
  const s = Math.max(1, step || 1);
  return Math.ceil(n / s) * s;
}

/** Classify the level and compute reorder numbers. */
export function analyze(item, s, { velocity = null, now = Date.now() } = {}) {
  const available = item.available ?? 0;
  const incoming = item.incoming ?? 0;
  const v = item.velocityHint ?? velocity; // a supplied daily sales figure wins over the estimate
  const daysOfCover = v && v > 0 ? Math.max(0, available) / v : null;
  const stockoutAt = daysOfCover !== null ? now + daysOfCover * DAY_MS : null;

  let level = 'ok';
  if (available <= 0) level = 'out';
  else if (available <= s.critical) level = 'critical';
  else if (available < s.threshold) level = 'low';
  else if (s.predictive && daysOfCover !== null && daysOfCover < s.leadTimeDays) level = 'at_risk';

  // Reorder: cover the lead time + coverDays of sales + safety stock; without sales data, fill up to restockTo.
  const safety = v && v > 0 ? v * s.safetyDays : 0;
  const target = v && v > 0 ? Math.max(s.threshold, v * (s.leadTimeDays + s.coverDays) + safety) : Math.max(s.restockTo, s.threshold);
  const need = target - Math.max(0, available) - (s.countIncoming ? incoming : 0);
  const reorderQty = need > 0 ? roundUpTo(Math.max(s.moq || 0, Math.ceil(need)), s.packSize) : 0;
  // Reorder point: order when stock falls to this level so it arrives before stockout.
  const reorderPoint = v && v > 0 ? Math.ceil(v * s.leadTimeDays + safety) : s.threshold;

  return {
    level,
    velocity: v && v > 0 ? Math.round(v * 100) / 100 : v === 0 ? 0 : null,
    daysOfCover: daysOfCover === null ? null : Math.round(daysOfCover * 10) / 10,
    stockoutAt,
    reorderQty,
    reorderPoint,
    reorderCost: item.unitCost != null ? Math.round(reorderQty * item.unitCost * 100) / 100 : null,
    threshold: s.threshold,
    critical: s.critical,
    leadTimeDays: s.leadTimeDays,
  };
}

/**
 * Decide whether this reading should alert.
 * Returns null or { kind: 'new' | 'worse' | 'reminder' | 'recovered' }.
 */
export function decideAlert(prev, level, s, { now = Date.now(), firstRun = false } = {}) {
  if (prev?.snoozed_until && prev.snoozed_until > now) return null;
  const prevLevel = prev?.level ?? null;
  if (prevLevel === null) return isOpen(level) ? { kind: firstRun ? 'open' : 'new' } : null;
  if (rank(level) > rank(prevLevel)) return { kind: 'worse' };
  if (!isOpen(level)) {
    // Back above the threshold after a real low-stock state (an at_risk warning recovering is not news).
    return rank(prevLevel) >= rank('low') && s.notifyRecovered ? { kind: 'recovered' } : null;
  }
  const last = prev.last_alert_at || 0;
  if (s.remindHours > 0 && now - last >= s.remindHours * 3_600_000) return { kind: 'reminder' };
  return null;
}
