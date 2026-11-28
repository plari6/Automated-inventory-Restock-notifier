// Loads restock.config.json (optional) + environment, and resolves per-item settings.
import fs from 'node:fs';
import path from 'node:path';
import { anyGlob, toNumber } from './util.js';

export const DEFAULTS = Object.freeze({
  threshold: 10, // alert when available < threshold (the "below 10 units" rule)
  critical: 3, // available <= critical -> critical
  leadTimeDays: 7, // supplier lead time
  safetyDays: 3, // safety stock, in days of sales
  coverDays: 30, // a reorder should cover this many days after it arrives
  restockTo: 30, // order up to this many units when sales velocity is unknown
  velocityDays: 14, // history window for the sales rate
  predictive: true, // also warn when stock is above the threshold but will run out within the lead time
  remindHours: 24, // repeat a still-open alert after this long
  notifyRecovered: true, // tell the team when an item is back above the threshold
  countIncoming: true, // subtract incoming (Shopify "incoming") from the reorder quantity
  packSize: 1, // round reorder quantities up to a multiple of this
  moq: 0, // minimum order quantity
  stockMode: 'location', // 'location' = one item per warehouse, 'total' = summed over locations
});

const NUMERIC = ['threshold', 'critical', 'leadTimeDays', 'safetyDays', 'coverDays', 'restockTo', 'velocityDays', 'remindHours', 'packSize', 'moq'];
const BOOL = ['predictive', 'notifyRecovered', 'countIncoming'];

const ENV_KEYS = {
  threshold: 'LOW_STOCK_THRESHOLD',
  critical: 'CRITICAL_STOCK_THRESHOLD',
  leadTimeDays: 'LEAD_TIME_DAYS',
  safetyDays: 'SAFETY_DAYS',
  coverDays: 'COVER_DAYS',
  restockTo: 'RESTOCK_TO',
  velocityDays: 'VELOCITY_DAYS',
  predictive: 'PREDICTIVE_ALERTS',
  remindHours: 'REMIND_HOURS',
  notifyRecovered: 'NOTIFY_RECOVERED',
  countIncoming: 'COUNT_INCOMING',
  stockMode: 'STOCK_MODE',
};

export const bool = (v, dflt = false) => {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
};

/** Replace ${VAR} and ${VAR:-default} in every string of a JSON value. */
export function interpolate(value, env = process.env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_, name, dflt) => env[name] ?? dflt ?? '');
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, env)]));
  return value;
}

function cleanSettings(obj = {}) {
  const out = {};
  for (const k of NUMERIC) if (obj[k] !== undefined && obj[k] !== '' && toNumber(obj[k]) !== null) out[k] = toNumber(obj[k]);
  for (const k of BOOL) if (obj[k] !== undefined && obj[k] !== '') out[k] = bool(obj[k]);
  if (obj.stockMode) out.stockMode = String(obj.stockMode).toLowerCase() === 'total' ? 'total' : 'location';
  if (obj.ignore !== undefined) out.ignore = bool(obj.ignore);
  return out;
}

function envSettings(env) {
  const raw = {};
  for (const [k, name] of Object.entries(ENV_KEYS)) if (env[name] !== undefined && env[name] !== '') raw[k] = env[name];
  return cleanSettings(raw);
}

/** Stores described only by environment variables (single-store setups). */
export function storesFromEnv(env) {
  const stores = [];
  if (env.SHOPIFY_STORE && env.SHOPIFY_ADMIN_TOKEN) {
    stores.push({ id: env.SHOPIFY_STORE_ID || 'shopify', type: 'shopify', shop: env.SHOPIFY_STORE, token: env.SHOPIFY_ADMIN_TOKEN, apiVersion: env.SHOPIFY_API_VERSION, locations: list(env.SHOPIFY_LOCATIONS) });
  }
  if (env.WC_URL && env.WC_CONSUMER_KEY && env.WC_CONSUMER_SECRET) {
    stores.push({ id: env.WC_STORE_ID || 'woocommerce', type: 'woocommerce', url: env.WC_URL, consumerKey: env.WC_CONSUMER_KEY, consumerSecret: env.WC_CONSUMER_SECRET, queryStringAuth: bool(env.WC_QUERY_STRING_AUTH) });
  }
  if (env.INVENTORY_CSV) stores.push({ id: env.INVENTORY_CSV_ID || 'csv', type: 'csv', file: env.INVENTORY_CSV });
  return stores;
}

