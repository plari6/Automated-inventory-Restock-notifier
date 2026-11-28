// SQLite store (node:sqlite, built into Node 22.13+): item state, stock snapshots, alert log, runs.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DAY_MS } from './util.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  key TEXT PRIMARY KEY,
  store_id TEXT NOT NULL,
  sku TEXT, title TEXT, variant_title TEXT, location TEXT, vendor TEXT,
  available INTEGER, incoming INTEGER,
  level TEXT, level_since INTEGER,
  last_alert_at INTEGER, last_alert_level TEXT,
  snoozed_until INTEGER,
  last_seen_at INTEGER,
  data TEXT
);
CREATE INDEX IF NOT EXISTS items_sku ON items(sku);
CREATE TABLE IF NOT EXISTS snapshots (
  key TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  available INTEGER NOT NULL,
  incoming INTEGER
);
CREATE INDEX IF NOT EXISTS snapshots_key_time ON snapshots(key, taken_at);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  key TEXT NOT NULL,
  sku TEXT, title TEXT, location TEXT,
  kind TEXT, level TEXT, prev_level TEXT,
  available INTEGER, threshold INTEGER, reorder_qty INTEGER,
  channels TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS alerts_time ON alerts(created_at);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT,
  items INTEGER, alerts INTEGER,
  summary TEXT
);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return createStore(db);
}

function createStore(db) {
  const q = {
    getItem: db.prepare('SELECT * FROM items WHERE key = ?'),
    upsertItem: db.prepare(`INSERT INTO items (key, store_id, sku, title, variant_title, location, vendor, available, incoming, level, level_since, last_alert_at, last_alert_level, snoozed_until, last_seen_at, data)
      VALUES (:key, :store_id, :sku, :title, :variant_title, :location, :vendor, :available, :incoming, :level, :level_since, :last_alert_at, :last_alert_level, :snoozed_until, :last_seen_at, :data)
      ON CONFLICT(key) DO UPDATE SET store_id=excluded.store_id, sku=excluded.sku, title=excluded.title, variant_title=excluded.variant_title, location=excluded.location, vendor=excluded.vendor,
        available=excluded.available, incoming=excluded.incoming, level=excluded.level, level_since=excluded.level_since, last_alert_at=excluded.last_alert_at,
        last_alert_level=excluded.last_alert_level, snoozed_until=excluded.snoozed_until, last_seen_at=excluded.last_seen_at, data=excluded.data`),
    lastSnap: db.prepare('SELECT taken_at, available FROM snapshots WHERE key = ? ORDER BY taken_at DESC LIMIT 1'),
    addSnap: db.prepare('INSERT INTO snapshots (key, taken_at, available, incoming) VALUES (?, ?, ?, ?)'),
    history: db.prepare('SELECT taken_at, available, incoming FROM snapshots WHERE key = ? AND taken_at >= ? ORDER BY taken_at ASC'),
    addAlert: db.prepare(`INSERT INTO alerts (run_id, key, sku, title, location, kind, level, prev_level, available, threshold, reorder_qty, channels, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    startRun: db.prepare('INSERT INTO runs (started_at, status) VALUES (?, ?)'),
    finishRun: db.prepare('UPDATE runs SET finished_at = ?, status = ?, items = ?, alerts = ?, summary = ? WHERE id = ?'),
    countItems: db.prepare('SELECT COUNT(*) AS n FROM items'),
  };

  return {
    db,
    close: () => db.close(),
    isEmpty: () => q.countItems.get().n === 0,
    getItem: (key) => q.getItem.get(key) || null,
    saveItem: (row) => q.upsertItem.run({ snoozed_until: null, last_alert_at: null, last_alert_level: null, ...row, data: JSON.stringify(row.data ?? null) }),
    /** Store a snapshot when stock changed, or at least every `everyMs` so flat periods still count as time. */
    snapshot(key, available, incoming, now, everyMs = 6 * 3_600_000) {
      const last = q.lastSnap.get(key);
      if (!last || last.available !== available || now - last.taken_at >= everyMs) q.addSnap.run(key, now, available, incoming ?? 0);
    },
    history: (key, sinceMs) => q.history.all(key, sinceMs),
    addAlert: (a) =>
      q.addAlert.run(a.runId ?? null, a.key, a.sku ?? '', a.title ?? '', a.location ?? '', a.kind, a.level, a.prevLevel ?? null, a.available ?? null, a.threshold ?? null, a.reorderQty ?? null, a.channels ?? '', a.at),
    startRun: (now) => Number(q.startRun.run(now, 'running').lastInsertRowid),
    finishRun: (id, { now, status, items, alerts, summary }) => q.finishRun.run(now, status, items ?? 0, alerts ?? 0, JSON.stringify(summary ?? {}), id),
    lastRun: () => db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get() || null,
    items: ({ openOnly = false, store, sku } = {}) => {
      let sql = 'SELECT * FROM items WHERE 1=1';
      const args = [];
      if (openOnly) sql += " AND level IN ('at_risk','low','critical','out')";
      if (store) (sql += ' AND store_id = ?'), args.push(store);
      if (sku) (sql += ' AND (sku LIKE ? OR title LIKE ?)'), args.push(sku.replace(/\*/g, '%'), `%${sku}%`);
      return db.prepare(`${sql} ORDER BY store_id, sku`).all(...args).map((r) => ({ ...r, data: r.data ? JSON.parse(r.data) : null }));
    },
    alerts: ({ limit = 50 } = {}) => db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT ?').all(limit),
    snooze(pattern, untilMs) {
      const like = pattern.replace(/\*/g, '%');
      return Number(db.prepare('UPDATE items SET snoozed_until = ? WHERE sku LIKE ? OR key = ?').run(untilMs, like, pattern).changes);
    },
    prune(now, keepDays = 120) {
      db.prepare('DELETE FROM snapshots WHERE taken_at < ?').run(now - keepDays * DAY_MS);
      db.prepare('DELETE FROM alerts WHERE created_at < ?').run(now - keepDays * 2 * DAY_MS);
    },
    /** Items not seen for a while (deleted / archived products) are dropped from state. */
    forgetStale(storeId, olderThan) {
      return Number(db.prepare('DELETE FROM items WHERE store_id = ? AND last_seen_at < ?').run(storeId, olderThan).changes);
    },
  };
}
