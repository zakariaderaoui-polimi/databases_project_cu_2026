// Benchmark measurement primitives: the workload must be reproducible (same seed, same queries) and the
// latency statistics must use a well-defined percentile (nearest rank), since the README quotes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prng, percentile, summarize } from '../../src/benchmark/measure.js';

test('prng: deterministic per seed, different across seeds, uniform in [0, 1)', () => {
  const a = prng(42);
  const b = prng(42);
  const seqA = Array.from({ length: 1000 }, a);
  assert.deepEqual(seqA, Array.from({ length: 1000 }, b), 'same seed, same sequence');
  assert.notDeepEqual(seqA.slice(0, 10), Array.from({ length: 10 }, prng(43)), 'another seed, another sequence');
  assert.ok(seqA.every((x) => x >= 0 && x < 1));
  const mean = seqA.reduce((x, y) => x + y, 0) / seqA.length;
  assert.ok(Math.abs(mean - 0.5) < 0.05, `mean ${mean} close to 0.5`);
  const deciles = new Array(10).fill(0);
  for (const x of seqA) deciles[Math.floor(x * 10)]++;
  assert.ok(deciles.every((n) => n > 60 && n < 140), `deciles roughly even: ${deciles}`);
});

test('percentile: nearest-rank definition, clamped, null on empty input', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(s, 50), 5);
  assert.equal(percentile(s, 95), 10);
  assert.equal(percentile(s, 10), 1);
  assert.equal(percentile(s, 0), 1, 'p0 is the minimum');
  assert.equal(percentile(s, 100), 10, 'p100 is the maximum');
  assert.equal(percentile([7], 99), 7);
  assert.equal(percentile([], 50), null);
});

test('summarize: sorts a copy, rounds to microseconds, handles empty input', () => {
  const input = [3.0004, 1, 2, 10, 4];
  const s = summarize(input);
  assert.deepEqual(input, [3.0004, 1, 2, 10, 4], 'input is not mutated');
  assert.deepEqual(s, { n: 5, min: 1, median: 3, p95: 10, p99: 10, max: 10, mean: 4 });
  assert.deepEqual(summarize([]), { n: 0, min: null, median: null, p95: null, p99: null, max: null, mean: 0 });
});