/** Channels described only by environment variables. */
export function channelsFromEnv(env) {
  const ch = [];
  if (env.SLACK_WEBHOOK_URL) ch.push({ name: 'slack', type: 'slack', url: env.SLACK_WEBHOOK_URL });
  if (env.TEAMS_WEBHOOK_URL) ch.push({ name: 'teams', type: 'teams', url: env.TEAMS_WEBHOOK_URL });
  if (env.DISCORD_WEBHOOK_URL) ch.push({ name: 'discord', type: 'discord', url: env.DISCORD_WEBHOOK_URL });
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) ch.push({ name: 'telegram', type: 'telegram', botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID });
  if (env.ALERT_EMAIL_TO && env.SMTP_HOST) {
    ch.push({ name: 'email', type: 'email', to: env.ALERT_EMAIL_TO, from: env.ALERT_EMAIL_FROM, smtp: { host: env.SMTP_HOST, port: toNumber(env.SMTP_PORT) || 587, secure: bool(env.SMTP_SECURE), user: env.SMTP_USER, pass: env.SMTP_PASS } });
  } else if (env.ALERT_EMAIL_TO && env.RESEND_API_KEY) {
    ch.push({ name: 'email', type: 'email', to: env.ALERT_EMAIL_TO, from: env.ALERT_EMAIL_FROM, resendApiKey: env.RESEND_API_KEY });
  }
  if (env.ALERT_WEBHOOK_URL) ch.push({ name: 'webhook', type: 'webhook', url: env.ALERT_WEBHOOK_URL, secret: env.ALERT_WEBHOOK_SECRET });
  return ch;
}

const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : undefined);

export function findConfigFile(explicit, env = process.env, cwd = process.cwd()) {
  const p = explicit || env.RESTOCK_CONFIG;
  if (p) return path.resolve(cwd, p);
  const local = path.join(cwd, 'restock.config.json');
  return fs.existsSync(local) ? local : null;
}

/**
 * Build the runtime config. `fileConfig` lets tests and the demo pass an object instead of a file.
 */
export function loadConfig({ file, fileConfig, env = process.env, cwd = process.cwd() } = {}) {
  let raw = fileConfig;
  let source = fileConfig ? 'object' : null;
  if (!raw) {
    const f = findConfigFile(file, env, cwd);
    if (f) {
      if (!fs.existsSync(f)) throw new Error(`Config file not found: ${f}`);
      try {
        raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      } catch (e) {
        throw new Error(`Config file ${f} is not valid JSON: ${e.message}`);
      }
      source = f;
    }
  }
  raw = interpolate(raw || {}, env);

  const defaults = { ...DEFAULTS, ...cleanSettings(raw.defaults), ...envSettings(env) };
  if (defaults.critical >= defaults.threshold) defaults.critical = Math.max(0, defaults.threshold - 1);

  const stores = (raw.stores?.length ? raw.stores : storesFromEnv(env)).map((s, i) => normaliseStore(s, i));
  const ids = new Set();
  for (const s of stores) {
    if (ids.has(s.id)) throw new Error(`Duplicate store id "${s.id}" in config`);
    ids.add(s.id);
  }

  const channels = [...(raw.channels || []), ...channelsFromEnv(env).filter((c) => !(raw.channels || []).some((x) => x.name === c.name))];
  const names = new Set(channels.map((c) => c.name));
  const routes = (raw.routes || []).map((r) => {
    for (const n of r.channels || []) if (!names.has(n)) throw new Error(`Route refers to unknown channel "${n}"`);
    return { match: r.match || {}, channels: r.channels || [], label: r.label };
  });

  return {
    source,
    defaults,
    stores,
    rules: (raw.rules || []).map((r) => ({ match: r.match || {}, settings: cleanSettings(r), note: r.note })),
    channels,
    routes,
    defaultChannels: raw.defaultChannels || null, // null = all channels
    dbPath: path.resolve(cwd, env.RESTOCK_DB || raw.db || 'data/restock.db'),
    reportDir: path.resolve(cwd, env.REPORT_DIR || raw.reportDir || 'data/reports'),
    cron: env.CHECK_CRON || raw.cron || '*/30 * * * *',
    timezone: env.CHECK_TIMEZONE || raw.timezone || undefined,
    digestMaxItems: toNumber(env.DIGEST_MAX_ITEMS) || raw.digestMaxItems || 25,
    aiSummary: bool(env.AI_SUMMARY, raw.aiSummary ?? false),
    publicBaseUrl: env.PUBLIC_BASE_URL || raw.publicBaseUrl || null, // e.g. https://restock.client.com -> links to /report
    reportToken: env.REPORT_TOKEN || raw.reportToken || '',
    webhookSecrets: {
      shopify: env.SHOPIFY_WEBHOOK_SECRET || raw.shopifyWebhookSecret || '',
      woocommerce: env.WC_WEBHOOK_SECRET || raw.wooWebhookSecret || '',
    },
  };
}

