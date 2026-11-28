// A short "what to do first" briefing on top of the digest.
// AI (multi-model fallback chain) when enabled, checked so it cannot invent numbers; rules otherwise.
import { fmtMoney, fmtQty } from './format.js';

export function ruleSummary(d) {
  const open = d.entries.filter((e) => e.section !== 'recovered');
  if (!open.length) return null;
  // Most urgent first: already out (fastest sellers first), then whatever runs out soonest.
  const urgency = (e) => (e.available <= 0 ? -1 / (1 + (e.velocity || 0)) : e.daysOfCover ?? 1e6 + e.available);
  const urgent = [...open].sort((a, b) => urgency(a) - urgency(b)).slice(0, 3);
  const parts = [];
  const c = d.counts;
  const head = [c.out && `${c.out} out of stock`, c.critical && `${c.critical} critical`, c.low && `${c.low} low`, c.at_risk && `${c.at_risk} running out within lead time`].filter(Boolean);
  parts.push(`${head.join(', ')}.`);
  if (urgent.length) {
    parts.push(`Reorder first: ${urgent.map((e) => `${e.name} @ ${e.location} (${fmtQty(e.available)} left${e.velocity ? `, ~${fmtQty(e.velocity)}/day` : ''})`).join('; ')}.`);
  }
  if (d.totalCost) parts.push(`Suggested purchase total ≈ ${fmtMoney(d.totalCost, d.currency)}.`);
  return parts.join(' ');
}

function factsFor(d) {
  return d.entries.slice(0, 20).map((e) => ({
    status: e.section,
    product: e.name,
    sku: e.sku,
    location: e.location,
    available: e.available,
    threshold: e.threshold,
    incoming: e.incoming || undefined,
    daily_sales: e.velocity ?? undefined,
    days_left: e.daysOfCover ?? undefined,
    reorder_qty: e.reorderQty || undefined,
  }));
}

/** Every number in the AI text must exist in the facts (or the counts / dates we gave it). */
export function grounded(text, allowed) {
  const nums = text.match(/\d+(?:[.,]\d+)?/g) || [];
  return nums.every((n) => allowed.has(n.replace(',', '.')) || allowed.has(String(Number(n.replace(',', '.')))));
}

function allowedNumbers(obj, set = new Set()) {
  if (typeof obj === 'number') {
    set.add(String(obj));
    set.add(String(Math.round(obj)));
    set.add(obj.toFixed(1));
  } else if (typeof obj === 'string') for (const n of obj.match(/\d+(?:\.\d+)?/g) || []) set.add(n);
  else if (obj && typeof obj === 'object') for (const v of Object.values(obj)) allowedNumbers(v, set);
  return set;
}

export async function aiSummary(d, router, { log = () => {} } = {}) {
  const facts = { counts: d.counts, items: factsFor(d), estimated_reorder_value: d.totalCost ? Math.round(d.totalCost) : undefined };
  const allowed = allowedNumbers(facts);
  for (const n of ['1', '2', '3']) allowed.add(n);
  const res = await router.generate({
    system:
      'You brief a warehouse team about low stock. Write 2-3 short sentences of plain text (no markdown, no lists): ' +
      'what to reorder or move first and why (fastest sellers and items already out). Use only the products and numbers in the data. ' +
      'Do not invent numbers, dates, suppliers or prices.',
    messages: [{ role: 'user', content: JSON.stringify(facts) }],
    temperature: 0.2,
    maxTokens: 1024,
    parse: (t) => {
      const text = t.trim().replace(/^["']|["']$/g, '').replace(/\*\*/g, '');
      if (text.length < 20 || text.length > 700) throw new Error('summary length out of range');
      if (!grounded(text, allowed)) throw new Error('summary contains numbers not in the data');
      return text;
    },
  });
  log(`[ai] summary by ${res.target}`);
  return res.data;
}

/** Never throws: AI when configured and enabled, otherwise (or on failure) the rule summary. */
export async function summarize(d, { router, enabled, log = () => {} } = {}) {
  if (enabled && router) {
    try {
      return { text: await aiSummary(d, router, { log }), by: 'ai' };
    } catch (e) {
      log(`[ai] summary failed on every model (${e.message}); using rule summary`);
    }
  }
  return { text: ruleSummary(d), by: 'rules' };
}
