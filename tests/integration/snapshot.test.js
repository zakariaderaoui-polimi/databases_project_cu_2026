// mariadb-dump --dump-history on real MariaDB 13.0.2 (client tools of the same image, via docker compose):
// a dump/restore round trip keeps every historical row version to the microsecond, a dump without
// --dump-history silently loses the history and re-stamps the current rows, transaction-precise history
// cannot be dumped at all, and the committed demo snapshot restores to exactly its recorded fingerprint.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../../src/config/index.js';
import { createConnection } from '../../src/db/pool.js';
import { resetTestDatabase, testPool, loadFixture, TEST_DB } from '../helpers/db.js';
import { replayMirror } from '../../src/ingestion/replay.js';
import { dumpDatabase, restoreDatabase } from '../../src/snapshot/dump.js';
import { compareFingerprints, fingerprintDatabase } from '../../src/snapshot/fingerprint.js';
import { dropAllTables } from '../../scripts/db-reset.js';
import { DEFAULT_FILE, loadSnapshot, manifestPath } from '../../scripts/snapshot.js';

const VERSIONED = ['article_history', 'article_sync_state', 'articles', 'page_mirror'];
let dir;
let original;

const fingerprint = async () => {
  const conn = await createConnection({ database: TEST_DB });
  try { return await fingerprintDatabase(conn); } finally { await conn.end(); }
};
const roundTrip = async (opts) => {
  const file = path.join(dir, `${opts.history ? 'history' : 'plain'}.sql.gz`);
  await dumpDatabase({ database: TEST_DB, file, ...opts });
  await dropAllTables(TEST_DB);
  const restoreStarted = new Date();
  await restoreDatabase({ database: TEST_DB, file });
  return { file, restoreStarted, after: await fingerprint() };
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-snapshot-'));
  await resetTestDatabase();
  const pool = testPool();
  try {
    await loadFixture(pool);
    const conn = await pool.getConnection();
    try { await replayMirror(conn); } finally { conn.release(); }
  } finally {
    await pool.end();
  }
  original = await fingerprint();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('fingerprint: covers the four system-versioned tables, history included', () => {
  assert.deepEqual(Object.entries(original).filter(([, t]) => t.versioned).map(([n]) => n).sort(), VERSIONED);
  for (const name of VERSIONED) assert.ok(original[name].rows > original[name].current || name === 'articles', `${name} has history rows`);
  assert.equal(original.article_history.periods, 'SYSTEM_TIME,valid_period', 'both periods of the bitemporal table');
  assert.equal(original.page_mirror.partitionMethod, 'SYSTEM_TIME');
});

test('--dump-history round trip: every row version, period and partition comes back identical', async () => {
  const { file, after: restored } = await roundTrip({ history: true });
  assert.deepEqual(compareFingerprints(original, restored), []);
  assert.equal(restored.page_mirror.partitions, original.page_mirror.partitions, 'same SYSTEM_TIME partitions');
  // The dump re-inserts history with system_versioning_insert_history (MariaDB >= 10.11).
  const sql = (await import('node:zlib')).gunzipSync(fs.readFileSync(file)).toString();
  assert.match(sql, /SET .*system_versioning_insert_history=1/);
  assert.match(sql, /PARTITION BY SYSTEM_TIME INTERVAL 1 YEAR/);
  assert.match(sql, /WITHOUT OVERLAPS/);
});

test('a dump WITHOUT --dump-history loses the history and re-stamps the current rows with the restore time', async () => {
  const { restoreStarted, after: restored } = await roundTrip({ history: false });
  const diffs = compareFingerprints(original, restored);
  for (const name of VERSIONED) {
    assert.equal(restored[name].current, original[name].current, `${name}: current rows survive`);
    assert.equal(restored[name].rows, restored[name].current, `${name}: no history left`);
    assert.ok(diffs.some((d) => d.table === name && d.field === 'checksum'), `${name}: content differs (row_start rewritten)`);
  }
  for (const t of ['domains', 'revisions', 'revision_texts', 'content_chunks']) {
    assert.ok(!diffs.some((d) => d.table === t), `${t} (not versioned) is unaffected`);
  }
  const conn = await createConnection({ database: TEST_DB });
  try {
    const [r] = await conn.query('SELECT MIN(row_start) AS first FROM page_mirror');
    assert.ok(new Date(`${r.first}Z`) >= new Date(restoreStarted.getTime() - 2000),
      `page_mirror rows now start at the restore (${r.first}), not at their Wikipedia time`);
  } finally {
    await conn.end();
  }
});

test('mariadb-dump refuses --dump-history for a transaction-precise table', async () => {
  await resetTestDatabase();
  const conn = await createConnection({ database: TEST_DB });
  try {
    await conn.query(`CREATE TABLE snapshot_trx (id INT PRIMARY KEY, v INT,
      trx_start BIGINT UNSIGNED GENERATED ALWAYS AS ROW START, trx_end BIGINT UNSIGNED GENERATED ALWAYS AS ROW END,
      PERIOD FOR SYSTEM_TIME (trx_start, trx_end)) ENGINE=InnoDB WITH SYSTEM VERSIONING`);
    await conn.query('INSERT INTO snapshot_trx (id, v) VALUES (1, 1)');
    await conn.query('UPDATE snapshot_trx SET v = 2 WHERE id = 1');
    await assert.rejects(dumpDatabase({ database: TEST_DB, file: path.join(dir, 'trx.sql.gz') }),
      /Cannot use --dump-history for table `snapshot_trx` with transaction-precise history/);
    assert.ok(!fs.existsSync(path.join(dir, 'trx.sql.gz')), 'no partial file is left behind');
  } finally {
    await conn.query('DROP TABLE IF EXISTS snapshot_trx');
    await conn.end();
  }
});

test('the committed demo snapshot restores to exactly its recorded fingerprint', async () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath(DEFAULT_FILE), 'utf8'));
  assert.deepEqual(manifest.articles, [...config.snapshot.articles].sort(), 'the snapshot holds the demo set plus the README examples');
  assert.match(manifest.mariadb, /^13\.0\.2-MariaDB/);
  const { summary } = await loadSnapshot({ database: TEST_DB, replace: true });
  assert.deepEqual(summary, manifest.history);
  assert.ok(summary.historyRows > 0);
  await assert.rejects(loadSnapshot({ database: TEST_DB }), (e) => e.code === 'NOT_EMPTY', 'never overwrites data without --replace');
});
