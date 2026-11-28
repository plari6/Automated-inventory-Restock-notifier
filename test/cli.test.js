import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'restock.js');
const run = (args, env = {}, cwd) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd: cwd || os.tmpdir(), env: { ...process.env, RESTOCK_SKIP_DOTENV: '1', AI_SUMMARY: '', ...env } });

test('help', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /restock <command>/);
});

test('demo runs offline and writes a report', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'restock-demo-'));
  const r = run(['demo', '--days', '4', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Day 4 .*17 items/);
  assert.match(r.stdout, /=== message to #home-team/);
  assert.doesNotMatch(r.stderr, /ExperimentalWarning/);
  assert.ok(fs.existsSync(path.join(out, 'demo-report', 'stock-report.html')));
});

test('CSV store from .env: check --dry-run, check, status, snooze', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restock-cli-'));
  fs.writeFileSync(path.join(dir, 'stock.csv'), 'sku,name,warehouse,qty\nA1,Mug,Main,3\nB2,Plate,Main,50\nC3,Bowl,Main,0\n');
  const env = { INVENTORY_CSV: 'stock.csv', RESTOCK_DB: 'restock.db', REPORT_DIR: 'reports' };
  let r = run(['check', '--dry-run'], env, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would send to console/);
  assert.match(r.stdout, /Mug/);
  assert.equal(fs.existsSync(path.join(dir, 'reports')), false);

  r = run(['check'], env, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /OUT OF STOCK[\s\S]*Bowl/);
  assert.ok(fs.existsSync(path.join(dir, 'reports', 'purchase-order.csv')));

  r = run(['status'], env, dir);
  assert.match(r.stdout, /C3 .*Bowl/);
  assert.doesNotMatch(r.stdout, /Plate/);

  r = run(['snooze', 'C3', '--days', '3'], env, dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Snoozed until .*: 1 item/);
});

test('no stores configured -> clear error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restock-empty-'));
  const r = run(['check'], { RESTOCK_DB: 'x.db', SHOPIFY_STORE: '', WC_URL: '', INVENTORY_CSV: '' }, dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No stores configured/);
});
