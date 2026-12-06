import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  collectLaneInputFiles,
  computeProofInputHash,
  verifyProofAttestation,
  writeProofAttestation,
} from '../../scripts/ci/proof-input-hash.mjs';

const ALL_LANES = [
  'verify-vectors-core',
  'verify-trezor-emulator',
  'verify-ledger-emulator',
  'verify-jade-emulator',
  'wallet-safety-mutation-binding',
  'wallet-safety-mutation-fee',
  'critical-mutation-shard-1',
  'critical-mutation-shard-2',
  'critical-mutation-shard-3',
  'critical-mutation-shard-4',
];

test('every supported proof lane computes a deterministic 64-char sha256 input closure', () => {
  for (const lane of ALL_LANES) {
    const first = computeProofInputHash(lane);
    const second = computeProofInputHash(lane);
    assert.match(first.inputHash, /^[0-9a-f]{64}$/, `${lane} hash must be 64-char hex`);
    assert.equal(first.inputHash, second.inputHash, `${lane} hash must be deterministic`);
    assert.ok(first.fileCount > 50, `${lane} must cover its real input closure (got ${first.fileCount})`);
  }
});

test('emulator and vector lanes cover critical manifests, lockfile, and proof-input-hash itself', () => {
  for (const lane of [
    'verify-vectors-core',
    'verify-trezor-emulator',
    'verify-ledger-emulator',
    'verify-jade-emulator',
  ]) {
    const files = new Set(collectLaneInputFiles(lane));
    assert.ok(files.has('.nvmrc'), `${lane} must hash .nvmrc`);
    assert.ok(files.has('package-lock.json'), `${lane} must hash package-lock.json`);
    assert.ok(files.has('.github/workflows/verify-vectors.yml'), `${lane} must hash verify-vectors.yml`);
    assert.ok(files.has('scripts/ci/proof-input-hash.mjs'), `${lane} must hash proof-input-hash.mjs`);
  }
});

test('critical mutation shard closures include mutated files, test files, and transitive imports', () => {
  const shard1 = new Set(collectLaneInputFiles('critical-mutation-shard-1'));
  assert.ok(shard1.has('server/src/services/bitcoin/psbtValidation.ts'));
  assert.ok(shard1.has('server/src/middleware/auth.ts'));
  assert.ok(shard1.has('server/tests/unit/middleware/auth.test.ts'));
  assert.ok(shard1.has('.github/mutation-baseline.json'));

  const shard3 = new Set(collectLaneInputFiles('critical-mutation-shard-3'));
  assert.ok(shard3.has('server/src/api/transactions/broadcasting.ts'));
  assert.ok(shard3.has('server/src/middleware/auth.ts'), 'shard 3 closure must include imported auth.ts');
});

test('rejects unknown lanes fail-closed', () => {
  assert.throws(() => computeProofInputHash('nonexistent-lane'), /unsupported proof lane/);
});

test('writeProofAttestation and verifyProofAttestation enforce exact lane, schema, and inputHash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-attestation-test-'));
  try {
    const filePath = join(dir, 'attest.json');
    const validHash = 'a'.repeat(64);
    writeProofAttestation({
      lane: 'verify-trezor-emulator',
      inputHash: validHash,
      filePath,
      commitSha: '1234567890abcdef',
      runId: '42',
    });

    const ok = verifyProofAttestation({
      lane: 'verify-trezor-emulator',
      inputHash: validHash,
      filePath,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.attestation.commitSha, '1234567890abcdef');

    // Wrong hash fails closed.
    assert.equal(
      verifyProofAttestation({
        lane: 'verify-trezor-emulator',
        inputHash: 'b'.repeat(64),
        filePath,
      }).ok,
      false,
    );

    // Wrong lane fails closed.
    assert.equal(
      verifyProofAttestation({
        lane: 'verify-ledger-emulator',
        inputHash: validHash,
        filePath,
      }).ok,
      false,
    );

    // Corrupt JSON fails closed.
    writeFileSync(filePath, '{not-json', 'utf8');
    assert.equal(
      verifyProofAttestation({
        lane: 'verify-trezor-emulator',
        inputHash: validHash,
        filePath,
      }).ok,
      false,
    );

    // Missing file fails closed.
    assert.equal(
      verifyProofAttestation({
        lane: 'verify-trezor-emulator',
        inputHash: validHash,
        filePath: join(dir, 'absent.json'),
      }).ok,
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
