#!/usr/bin/env node
// npm run snapshot -- --create [--database=name] [--file=data/snapshot/demo.sql.gz]
// npm run snapshot -- --load   [--database=name] [--file=…] [--replace]
//
// A pinned, offline copy of the demo dataset, made with `mariadb-dump --dump-history`: the current rows
// AND every historical row version of the system-versioned tables, with their original row_start/row_end.
//
//   --create  dumps the database to data/snapshot/demo.sql.gz and records its fingerprint (row counts and
//             checksums of every table, FOR SYSTEM_TIME ALL) in data/snapshot/demo.json.
//   --load    restores the dump and recomputes the fingerprint: the command fails unless every table, history
//             included, is identical to the one that was dumped. Refuses to overwrite a database that already
//             holds revisions unless --replace is given.
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT_DIR } from '../src/config/index.js';
import { createConnection } from '../src/db/pool.js';
import { createLogger } from '../src/lib/logger.js';
import { isMain, parseArgs } from '../src/lib/cli.js';
import { dumpDatabase, restoreDatabase } from '../src/snapshot/dump.js';
import { compareFingerprints, fingerprintDatabase } from '../src/snapshot/fingerprint.js';
import { dropAllTables } from './db-reset.js';

const log = createLogger('snapshot');
export const DEFAULT_FILE = path.join(ROOT_DIR, 'data', 'snapshot', 'demo.sql.gz');
export const manifestPath = (file) => file.replace(/\.sql(\.gz)?$/, '.json');

async function withConnection(database, fn) {
  const conn = await createConnection({ database });
  try { return await fn(conn); } finally { await conn.end(); }
}

/** Summary line for the logs: how much history the fingerprint covers. */
export function historySummary(fp) {
  const versioned = Object.entries(fp).filter(([, t]) => t.versioned);
  const rows = versioned.reduce((n, [, t]) => n + t.rows, 0);
  const history = versioned.reduce((n, [, t]) => n + t.rows - t.current, 0);
  return { versionedTables: versioned.map(([name]) => name), rowVersions: rows, historyRows: history };
}

export async function createSnapshot({ database = config.db.database, file = DEFAULT_FILE } = {}) {
  const { fingerprint, info } = await withConnection(database, async (conn) => {
    const [r] = await conn.query(`SELECT VERSION() AS version,
        (SELECT COUNT(DISTINCT article_id) FROM revisions) AS articles, (SELECT COUNT(*) FROM revisions) AS revisions`);
    if (!r.revisions) throw new Error(`"${database}" holds no revisions: run npm run demo first`);
    const titles = (await conn.query(`SELECT a.canonical_title AS t FROM articles a
        WHERE a.article_id IN (SELECT DISTINCT article_id FROM revisions) ORDER BY a.canonical_title`)).map((x) => x.t);
    return { fingerprint: await fingerprintDatabase(conn), info: { ...r, titles } };
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { bytes } = await dumpDatabase({ database, file, history: true });
  const manifest = {
    $comment: 'Written by `npm run snapshot -- --create`. `--load` restores the dump and fails unless the restored database has exactly this fingerprint.',
    dump: path.basename(file), dumpBytes: bytes,
    command: 'mariadb-dump --dump-history --single-transaction --skip-dump-date --hex-blob <database> | gzip',
    mariadb: info.version, articles: info.titles, revisions: info.revisions,
    history: historySummary(fingerprint), fingerprint,
  };
  fs.writeFileSync(manifestPath(file), JSON.stringify(manifest, null, 2) + '\n');
  log.info('snapshot written', { file: path.relative(ROOT_DIR, file), bytes, ...manifest.history });
  return manifest;
}

export async function loadSnapshot({ database = config.db.database, file = DEFAULT_FILE, replace = false } = {}) {
  if (!fs.existsSync(file)) throw new Error(`no snapshot at ${path.relative(ROOT_DIR, file)}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath(file), 'utf8'));
  const existing = await withConnection(database, async (conn) => {
    const [t] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'revisions'");
    return t.n ? Number((await conn.query('SELECT COUNT(*) AS n FROM revisions'))[0].n) : 0;
  });
  if (existing && !replace) {
    const err = new Error(`"${database}" already holds ${existing} revisions; re-run with --replace to drop them (and their history) and load the snapshot`);
    err.code = 'NOT_EMPTY';
    throw err;
  }
  // A restore that fails half-way leaves a partial database (tables created, history missing),
  // so start from an empty one and verify the result instead of trusting the exit code alone.
  await dropAllTables(database);
  await restoreDatabase({ database, file });
  const fingerprint = await withConnection(database, fingerprintDatabase);
  const diffs = compareFingerprints(manifest.fingerprint, fingerprint);
  if (diffs.length) {
    const err = new Error(`restored database differs from the snapshot: ${JSON.stringify(diffs)}`);
    err.diffs = diffs;
    throw err;
  }
  const summary = historySummary(fingerprint);
  log.info('snapshot loaded; every table identical to the dumped one, system history included', { database, ...summary });
  return { manifest, fingerprint, summary };
}

if (isMain(import.meta.url)) {
  const args = parseArgs();
  const opts = { database: args.database ? String(args.database) : undefined, file: args.file ? path.resolve(String(args.file)) : undefined };
  const task = args.create ? createSnapshot(opts) : args.load ? loadSnapshot({ ...opts, replace: Boolean(args.replace) }) : null;
  if (!task) {
    console.error('usage: npm run snapshot -- --create | --load [--replace] [--database=name] [--file=path]');
    process.exit(2);
  }
  task.catch((err) => {
    if (err.code === 'NOT_EMPTY') { log.warn(err.message); process.exit(3); }
    log.error(err.message);
    process.exit(1);
  });
}
