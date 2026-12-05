// The benchmark harness (npm run benchmark) on the fixture dataset, at a tiny scale: every suite runs
// end to end against real MariaDB, the invariants the README relies on hold (all lookup strategies agree,
// partitioned and unpartitioned tables give the same answers, retention removes exactly the old history),
// and the JSON and Markdown outputs are written where --out-dir says, never into benchmarks/.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetTestDatabase, testPool, loadFixture, TEST_DB } from '../helpers/db.js';
import { replayMirror } from '../../src/ingestion/replay.js';
import { main as runBenchmark } from '../../scripts/benchmark.js';
import { LOOKUP_STRATEGIES, PARTITION_LAYOUTS } from '../../src/benchmark/suites.js';

let outDir;
let run;
let md;

before(async () => {
  await resetTestDatabase();
  const pool = testPool();
  try {
    await loadFixture(pool);
    const conn = await pool.getConnection();
    try { await replayMirror(conn); } finally { conn.release(); }
  } finally {
    await pool.end();
  }
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-bench-'));
  run = await runBenchmark({ database: TEST_DB, 'out-dir': outDir, queries: 60, reps: 1, scale: 2,
    'point-queries': 20, 'scan-queries': 2, 'inline-articles': 2 });
  md = fs.readFileSync(run.reportPath, 'utf8');
});
after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

test('benchmark: writes raw JSON and a Markdown report under --out-dir only', () => {
  assert.ok(run.jsonPath.startsWith(outDir) && run.reportPath.startsWith(outDir));
  const json = JSON.parse(fs.readFileSync(run.jsonPath, 'utf8'));
  assert.deepEqual(Object.keys(json.suites).sort(), ['lookup', 'partition', 'storage']);
  assert.match(json.environment.mariadb.version, /MariaDB/);
  assert.ok(json.environment.dataset.revisions > 0);
  const reports = fs.readdirSync(path.join(outDir, 'reports'));
  assert.equal(reports.length, 2, 'one timestamped report plus latest.md');
  assert.ok(reports.includes('latest.md'));
});

test('benchmark lookup suite: every strategy returns the production answer', () => {
  const { lookup } = run.out.suites;
  assert.equal(lookup.queries, 60);
  for (const s of LOOKUP_STRATEGIES) {
    const r = lookup.results.find((x) => x.key === s.key);
    assert.ok(r, `strategy ${s.key} ran`);
    assert.equal(r.disagreementsWithProduction, 0, `${s.key} agrees with the production query`);
    assert.equal(r.executions, 60);
    assert.ok(r.latency.median >= 0 && r.latency.p95 >= r.latency.median);
    assert.ok(r.plan.explain.length > 0, 'EXPLAIN captured');
    assert.ok(r.plan.analyze.tables.length > 0, 'ANALYZE FORMAT=JSON parsed');
  }
  const bitemporal = lookup.results.find((x) => x.key === 'bitemporal_known_at_checkpoint1');
  assert.ok(bitemporal, 'the bitemporal variant runs when a sync checkpoint exists');
  assert.equal(typeof bitemporal.differsFromToday, 'number');
});

test('benchmark partition suite: identical answers on every layout, pruning visible in EXPLAIN', () => {
  const { partition } = run.out.suites;
  assert.equal(partition.derived, true);
  const totals = partition.tables.map((t) => t.info.rows_total);
  assert.ok(totals[0] > 0);
  assert.deepEqual(totals, totals.map(() => totals[0]), 'the three layouts hold the same rows');
  assert.deepEqual(partition.tables.map((t) => t.info.partitions), [0, 8, 64]);
  for (const q of partition.results) {
    assert.equal(q.perTable.length, PARTITION_LAYOUTS.length);
    for (const r of q.perTable) assert.ok(r.sameAnswersAsUnpartitioned, `${q.key} on ${r.table}`);
  }
  const current = partition.results.find((q) => q.key === 'current_scan').perTable.find((r) => r.table === 'bench_stress_year');
  assert.equal(current.plan.explain[0].partitions, 'pn', 'a current-state query reads only the current partition');
});

test('benchmark partition suite: the three retention methods remove the same history', () => {
  const removed = run.out.suites.partition.maintenance.map((m) => m.rows_removed);
  assert.equal(removed.length, 3);
  assert.ok(removed[0] > 0, 'the fixture has history older than 2023-01-01');
  // DROP PARTITION p0, p1 drops whole years (2021, 2022): exactly the rows DELETE HISTORY removes before 2023.
  assert.deepEqual(removed, [removed[0], removed[0], removed[0]]);
});

test('benchmark storage suite: real tables measured and the inline-text experiment ran', async () => {
  const { storage } = run.out.suites;
  const ah = storage.tables.find((t) => t.table === 'article_history');
  assert.equal(ah.versioned, true);
  assert.equal(ah.rows_total, ah.rows_current + ah.rows_history);
  assert.equal(storage.tables.find((t) => t.table === 'revisions').versioned, false);
  assert.ok(storage.mirrorPartitions.length > 1, 'page_mirror is partitioned by SYSTEM_TIME');
  const x = storage.inlineExperiment;
  assert.ok(x.revisionsReplayed > 0 && x.rawTextBytes > 0);
  assert.deepEqual(x.tables.map((t) => t.table), ['bench_inline_plain', 'bench_inline_compressed']);
  // One row version per distinct (article, second): a second UPDATE within the same system timestamp
  // overwrites the row instead of adding history (same-second shadowing, docs/mariadb-13-findings.md).
  const pool = testPool();
  try {
    const ids = x.articles.map((a) => a.article_id);
    const [{ n }] = await pool.query(`SELECT COUNT(DISTINCT article_id, rev_timestamp) AS n FROM revisions
      WHERE article_id IN (${ids.map(() => '?').join(',')})`, ids);
    assert.ok(n < x.revisionsReplayed, 'the fixture contains same-second revisions among the replayed ones');
    for (const t of x.tables) assert.equal(t.rows_total, n, `${t.table}: one row version per distinct second`);
  } finally {
    await pool.end();
  }
});

test('benchmark: scratch tables are dropped unless --keep-tables', async () => {
  const pool = testPool();
  try {
    const rows = await pool.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'bench\\_%'");
    assert.deepEqual(rows, []);
  } finally {
    await pool.end();
  }
});

test('benchmark report: every suite has its section and no value is missing', () => {
  for (const heading of ['## Environment', '## 1. "Which revision was live at T?"', '## 2. Partitioning by SYSTEM_TIME',
    '### Retention: removing history older than 2023-01-01', '## 3. Storage and growth', '### Measured: full text inside the system-versioned row']) {
    assert.ok(md.includes(heading), `report contains ${heading}`);
  }
  assert.doesNotMatch(md, /undefined|NaN/);
});