function normaliseStore(s, i) {
  const type = String(s.type || '').toLowerCase();
  if (!['shopify', 'woocommerce', 'csv', 'json'].includes(type)) throw new Error(`Store #${i + 1}: unknown type "${s.type}" (shopify | woocommerce | csv | json)`);
  const id = s.id || `${type}${i ? `-${i + 1}` : ''}`;
  if (type === 'shopify' && (!s.shop || !s.token)) throw new Error(`Store "${id}": shopify needs "shop" and "token"`);
  if (type === 'woocommerce' && (!s.url || !s.consumerKey || !s.consumerSecret)) throw new Error(`Store "${id}": woocommerce needs "url", "consumerKey" and "consumerSecret"`);
  if ((type === 'csv' || type === 'json') && !s.file && !s.url) throw new Error(`Store "${id}": ${type} needs "file" or "url"`);
  return { ...s, id, type, name: s.name || id, settings: cleanSettings(s) };
}

function matchOne(match, item) {
  const checks = {
    sku: item.sku,
    title: item.title,
    vendor: item.vendor,
    location: item.location,
    store: item.storeId,
    productType: item.productType,
  };
  for (const [key, pattern] of Object.entries(match)) {
    if (key === 'tag') {
      const tags = item.tags || [];
      const pats = Array.isArray(pattern) ? pattern : [pattern];
      if (!pats.some((p) => tags.some((t) => anyGlob(p, t)))) return false;
    } else if (key in checks) {
      if (!anyGlob(pattern, checks[key])) return false;
    } else return false; // unknown key never matches, so a typo cannot silently match everything
  }
  return true;
}

export { matchOne as matches };

/**
 * Settings for one item. Priority: defaults < store config < platform value (WooCommerce low_stock_amount,
 * CSV threshold column) < matching rules (in file order).
 */
export function settingsFor(item, config) {
  const store = config.stores.find((s) => s.id === item.storeId);
  const s = { ...config.defaults, ...(store?.settings || {}), ...(item.platform || {}) };
  for (const r of config.rules) if (matchOne(r.match, item)) Object.assign(s, r.settings);
  if (s.critical >= s.threshold) s.critical = Math.max(0, s.threshold - 1);
  return s;
}

/** Channel names an item's alert goes to. */
export function channelsFor(item, config) {
  const hit = new Set();
  for (const r of config.routes) if (matchOne(r.match, item)) r.channels.forEach((c) => hit.add(c));
  if (hit.size) return [...hit];
  return config.defaultChannels || config.channels.map((c) => c.name);
}
