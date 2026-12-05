// Pure parts of the snapshot tooling: fingerprint comparison, the history summary and the docker argv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareFingerprints } from '../../src/snapshot/fingerprint.js';
import { composeExecArgs } from '../../src/snapshot/dump.js';
import { historySummary, manifestPath } from '../../scripts/snapshot.js';

const table = (over = {}) => ({ versioned: true, periods: 'SYSTEM_TIME', partitions: 0, partitionMethod: null, rows: 5, current: 3, checksum: '42', ...over });

test('compareFingerprints: identical, changed field, missing table', () => {
  assert.deepEqual(compareFingerprints({ a: table() }, { a: table() }), []);
  assert.deepEqual(compareFingerprints({ a: table() }, { a: table({ rows: 3, checksum: '7' }) }), [
    { table: 'a', field: 'rows', before: 5, after: 3 },
    { table: 'a', field: 'checksum', before: '42', after: '7' },
  ]);
  assert.deepEqual(compareFingerprints({ a: table() }, { a: table(), b: table() }), [{ table: 'b', field: 'exists', before: false, after: true }]);
  assert.deepEqual(compareFingerprints({ a: table({ partitions: 7 }) }, { a: table({ partitions: 6 }) }),
    [{ table: 'a', field: 'partitions', before: 7, after: 6 }]);
});

test('historySummary: counts only system-versioned tables', () => {
  const fp = { h: table(), p: table({ rows: 10, current: 4 }), plain: table({ versioned: false, rows: 100, current: 100 }) };
  assert.deepEqual(historySummary(fp), { versionedTables: ['h', 'p'], rowVersions: 15, historyRows: 8 });
});

test('composeExecArgs: password via environment only, user name validated', () => {
  const argv = composeExecArgs('mariadb-dump', ['--dump-history', 'db'], { user: 'wtm_app' });
  assert.deepEqual(argv, ['compose', 'exec', '-T', '-e', 'MYSQL_PWD', 'db', 'mariadb-dump', '-u', 'wtm_app', '--dump-history', 'db']);
  assert.throws(() => composeExecArgs('mariadb', [], { user: "x'; DROP" }), /must match/);
});

test('manifestPath: the JSON manifest sits next to the dump', () => {
  assert.equal(manifestPath('/a/demo.sql.gz'), '/a/demo.json');
  assert.equal(manifestPath('/a/demo.sql'), '/a/demo.json');
});
