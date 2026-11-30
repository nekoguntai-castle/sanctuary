#!/usr/bin/env node
/**
 * Merge per-shard Stryker JSON reports into the canonical report path that
 * `check-critical-mutation-gate.mjs` expects.
 *
 * Stryker's mutation-testing-elements JSON schema (top-level keys: `schemaVersion`,
 * `thresholds`, `projectRoot`, `framework`, `system`, `files`, `testFiles`,
 * `performance`, `config`) is union-able by file path because each shard mutates a
 * disjoint set of source files. We re-use the first shard's metadata fields and
 * union the `files` and `testFiles` maps; collisions throw because they would
 * indicate a shard-definition bug (overlapping `mutate` patterns).
 *
 * Usage:
 *   node scripts/mutation/merge-shard-reports.mjs \
 *     reports/mutation/critical-mutation-report.shard-1.json \
 *     reports/mutation/critical-mutation-report.shard-2.json \
 *     reports/mutation/critical-mutation-report.shard-3.json \
 *     reports/mutation/critical-mutation-report.shard-4.json \
 *     [--out reports/mutation/critical-mutation-report.json]
 */

import fs from 'node:fs';
import path from 'node:path';

import { isMainModule } from '../../../scripts/lib/is-main-module.mjs';
import { SHARD_IDS, shardReportFileName } from './shards.mjs';

const ALL_SHARD_IDS = [...SHARD_IDS].map(Number).sort((a, b) => a - b);

export function parseExpectedShards(rawJson, eventName = '') {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(
      `Invalid expected shards JSON (${rawJson}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`Expected shards must be a non-empty JSON array (got: ${rawJson})`);
  }

  const validIds = new Set(ALL_SHARD_IDS);
  const seen = new Set();
  for (const value of parsed) {
    if (!Number.isSafeInteger(value) || !validIds.has(value)) {
      throw new Error(
        `Invalid shard id ${JSON.stringify(value)}; valid shard IDs: ${ALL_SHARD_IDS.join(', ')}`,
      );
    }
    if (seen.has(value)) {
      throw new Error(`Duplicate shard id ${value} in expected shards`);
    }
    seen.add(value);
  }

  const sorted = [...seen].sort((a, b) => a - b);
  if (eventName !== 'pull_request') {
    if (JSON.stringify(sorted) !== JSON.stringify(ALL_SHARD_IDS)) {
      throw new Error(
        `Scoped mutation shards ${JSON.stringify(sorted)} are only permitted on pull_request events (event=${eventName || '(unset)'} requires ${JSON.stringify(ALL_SHARD_IDS)})`,
      );
    }
  }
  return sorted;
}

export function resolveMergeInputs({ cliInputs, expectedShardsRaw, eventName = '' }) {
  if (expectedShardsRaw === undefined || expectedShardsRaw === '') {
    if (cliInputs.length === 0) {
      throw new Error('No input report paths provided');
    }
    return cliInputs;
  }

  const expectedShards = parseExpectedShards(expectedShardsRaw, eventName);
  const expectedInputs = expectedShards.map((id) => shardReportFileName(id));

  if (cliInputs.length > 0) {
    const cliSet = new Set(cliInputs.map((entry) => entry.replace(/\\/g, '/')));
    for (const expectedFile of expectedInputs) {
      if (!cliSet.has(expectedFile)) {
        throw new Error(
          `Expected shard report ${expectedFile} is not in the configured shard input list`,
        );
      }
    }
  }

  return expectedInputs;
}

function parseArgs(argv, env = process.env) {
  const cliInputs = [];
  let out = 'reports/mutation/critical-mutation-report.json';
  let expectedShardsRaw = env.EXPECTED_MUTATION_SHARDS;
  let eventName = env.EVENT_NAME ?? '';

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') {
      out = argv[index + 1];
      if (!out) {
        throw new Error('--out requires a path argument');
      }
      index += 1;
      continue;
    }
    if (arg === '--expected-shards') {
      expectedShardsRaw = argv[index + 1];
      if (!expectedShardsRaw) {
        throw new Error('--expected-shards requires a JSON array argument');
      }
      index += 1;
      continue;
    }
    if (arg === '--event-name') {
      eventName = argv[index + 1];
      if (!eventName) {
        throw new Error('--event-name requires a value');
      }
      index += 1;
      continue;
    }
    cliInputs.push(arg);
  }

  const inputs = resolveMergeInputs({ cliInputs, expectedShardsRaw, eventName });
  return { inputs, out };
}

function readJson(filePath) {
  const absolute = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absolute)) {
    throw new Error(`Report not found: ${absolute}`);
  }
  return JSON.parse(fs.readFileSync(absolute, 'utf8'));
}

function assertNonEmptyShardReports(reports) {
  if (reports.length === 0) {
    throw new Error('No reports to merge');
  }
  for (let index = 0; index < reports.length; index += 1) {
    const fileEntries = Object.keys(reports[index]?.files ?? {});
    if (fileEntries.length === 0) {
      throw new Error(`Shard report #${index + 1} contains zero mutated source files`);
    }
  }
}

function mergeFileEntries(targetFiles, nextFiles) {
  for (const [filePath, fileData] of Object.entries(nextFiles)) {
    if (filePath in targetFiles) {
      throw new Error(
        `Shard report collision on source file ${filePath}; shards must mutate disjoint sets.`,
      );
    }
    targetFiles[filePath] = fileData;
  }
}

function mergeTestFileEntries(targetTestFiles, nextTestFiles) {
  for (const [filePath, fileData] of Object.entries(nextTestFiles)) {
    // Test files can legitimately overlap (every shard runs the same tests).
    // Keep the first occurrence; downstream code only reads `files`.
    if (!(filePath in targetTestFiles)) {
      targetTestFiles[filePath] = fileData;
    }
  }
}

export function mergeReports(reports) {
  assertNonEmptyShardReports(reports);
  const [first] = reports;
  const merged = {
    ...first,
    files: { ...(first.files ?? {}) },
    testFiles: { ...(first.testFiles ?? {}) },
  };
  for (let index = 1; index < reports.length; index += 1) {
    const next = reports[index];
    mergeFileEntries(merged.files, next.files ?? {});
    mergeTestFileEntries(merged.testFiles, next.testFiles ?? {});
  }
  return merged;
}

function main() {
  const { inputs, out } = parseArgs(process.argv.slice(2));
  const reports = inputs.map(readJson);
  const merged = mergeReports(reports);
  const outAbsolute = path.resolve(process.cwd(), out);
  fs.mkdirSync(path.dirname(outAbsolute), { recursive: true });
  fs.writeFileSync(outAbsolute, JSON.stringify(merged, null, 2));
  const fileCount = Object.keys(merged.files ?? {}).length;
  // eslint-disable-next-line no-console
  console.log(
    `merge-shard-reports: merged ${reports.length} shard report(s) covering ${fileCount} source file(s) -> ${out}`,
  );
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`merge-shard-reports: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
