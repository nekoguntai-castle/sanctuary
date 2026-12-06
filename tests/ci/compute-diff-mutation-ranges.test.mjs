import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeDiffMutationRanges,
  extractChangedLineRanges,
  mergeRanges,
} from '../../scripts/ci/compute-diff-mutation-ranges.mjs';

test('mergeRanges coalesces overlapping and adjacent line ranges', () => {
  assert.deepEqual(mergeRanges([[10, 20], [18, 25], [26, 30], [40, 45]]), [
    [10, 30],
    [40, 45],
  ]);
  assert.deepEqual(mergeRanges([]), []);
});

test('extractChangedLineRanges parses unified-0 hunks with clamped context and deletion boundaries', () => {
  const diff = [
    '@@ -10,0 +12,3 @@',
    '+const a = 1;',
    '+const b = 2;',
    '+const c = 3;',
    '@@ -40,2 +43,0 @@',
    '-const old1 = 1;',
    '-const old2 = 2;',
  ].join('\n');
  assert.deepEqual(extractChangedLineRanges(diff, 50, 5), [
    [7, 19],
    [38, 49],
  ]);
  assert.deepEqual(extractChangedLineRanges('@@ -1,1 +1,1 @@', 5, 5), [[1, 5]]);
});

test('computeDiffMutationRanges narrows PR edits inside a shard-owned file and ignores docs/frontend edits', () => {
  const patterns = computeDiffMutationRanges({
    eventName: 'pull_request',
    shardId: 3,
    changedStatusLines: [
      'M\tdocs/README.md',
      'M\tsrc/components/Dashboard/Dashboard.tsx',
      'M\tserver/src/api/transactions/broadcasting.ts',
    ],
    getFileDiff: (file) =>
      file === 'server/src/api/transactions/broadcasting.ts' ? '@@ -20,1 +20,2 @@\n+x\n+y\n' : '',
    contextLines: 5,
  });
  assert.deepEqual(patterns, ['src/api/transactions/broadcasting.ts:15-26']);
});

test('computeDiffMutationRanges fails closed on non-pull_request events', () => {
  for (const eventName of ['push', 'merge_group', 'schedule', 'workflow_dispatch', '']) {
    const result = computeDiffMutationRanges({
      eventName,
      shardId: 3,
      changedStatusLines: ['M\tserver/src/api/transactions/broadcasting.ts'],
      getFileDiff: () => '@@ -20,1 +20,2 @@\n+x\n',
    });
    assert.equal(result, null, `event=${eventName || '(empty)'} must fail closed`);
  }
});

test('computeDiffMutationRanges fails closed when any test, helper, shared, or config file also changed', () => {
  for (const extra of [
    'M\tserver/tests/unit/api/transactionsSigningIntentBroadcast.test.ts',
    'M\tserver/src/utils/errors.ts',
    'M\tshared/constants/walletPolicy.ts',
    'M\tpackage-lock.json',
    'M\t.github/mutation-baseline.json',
  ]) {
    const result = computeDiffMutationRanges({
      eventName: 'pull_request',
      shardId: 3,
      changedStatusLines: ['M\tserver/src/api/transactions/broadcasting.ts', extra],
      getFileDiff: () => '@@ -20,1 +20,2 @@\n+x\n',
    });
    assert.equal(result, null, `${extra} must fail closed to full shard`);
  }
});

test('computeDiffMutationRanges fails closed on file deletion or addition', () => {
  for (const status of ['D', 'A', 'R100']) {
    const result = computeDiffMutationRanges({
      eventName: 'pull_request',
      shardId: 3,
      changedStatusLines: [`${status}\tserver/src/api/transactions/broadcasting.ts`],
      getFileDiff: () => '@@ -1,1 +1,1 @@\n',
    });
    assert.equal(result, null, `status=${status} must fail closed`);
  }
});
