// Small helpers shared by every module. No dependencies.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  constructor(message, { status, body, url } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

/** Retry-After header (seconds or HTTP date) -> ms, or null. */
export function retryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

/**
 * fetch with a timeout and retries on network errors, 429 and 5xx.
 * Returns { status, headers, data, text }. Throws HttpError for other non-2xx answers.
 */
export async function fetchJson(url, {
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 20_000,
  retries = 3,
  fetchImpl = fetch,
  backoffMs = 1000,
  maxWaitMs = 30_000,
} = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method,
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (res.ok) return { status: res.status, headers: res.headers, data, text };
      const err = new HttpError(`${method} ${redact(url)} -> HTTP ${res.status} ${shorten(text, 200)}`, { status: res.status, body: data ?? text, url });
      if (res.status === 429 || res.status >= 500) {
        lastErr = err;
        if (attempt < retries) {
          const wait = Math.min(maxWaitMs, retryAfterMs(res.headers.get('retry-after')) ?? backoffMs * 2 ** attempt);
          await sleep(wait);
          continue;
        }
      }
      throw err;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      lastErr = new HttpError(`${method} ${redact(url)} failed: ${e.cause?.message || e.message}`, { url });
      if (attempt < retries) {
        await sleep(backoffMs * 2 ** attempt);
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/** Hide credentials in URLs before they reach logs. */
export function redact(url) {
  return String(url).replace(/(consumer_(?:key|secret)|token|key|secret)=[^&]+/gi, '$1=***');
}

export function shorten(s, max = 120) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Run fn over items with at most `limit` in flight. Keeps order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Glob with * and ? (case-insensitive). */
export function globMatch(pattern, value) {
  if (pattern === undefined || pattern === null) return true;
  if (value === undefined || value === null) return false;
  const re = new RegExp(`^${String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return re.test(String(value));
}

/** A matcher value may be one glob or a list of globs. */
export function anyGlob(patterns, value) {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  return list.some((p) => globMatch(p, value));
}

// ---------- CSV ----------

export function detectDelimiter(headerLine) {
  const counts = [',', ';', '\t'].map((d) => [d, headerLine.split(d).length]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][0];
}

/** RFC 4180 parser (quotes, escaped quotes, newlines in quotes). Returns array of objects keyed by lowercased header. */
export function parseCsv(text) {
  const src = String(text).replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const d = detectDelimiter(firstLine);
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === d) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((r) => r.some((v) => v.trim() !== ''));
  if (!nonEmpty.length) return [];
  const header = nonEmpty[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows, columns) {
  const head = columns.map((c) => csvCell(c.label ?? c.key)).join(',');
  const body = rows.map((r) => columns.map((c) => csvCell(typeof c.value === 'function' ? c.value(r) : r[c.key])).join(','));
  return `﻿${[head, ...body].join('\r\n')}\r\n`;
}

/** "12", "1,5", "1.234" -> number; blank -> null */
export function toNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim().replace(/\s/g, '');
  const n = Number(/^-?\d+,\d+$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export const DAY_MS = 86_400_000;

export function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function plural(n, word, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}
