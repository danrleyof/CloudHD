import test from 'node:test';
import assert from 'node:assert/strict';
import { alignChunkSize, planChunks } from '../../src/core/planner.js';
import { CHUNK_ALIGNMENT } from '../../src/core/config.js';
import { InsufficientSpaceError } from '../../src/core/errors.js';

const KiB = 1024;
const MiB = 1024 * KiB;

test('alignChunkSize respects the 256 KiB boundary', () => {
  assert.equal(alignChunkSize(0), CHUNK_ALIGNMENT);
  assert.equal(alignChunkSize(300 * KiB), CHUNK_ALIGNMENT);
  assert.equal(alignChunkSize(512 * KiB), 512 * KiB);
  assert.equal(alignChunkSize(MiB), MiB);
});

test('an empty file produces an empty plan', () => {
  const plan = planChunks(0, [{ id: 'a', freeBytes: 10 * MiB }], MiB, 0);
  assert.deepEqual(plan.chunks, []);
  assert.deepEqual(plan.perAccount, {});
  assert.equal(plan.totalBytes, 0);
});

test('chunks are sequential, aligned and cover the file', () => {
  const plan = planChunks(
    9 * MiB,
    [
      { id: 'a', freeBytes: 100 * MiB },
      { id: 'b', freeBytes: 100 * MiB },
    ],
    8 * MiB,
    1 * MiB,
  );
  assert.equal(plan.chunks.length, 2);
  assert.equal(plan.chunks[0]?.offset, 0);
  assert.equal(plan.chunks[0]?.size, 8 * MiB);
  assert.equal(plan.chunks[1]?.offset, 8 * MiB);
  assert.equal(plan.chunks[1]?.size, 1 * MiB);
  const total = plan.chunks.reduce((sum, chunk) => sum + chunk.size, 0);
  assert.equal(total, 9 * MiB);
  for (const chunk of plan.chunks) {
    assert.equal(chunk.size % CHUNK_ALIGNMENT, 0);
  }
});

test('a chunk larger than every account is split across them', () => {
  const plan = planChunks(
    3 * MiB,
    [
      { id: 'a', freeBytes: 2 * MiB },
      { id: 'b', freeBytes: 2 * MiB },
    ],
    4 * MiB,
    0,
  );
  assert.equal(plan.chunks.length, 2);
  assert.deepEqual(
    plan.chunks.map((chunk) => chunk.size),
    [2 * MiB, 1 * MiB],
  );
  assert.deepEqual(plan.perAccount, { a: 2 * MiB, b: 1 * MiB });
});

test('the safety margin is never planned', () => {
  assert.throws(
    () => planChunks(2 * MiB, [{ id: 'a', freeBytes: 10 * MiB }], MiB, 9 * MiB),
    InsufficientSpaceError,
  );
});

test('the planner rejects files larger than total free space', () => {
  assert.throws(
    () =>
      planChunks(
        5 * MiB,
        [
          { id: 'a', freeBytes: 2 * MiB },
          { id: 'b', freeBytes: 2 * MiB },
        ],
        MiB,
        0,
      ),
    InsufficientSpaceError,
  );
});

test('accounts without usable space are ignored', () => {
  const plan = planChunks(
    2 * MiB,
    [
      { id: 'empty', freeBytes: 0 },
      { id: 'full', freeBytes: 1 * MiB },
      { id: 'ok', freeBytes: 10 * MiB },
    ],
    MiB,
    MiB,
  );
  assert.equal(plan.chunks.length, 2);
  assert.ok(plan.chunks.every((chunk) => chunk.accountId === 'ok'));
});
