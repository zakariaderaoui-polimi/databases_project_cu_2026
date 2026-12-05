// A fingerprint of a whole database, history included: for every base table, the number of rows and an
// order-independent checksum over every column. System-versioned tables are read FOR SYSTEM_TIME ALL, so
// row_start/row_end of every historical row version are part of the checksum. Two databases with the same
// fingerprint hold the same current data AND the same system history, to the microsecond.
//
// Used to check that a dump/restore round trip (mariadb-dump --dump-history) loses nothing, and to show
// what a dump without --dump-history loses.
import { ident } from '../db/sql.js';

/** Tables of the current database with their versioning, period and partitioning metadata. */
export async function describeTables(conn) {
  return conn.query(`
    SELECT t.TABLE_NAME AS name, t.TABLE_TYPE = 'SYSTEM VERSIONED' AS versioned,
           (SELECT GROUP_CONCAT(p.PERIOD ORDER BY p.PERIOD) FROM information_schema.PERIODS p
             WHERE p.TABLE_SCHEMA = t.TABLE_SCHEMA AND p.TABLE_NAME = t.TABLE_NAME) AS periods,
           (SELECT COUNT(*) FROM information_schema.PARTITIONS x
             WHERE x.TABLE_SCHEMA = t.TABLE_SCHEMA AND x.TABLE_NAME = t.TABLE_NAME AND x.PARTITION_NAME IS NOT NULL) AS partitions,
           (SELECT MAX(x.PARTITION_METHOD) FROM information_schema.PARTITIONS x
             WHERE x.TABLE_SCHEMA = t.TABLE_SCHEMA AND x.TABLE_NAME = t.TABLE_NAME) AS partition_method
      FROM information_schema.TABLES t
     WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')
     ORDER BY t.TABLE_NAME`);
}

/** Columns of one table in ordinal order, including the generated row_start/row_end. */
async function columnsOf(conn, table) {
  const rows = await conn.query(`SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table]);
  return rows.map((r) => r.name);
}

/**
 * Fingerprint of one table: { rows, current, checksum }. `rows` counts every row version; `current` only
 * the rows visible without a temporal clause. The checksum is BIT_XOR of a 64-bit MD5 prefix per row, so it
 * does not depend on physical order (a restore may lay rows out differently).
 */
export async function fingerprintTable(conn, table, { versioned }) {
  const cols = await columnsOf(conn, table);
  // Every identifier passes ident(); NULLs are made explicit so that ('a', NULL) differs from ('a', '').
  // The checksum is returned as text: a 64-bit unsigned value does not fit a JavaScript number.
  const row = cols.map((c) => `COALESCE(HEX(${ident(c)}), '\\N')`).join(", '|', ");
  const from = `${ident(table)}${versioned ? ' FOR SYSTEM_TIME ALL' : ''}`;
  const [all] = await conn.query(`SELECT COUNT(*) AS n_rows,
      CAST(COALESCE(BIT_XOR(CAST(CONV(LEFT(MD5(CONCAT(${row})), 16), 16, 10) AS UNSIGNED)), 0) AS CHAR) AS checksum FROM ${from}`);
  const [cur] = await conn.query(`SELECT COUNT(*) AS n FROM ${ident(table)}`);
  return { rows: Number(all.n_rows), current: Number(cur.n), checksum: String(all.checksum) };
}

/** Fingerprint of every base table of the current database, keyed by table name. */
export async function fingerprintDatabase(conn) {
  const out = {};
  for (const t of await describeTables(conn)) {
    out[t.name] = {
      versioned: Boolean(t.versioned), periods: t.periods ?? null, partitions: Number(t.partitions),
      partitionMethod: t.partition_method ?? null, ...(await fingerprintTable(conn, t.name, { versioned: Boolean(t.versioned) })),
    };
  }
  return out;
}

/** Table-by-table differences between two fingerprints (empty array = identical). */
export function compareFingerprints(before, after) {
  const diffs = [];
  for (const name of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = before[name];
    const b = after[name];
    if (!a || !b) { diffs.push({ table: name, field: 'exists', before: Boolean(a), after: Boolean(b) }); continue; }
    for (const field of ['versioned', 'periods', 'partitionMethod', 'partitions', 'rows', 'current', 'checksum']) {
      if (a[field] !== b[field]) diffs.push({ table: name, field, before: a[field], after: b[field] });
    }
  }
  return diffs;
}
