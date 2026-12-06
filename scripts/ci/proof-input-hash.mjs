#!/usr/bin/env node
/**
 * Cryptographic input-closure hasher & attestation verifier for deterministic
 * CI proof lanes (verify-vectors, hardware emulators, critical mutation shards).
 *
 * Fail-closed design:
 *  - Every file in a lane's input closure is resolved, sorted deterministically,
 *    and hashed by exact bytes (path + NUL + sha256(content)).
 *  - Missing manifests or unreadable inputs throw instead of producing a
 *    partial digest.
 *  - Attestations are verified against exact `schemaVersion`, `lane`, and
 *    64-char hex `inputHash` before any workflow step may short-circuit.
 */

import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractImportSpecifiers,
  resolveMutateFiles,
} from './classify-critical-mutation-shards.mjs';
import { resolveShard } from '../../server/scripts/mutation/shards.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'];

const VERIFY_VECTORS_EXTRA_FILES = [
  '.nvmrc',
  'package-lock.json',
  '.github/workflows/verify-vectors.yml',
  'config/wallet-safety-critical-paths.json',
  'config/address-key-corpus-sources.json',
  'config/jade-protocol-harness.json',
  'config/hardware-wallet-implementation-inventory.json',
  'config/signing-dependency-scope.json',
  'shared/constants/walletPolicy.ts',
  'scripts/ci/proof-input-hash.mjs',
];

const VERIFY_VECTORS_EXTRA_GLOBS = [
  'scripts/verify-addresses/**/*',
  'scripts/verify-psbt/**/*',
];

const VERIFY_VECTORS_EXCLUDED_SEGMENTS = [
  '/node_modules/',
  'scripts/verify-addresses/output/',
];

const MUTATION_SHARD_COMMON_FILES = [
  '.nvmrc',
  'package-lock.json',
  '.github/mutation-baseline.json',
  'server/vitest.config.ts',
  'server/stryker.critical.config.mjs',
  'server/tests/setup.ts',
  'scripts/ci/proof-input-hash.mjs',
];

const MUTATION_SHARD_COMMON_GLOBS = [
  'server/scripts/mutation/**/*',
  'shared/**/*.ts',
];

function fail(message) {
  throw new Error(`proof-input-hash: ${message}`);
}

