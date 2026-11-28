# Inventory Restock Notifier

Watches **Shopify** and **WooCommerce** stock on a schedule (node-cron) and alerts warehouse teams **before** products run out, not after the "Sold out" badge appears.

It goes past a plain "stock < 10" check. From the stock history it works out how fast each item sells, how many days it has left, the date it will run out, and how much to reorder. Each warehouse team gets one message with only its own items.

```
🔴 CRITICAL
- Energy Gel Box / Citrus [SKU GEL-CIT · London Warehouse]: 2 left (min 10), sells ~1.3/day,
  runs out ~10 Nov (1.6 d), reorder 38 (≈$456)
🟡 WILL RUN OUT SOON
- Merino Running Socks / 3-pack [SKU SOCK-M3 · Dubai Warehouse]: 57 left (min 40), sells ~9/day,
  runs out ~15 Nov (6.3 d), reorder 228 (≈$1,710)
```

**Stack:** JavaScript (Node.js ESM). The card asks for a Node.js CLI with node-cron, and this is a single-developer polling and alerting tool, so there is no build step and few moving parts. The only dependencies are `node-cron` and `nodemailer`. It uses built-in `node:sqlite`, `fetch` and `node:test`.

## Features

- **Sources**
  - Shopify Admin GraphQL: per-location `available` and `incoming` quantities, unit cost, cost-aware paging and THROTTLED backoff.
  - WooCommerce REST v3: simple and variable products, stock kept on the parent product, and the product's own *Low stock threshold* field.
  - CSV or JSON from a file or URL (ERP or WMS exports, a published Google Sheet).
  - Several stores at once.
- **Levels**
  - `low` when available < threshold (default **10**).
  - `critical` when available ≤ 3.
  - `out` when available ≤ 0.
  - `at_risk` (predictive): above the threshold, but the item will sell out before a reorder placed today could arrive (lead time).