function normalizePosix(relPath) {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isRegularFile(root, relPath) {
  const abs = resolve(root, relPath);
  return existsSync(abs) && statSync(abs).isFile();
}

function addResolvedPatterns(root, patterns, outSet, excludedSegments = []) {
  for (const rawPattern of patterns) {
    const pattern = normalizePosix(rawPattern);
    if (!pattern || pattern.startsWith('!')) continue;
    const matches = globSync(pattern, { cwd: root }).map(normalizePosix);
    if (matches.length === 0) {
      fail(`pattern resolved to zero files: ${pattern}`);
    }
    for (const match of matches) {
      if (excludedSegments.some((segment) => match.includes(segment))) continue;
      if (isRegularFile(root, match)) {
        outSet.add(match);
      }
    }
  }
}

function addRequiredFiles(root, files, outSet) {
  for (const rawFile of files) {
    const rel = normalizePosix(rawFile);
    if (!isRegularFile(root, rel)) {
      fail(`required input file missing: ${rel}`);
    }
    outSet.add(rel);
  }
}

function collectVerifyVectorsCoreFiles(root) {
  const manifestPath = resolve(root, 'config/wallet-safety-critical-paths.json');
  if (!existsSync(manifestPath)) fail('missing config/wallet-safety-critical-paths.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.paths) || manifest.paths.length === 0) {
    fail('config/wallet-safety-critical-paths.json has no paths');
  }

  const files = new Set();
  addRequiredFiles(root, VERIFY_VECTORS_EXTRA_FILES, files);
  addResolvedPatterns(root, manifest.paths, files, ['/node_modules/']);
  addResolvedPatterns(root, VERIFY_VECTORS_EXTRA_GLOBS, files, VERIFY_VECTORS_EXCLUDED_SEGMENTS);
  return [...files].sort();
}

function collectEmulatorFiles(root, vendor) {
  const inventoryPath = resolve(root, 'config/hardware-emulator-source-inventory.json');
  if (!existsSync(inventoryPath)) fail('missing config/hardware-emulator-source-inventory.json');
  const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
  const vendorEntry = inventory?.vendors?.[vendor];
  if (!vendorEntry) fail(`unknown emulator vendor: ${vendor}`);

  const files = new Set();
  addRequiredFiles(root, inventory.common?.files ?? [], files);
  addResolvedPatterns(root, inventory.common?.patterns ?? [], files, ['/node_modules/']);
  addRequiredFiles(root, vendorEntry.files ?? [], files);
  addResolvedPatterns(root, vendorEntry.patterns ?? [], files, ['/node_modules/']);
  addRequiredFiles(
    root,
    ['config/hardware-physical-evidence-trust.json', 'scripts/ci/proof-input-hash.mjs'],
    files,
  );
  return [...files].sort();
}

function resolveServerImport(root, fromRelPath, specifier) {
  let targetBase;
  if (specifier.startsWith('@/')) {
    targetBase = `server/src/${specifier.slice(2)}`;
  } else if (specifier.startsWith('@fixtures/')) {
    targetBase = `server/tests/fixtures/${specifier.slice(10)}`;
  } else if (specifier.startsWith('@sanctuary/shared/')) {
    targetBase = `shared/${specifier.slice(18)}`;
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    targetBase = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier));
  } else {
    return null;
  }

  // Handle TypeScript ESM .js -> .ts specifier mapping.
  const bases = [targetBase];
  if (targetBase.endsWith('.js')) {
    bases.push(`${targetBase.slice(0, -3)}.ts`);
  }
  for (const base of bases) {
    for (const suffix of RESOLVE_SUFFIXES) {
      const candidate = `${base}${suffix}`;
      if (isRegularFile(root, candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

const WALLET_SAFETY_MUTATION_LANES = {
  'wallet-safety-mutation-binding': {
    configs: [
      'config/tooling/stryker.config.mjs',
      'config/tooling/stryker.psbt-account-binding.config.mjs',
      'config/tooling/stryker.wallet-policy.config.mjs',
      'config/tooling/vitest.stryker-node.config.ts',
      'server/stryker.critical.config.mjs',
      'server/stryker.psbt-account-binding.config.mjs',
      'server/stryker.taproot-construction.config.mjs',
      'server/stryker.taproot-artifact-finalization.config.mjs',
    ],
    entries: [
      'src/services/hardwareWallet/psbtAccountBinding.ts',
      'tests/services/hardwareWallet.psbtAccountBinding.test.ts',
      'shared/constants/walletPolicy.ts',
      'tests/shared/walletPolicy.test.ts',
      'server/src/services/bitcoin/psbtAccountBinding.ts',
      'server/src/services/bitcoin/psbtSigningContextValidation.ts',
      'server/tests/unit/services/bitcoin/psbtAccountBinding.test.ts',
      'server/tests/unit/services/bitcoin/psbtAccountBinding.taproot.test.ts',
      'server/tests/unit/services/bitcoin/psbtSigningContextValidation.test.ts',
      'server/src/services/bitcoin/transactions/psbtConstruction.ts',
      'server/src/services/bitcoin/transactions/psbtInputConstruction.ts',
      'server/tests/unit/services/bitcoin/psbtConstruction.signingInfo.test.ts',
      'server/tests/unit/services/bitcoin/psbtInputConstruction.branches.test.ts',
      'server/src/services/bitcoin/signingIntent/artifactValidation.ts',
      'server/tests/unit/services/bitcoin/signingIntent/artifactValidation.test.ts',
    ],
  },
  'wallet-safety-mutation-fee': {
    configs: [
      'server/stryker.critical.config.mjs',
      'server/stryker.fee-policy.config.mjs',
      'server/stryker.receive-evidence.config.mjs',
    ],
    entries: [
      'server/src/services/bitcoin/signingIntent/feePolicy.ts',
      'server/src/services/bitcoin/transactionWeight.ts',
      'server/src/services/bitcoin/utxoSelection.ts',
      'server/src/services/bitcoin/transactions/outputBuilder.ts',
      'server/src/services/bitcoin/transactions/createBatchTransaction.ts',
      'server/src/services/bitcoin/advancedTx/batch.ts',
      'server/src/services/bitcoin/advancedTx/cpfp.ts',
      'server/src/services/bitcoin/advancedTx/cpfpParent.ts',
      'server/src/services/bitcoin/advancedTx/rbf.ts',
      'server/tests/unit/services/bitcoin/signingIntent/feePolicy.test.ts',
      'server/tests/unit/services/bitcoin/transactionWeight.test.ts',
      'server/tests/unit/services/bitcoin/transactionSelection.boundaries.test.ts',
      'server/tests/unit/services/bitcoin/transactionService.create.test.ts',
      'server/tests/unit/services/bitcoin/canonicalChangeOutput.test.ts',
      'server/tests/unit/services/bitcoin/transactionService.batch.test.ts',
      'server/tests/unit/services/bitcoin/advancedTx.test.ts',
      'server/tests/unit/services/bitcoin/advancedTx/cpfpParent.test.ts',
      'server/src/services/bitcoin/rawTransactionEvidence.ts',
      'server/tests/unit/services/bitcoin/rawTransactionEvidence.test.ts',
    ],
  },
};

function resolveWorkspaceImport(root, fromRelPath, specifier) {
  if (fromRelPath.startsWith('server/')) {
    return resolveServerImport(root, fromRelPath, specifier);
  }
  let targetBase;
  if (specifier.startsWith('@shared/')) {
    targetBase = `shared/${specifier.slice(8)}`;
  } else if (specifier.startsWith('@sanctuary/shared/')) {
    targetBase = `shared/${specifier.slice(18)}`;
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    targetBase = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier));
  } else {
    return null;
  }

  const bases = [targetBase];
  if (targetBase.endsWith('.js')) {
    bases.push(`${targetBase.slice(0, -3)}.ts`);
  }
  for (const base of bases) {
    for (const suffix of RESOLVE_SUFFIXES) {
      const candidate = `${base}${suffix}`;
      if (isRegularFile(root, candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function walkTransitiveImports(root, entryFiles, files) {
  const queue = [...entryFiles];
  const walked = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || walked.has(current)) continue;
    walked.add(current);
    if (!/\.(?:[cm]?[jt]sx?)$/.test(current)) continue;
    const source = readFileSync(resolve(root, current), 'utf8');
    for (const specifier of extractImportSpecifiers(source)) {
      const resolved = resolveWorkspaceImport(root, current, specifier);
      if (!resolved) continue;
      if (!files.has(resolved)) files.add(resolved);
      if (!walked.has(resolved)) queue.push(resolved);
    }
  }
}

function collectCriticalMutationShardFiles(root, shardId) {
  const serverRoot = resolve(root, 'server');
  const shard = resolveShard(String(shardId));
  const mutated = resolveMutateFiles(serverRoot, shard.mutate).map((file) => `server/${file}`);
  const testEntries = shard.testFiles.map((file) => `server/${file}`);

  const files = new Set();
  addRequiredFiles(root, MUTATION_SHARD_COMMON_FILES, files);
  addResolvedPatterns(root, MUTATION_SHARD_COMMON_GLOBS, files, ['/node_modules/']);
  addRequiredFiles(root, [...mutated, ...testEntries], files);
  walkTransitiveImports(root, [...mutated, ...testEntries], files);

  return [...files].sort();
}

function collectWalletSafetyMutationFiles(root, lane) {
  const spec = WALLET_SAFETY_MUTATION_LANES[lane];
  if (!spec) fail(`unknown wallet-safety mutation lane: ${lane}`);

  const manifestPath = resolve(root, 'config/wallet-safety-critical-paths.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const twoPassHelpers = (manifest.paths ?? []).filter((p) =>
    p.endsWith('run-two-pass-mutation-proof.mjs'),
  );

  const files = new Set();
  addRequiredFiles(
    root,
    [
      '.nvmrc',
      'package-lock.json',
      'config/wallet-safety-mutation-map.json',
      'server/vitest.config.ts',
      'server/tests/setup.ts',
      'scripts/ci/proof-input-hash.mjs',
      ...twoPassHelpers,
      ...spec.configs,
      ...spec.entries,
    ],
    files,
  );
  addResolvedPatterns(root, ['shared/**/*.ts'], files, ['/node_modules/']);
  walkTransitiveImports(root, spec.entries, files);
  return [...files].sort();
}

export function collectLaneInputFiles(lane, root = DEFAULT_REPO_ROOT) {
  if (lane === 'verify-vectors-core') {
    return collectVerifyVectorsCoreFiles(root);
  }
  if (lane === 'verify-trezor-emulator') {
    return collectEmulatorFiles(root, 'trezor');
  }
  if (lane === 'verify-ledger-emulator') {
    return collectEmulatorFiles(root, 'ledger');
  }
  if (lane === 'verify-jade-emulator') {
    return collectEmulatorFiles(root, 'jade');
  }
  if (lane in WALLET_SAFETY_MUTATION_LANES) {
    return collectWalletSafetyMutationFiles(root, lane);
  }
  const shardMatch = /^critical-mutation-shard-([1-9])$/.exec(lane);
  if (shardMatch) {
    return collectCriticalMutationShardFiles(root, Number(shardMatch[1]));
  }
  fail(`unsupported proof lane: ${lane}`);
}

export function computeProofInputHash(lane, root = DEFAULT_REPO_ROOT) {
  const files = collectLaneInputFiles(lane, root);
  if (files.length === 0) {
    fail(`lane ${lane} resolved to zero input files`);
  }
  const outer = createHash('sha256');
  outer.update(`sanctuary-proof-v1\0${lane}\0`);
  for (const relPath of files) {
    const contentHash = createHash('sha256')
      .update(readFileSync(resolve(root, relPath)))
      .digest('hex');
    outer.update(`${relPath}\0${contentHash}\n`);
  }
  return {
    lane,
    inputHash: outer.digest('hex'),
    fileCount: files.length,
    files,
  };
}

export function writeProofAttestation({ lane, inputHash, filePath, commitSha = '', runId = '' }) {
  if (!lane || typeof lane !== 'string') fail('lane is required');
  if (!HEX_SHA256_RE.test(inputHash ?? '')) fail(`invalid inputHash: ${inputHash}`);
  if (!filePath || typeof filePath !== 'string') fail('filePath is required');

  const payload = {
    schemaVersion: 1,
    lane,
    inputHash,
    commitSha,
    runId,
    passedAt: new Date().toISOString(),
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

export function verifyProofAttestation({ lane, inputHash, filePath }) {
  if (!lane || typeof lane !== 'string') return { ok: false, reason: 'missing lane' };
  if (!HEX_SHA256_RE.test(inputHash ?? '')) return { ok: false, reason: 'invalid expected inputHash' };
  if (!filePath || !existsSync(filePath)) return { ok: false, reason: 'attestation file absent' };

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      reason: `unreadable attestation JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (parsed?.schemaVersion !== 1) {
    return { ok: false, reason: `unsupported schemaVersion: ${String(parsed?.schemaVersion)}` };
  }
  if (parsed.lane !== lane) {
    return { ok: false, reason: `lane mismatch: expected ${lane}, got ${String(parsed.lane)}` };
  }
  if (parsed.inputHash !== inputHash) {
    return { ok: false, reason: 'inputHash mismatch' };
  }
  return {
    ok: true,
    attestation: parsed,
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      out[arg.slice(2)] = 'true';
    }
  }
  return out;
}

function runCli(argv) {
  const [command, ...rest] = argv;
  const opts = parseCliArgs(rest);
  const root = opts['repo-root'] ? resolve(opts['repo-root']) : DEFAULT_REPO_ROOT;

  if (command === 'hash') {
    const result = computeProofInputHash(opts.lane, root);
    if (opts.json === 'true') {
      process.stdout.write(`${JSON.stringify({ lane: result.lane, inputHash: result.inputHash, fileCount: result.fileCount })}\n`);
    } else {
      process.stdout.write(`${result.inputHash}\n`);
    }
    return 0;
  }

  if (command === 'write-attestation') {
    writeProofAttestation({
      lane: opts.lane,
      inputHash: opts.hash,
      filePath: resolve(opts.file),
      commitSha: opts.commit ?? '',
      runId: opts['run-id'] ?? '',
    });
    return 0;
  }

  if (command === 'verify-attestation') {
    const verdict = verifyProofAttestation({
      lane: opts.lane,
      inputHash: opts.hash,
      filePath: opts.file ? resolve(opts.file) : '',
    });
    if (!verdict.ok) {
      process.stderr.write(`proof-input-hash: CAS miss (${opts.lane}): ${verdict.reason}\n`);
      return 1;
    }
    const { commitSha, runId, passedAt } = verdict.attestation;
    process.stdout.write(
      `CAS proof cache HIT (${opts.lane}): inputHash=${opts.hash.slice(0, 12)} provedAt=${passedAt || 'unknown'} commit=${commitSha || 'unknown'} run=${runId || 'unknown'}\n`,
    );
    return 0;
  }

  process.stderr.write(
    'Usage: proof-input-hash.mjs <hash|write-attestation|verify-attestation> --lane <lane> [--hash <sha256>] [--file <path>] [--commit <sha>] [--run-id <id>] [--repo-root <dir>]\n',
  );
  return 2;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