- **Sales velocity** comes from stock snapshots. Deliveries and time spent at 0 are ignored, so a restock or a stockout doesn't hide demand. A CSV can also supply a `daily_sales` column.
- **Reorder quantity** = sales/day × (lead time + cover days) + safety stock − on hand − incoming, rounded up to the pack size and MOQ. Also shown: reorder point, line cost and total purchase value.
- **Rules** per SKU, vendor, tag, product type, location or store, matched with globs: thresholds, lead times, pack sizes, MOQ, or `ignore`.
- **Routing**: each location or store goes to its own team (Dubai → #dubai-ops, London → Teams, purchasing → email).
- **Channels**: Slack, Microsoft Teams, Discord, Telegram, email (SMTP or Resend), and a signed JSON webhook for n8n, Make, Zapier or an ERP. A failing channel never blocks the others.
- **No alert fatigue**
  - One digest per team per run.
  - An item only alerts when it gets worse. A still-open item gets one reminder a day (configurable).
  - A "restocked ✅" message when it recovers.
  - `snooze` mutes discontinued items.
  - An alert that failed to send is retried on the next run.
- **Reports**: an HTML stock dashboard and a **purchase-order CSV grouped by supplier**, written after every run and served at `/report` and `/purchase-order.csv`.
- **Real time (optional)**: signed Shopify `inventory_levels/update` and WooCommerce `product.updated` webhooks trigger a debounced check of that store.
- **Optional AI briefing**: 2–3 sentences on what to reorder first. It goes through the multi-model fallback chain (Gemini → Groq → NVIDIA → OpenRouter → Ollama), and any answer containing a number that isn't in the data is rejected. With no AI, the rule-based summary is used, so alerts always go out.
- **Operations**: run lock (a cron tick and a manual check never overlap), `/health`, `doctor --ping`, Docker, and per-store error isolation. A store that fails doesn't mark its items as recovered.

## Quick start

```bash
npm install
node bin/restock.js demo            # offline: fake Shopify + WooCommerce stores, 8 simulated days
node bin/restock.js init            # creates .env and restock.config.json from the examples
# fill in .env (one store + one channel is enough), then:
node bin/restock.js stores          # test the store connection
node bin/restock.js check --dry-run # see what would be sent
node bin/restock.js notify-test     # sample message to every channel
node bin/restock.js start --port 8080 --run-now
```

## Commands

| Command | What it does |
|---|---|
| `demo [--days 8] [--every-day]` | Offline demo. Two fake stores (Shopify with Dubai and London warehouses, WooCommerce) sell stock day by day, with a delivery on day 6 and one team channel per warehouse |
| `check [--store a,b] [--dry-run] [--no-notify] [--json]` | One check now. Exit code 1 if a store failed (useful for an external cron or CI) |
| `start [--cron "*/30 * * * *"] [--port 8080] [--run-now]` | Scheduled service plus the HTTP server |
| `status [--all] [--store id] [--json]` | Items needing attention, with sales/day, run-out date and reorder qty |
| `report [--format html,csv,json] [--all] [--out dir]` | Dashboard, purchase order and JSON |
| `history <sku>` | Stock snapshots and sales rate of an item |
| `alerts [--limit 30]` | Alert log (what was sent, where) |
| `snooze <sku\|glob> [--days 7]` / `unsnooze <sku>` | Mute an item |
| `stores` | Connection test with hints (scopes, permalinks, auth header) |
| `notify-test [--channel name]` | Test message |
| `doctor [--ping]` | Config, channels, routes, AI chain (with `--ping`, a live test of each model) |

Global options: `--config <file>`, `--db <file>`, `--verbose`.

## Setting up a client

1. **Shopify**: *Settings → Apps → Develop apps → Create app*, add the Admin API scopes `read_products`, `read_inventory` and `read_locations`, install it, and copy the `shpat_…` token.
   **WooCommerce**: *WooCommerce → Settings → Advanced → REST API → Add key* with **Read** permission. Pretty permalinks must be on.
2. With one store, put everything in `.env`. With several stores, warehouses or teams, use `restock.config.json` (see [restock.config.example.json](restock.config.example.json)). Secrets stay in `.env` and are referenced as `${VAR}`.
3. Settings priority for an item: `defaults` < store settings < platform value (WooCommerce low-stock field, CSV `min_stock` column) < `rules`, applied in file order.
4. `restock stores`, then `restock check --dry-run`, then `restock notify-test`, then `restock start` (or Docker).
5. Real time (optional): set `PUBLIC_BASE_URL`, then create webhooks pointing at `https://…/webhooks/shopify` (topic `inventory_levels/update`, with `SHOPIFY_WEBHOOK_SECRET` set to the app's client secret) and `/webhooks/woocommerce` (topic *Product updated*, with `WC_WEBHOOK_SECRET`). The scheduled check stays on as a safety net.

### CSV / Google Sheets columns

Header names are flexible and case-insensitive. The delimiter can be `,`, `;` or tab.

`sku`, `name|title|product`, `variant`, `warehouse|location`, `qty|available|stock|on_hand`, `incoming|on_order`, `min_stock|threshold|reorder_point`, `critical`, `lead_time_days`, `pack_size`, `moq`, `supplier|vendor`, `unit_cost|cost`, `daily_sales`, `tags` (separated by `|`). See [examples/inventory.example.csv](examples/inventory.example.csv).

### Webhook payload (n8n / Make / ERP)

Each item in the payload carries: `{ status, alert, name, sku, location, available, incoming, threshold, daily_sales, days_of_cover, stockout_date, reorder_qty, reorder_cost, url }`.

When a secret is set, the request has two headers: `x-restock-timestamp`, and `x-restock-signature: sha256=hex(HMAC_SHA256(secret, timestamp + "." + body))`.

## Deploy

```bash
docker compose up -d --build      # uses .env, stores state in ./data, health at :8080/health
```

The Docker image runs on Node 24. Running directly needs Node ≥ 22.13 for `node:sqlite`. Any always-on host works (VPS, Render, Fly.io, Railway). Keep `./data` on a persistent volume, because the sales history lives there.

## How it works

`sources/*` fetch the items. `analyze.js` computes velocity, level and reorder. `decideAlert` compares the result with the stored state. `format.js` builds one digest per routed channel. `summary.js` adds the AI or rule summary. `channels.js` sends. Then the state is saved and `report.js` writes the dashboard and purchase order. State lives in SQLite (`items`, `snapshots`, `alerts`, `runs`). Snapshots are stored when stock changes, or every 6 h otherwise, and kept for 120 days.

## Tests

```bash
npm test     # 42 tests, no network or keys: fake Shopify GraphQL + WooCommerce REST servers, fake channels, fake LLM providers
```

## License

MIT
