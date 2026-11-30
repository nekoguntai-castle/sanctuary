#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MAP_PATH = 'config/wallet-safety-mutation-map.json';
const TEMP_PARENT_RELATIVE = '.tmp/two-pass-mutation';

function fail(message) {
  throw new Error(`two-pass mutation proof: ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertPositiveLine(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive integer line number`);
  }
}

export function extractCanaryMutatePatterns(profile) {
  if (!isPlainObject(profile) || !Array.isArray(profile.invariants) || profile.invariants.length === 0) {
    fail('profile must define at least one invariant');
  }

  const patterns = new Set();
  for (const invariant of profile.invariants) {
    if (!isPlainObject(invariant) || typeof invariant.productionFile !== 'string' || invariant.productionFile.length === 0) {
      fail('invariant is missing productionFile');
    }
    if (!Array.isArray(invariant.canaries) || invariant.canaries.length === 0) {
      fail(`invariant ${invariant.id ?? '(unknown)'} has zero canaries`);
    }
    for (const canary of invariant.canaries) {
      const startLine = canary?.location?.start?.line;
      const endLine = canary?.location?.end?.line;
      assertPositiveLine(startLine, `canary ${canary?.id ?? '(unknown)'} start.line`);
      assertPositiveLine(endLine, `canary ${canary?.id ?? '(unknown)'} end.line`);
      if (endLine < startLine) {
        fail(`canary ${canary?.id ?? '(unknown)'} end.line (${endLine}) precedes start.line (${startLine})`);
      }
      patterns.add(`${invariant.productionFile}:${startLine}-${endLine}`);
    }
  }

  if (patterns.size === 0) {
    fail(`profile ${profile.id ?? '(unknown)'} extracted zero canary mutate patterns`);
  }

  return [...patterns].sort();
}

function indexReportTests(report, label) {
  if (!isPlainObject(report) || !isPlainObject(report.files) || !isPlainObject(report.testFiles)) {
    fail(`${label} report is malformed (missing files or testFiles)`);
  }

  const byIdentity = new Map();
  const byId = new Map();
  for (const [file, data] of Object.entries(report.testFiles)) {
    const tests = data?.tests;
    if (!Array.isArray(tests)) {
      fail(`${label} report testFiles[${file}] is missing tests array`);
    }
    for (const test of tests) {
      if (!isPlainObject(test) || typeof test.name !== 'string' || test.id === undefined || test.id === null || test.id === '') {
        fail(`${label} report contains a malformed test entry in ${file}`);
      }
      const identity = `${file}\0${test.name}`;
      if (byIdentity.has(identity)) {
        fail(`duplicate test identity in ${label} report: ${file} :: ${test.name}`);
      }
      if (byId.has(test.id)) {
        fail(`duplicate test id in ${label} report: ${test.id}`);
      }
      byIdentity.set(identity, test.id);
      byId.set(test.id, identity);
    }
  }

  if (byIdentity.size === 0) {
    fail(`${label} report selected zero tests`);
  }

  return { byIdentity, byId };
}

function sameLocation(actual, expected) {
  return actual?.start?.line === expected?.start?.line
    && actual?.start?.column === expected?.start?.column
    && actual?.end?.line === expected?.end?.line
    && actual?.end?.column === expected?.end?.column;
}

function findExactCanary(mutants, canary, label) {
  const matches = mutants.filter((mutant) => (
    sameLocation(mutant?.location, canary.location)
    && mutant.mutatorName === canary.mutatorName
    && mutant.replacement === canary.replacement
  ));
  if (matches.length !== 1) {
    fail(`canary ${canary.id} resolved to ${matches.length} mutants in ${label} instead of exactly one`);
  }
  return matches[0];
}

function mapCanaryKilledBy(pass2Mutant, canary, pass1Index, pass2Index) {
  if (pass2Mutant.status === 'Killed') {
    if (!Array.isArray(pass2Mutant.killedBy) || pass2Mutant.killedBy.length === 0) {
      fail(`canary ${canary.id} was Killed in Pass 2 without killedBy attribution`);
    }
  } else if (!Array.isArray(pass2Mutant.killedBy)) {
    return undefined;
  }

  const mapped = new Set();
  for (const pass2TestId of pass2Mutant.killedBy) {
    const identity = pass2Index.byId.get(pass2TestId);
    if (identity === undefined) {
      fail(`canary ${canary.id} Pass 2 killing test id ${String(pass2TestId)} is absent from Pass 2 testFiles`);
    }
    const pass1TestId = pass1Index.byIdentity.get(identity);
    if (pass1TestId === undefined) {
      fail(`canary ${canary.id} Pass 2 killing test ${identity.replace('\0', ' :: ')} is absent from Pass 1 testFiles`);
    }
    mapped.add(pass1TestId);
  }
  return [...mapped].sort();
}

export function mergeTwoPassReports(pass1Report, pass2Report, profile) {
  if (!isPlainObject(profile) || !Array.isArray(profile.invariants) || profile.invariants.length === 0) {
    fail('profile must define invariants to merge reports');
  }

  const pass1Index = indexReportTests(pass1Report, 'Pass 1');
  const pass2Index = indexReportTests(pass2Report, 'Pass 2');
  const merged = structuredClone(pass1Report);

  let canaryCount = 0;
  for (const invariant of profile.invariants) {
    if (!Array.isArray(invariant.canaries) || invariant.canaries.length === 0) {
      fail(`invariant ${invariant.id ?? '(unknown)'} has zero canaries`);
    }

    const pass1Mutants = merged.files[invariant.productionFile]?.mutants;
    if (!Array.isArray(pass1Mutants)) {
      fail(`Pass 1 report is missing mutants for ${invariant.productionFile}`);
    }
    const pass2Mutants = pass2Report.files[invariant.productionFile]?.mutants;
    if (!Array.isArray(pass2Mutants)) {
      fail(`Pass 2 report is missing mutants for ${invariant.productionFile}`);
    }

    for (const canary of invariant.canaries) {
      canaryCount += 1;
      const pass1Mutant = findExactCanary(pass1Mutants, canary, 'Pass 1');
      const pass2Mutant = findExactCanary(pass2Mutants, canary, 'Pass 2');

      if (pass1Mutant.status !== pass2Mutant.status) {
        fail(
          `canary ${canary.id} status disagreed between passes (Pass 1=${pass1Mutant.status}, Pass 2=${pass2Mutant.status})`,
        );
      }

      const mappedKilledBy = mapCanaryKilledBy(pass2Mutant, canary, pass1Index, pass2Index);
      if (mappedKilledBy !== undefined) {
        pass1Mutant.killedBy = mappedKilledBy;
      }
    }
  }

  if (canaryCount === 0) {
    fail(`profile ${profile.id ?? '(unknown)'} has zero canaries`);
  }

  return merged;
}

export function parseArgs(argv) {
  let profileId;
  let configPath;
  let concurrency;
  let tempDirName;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--profile') {
      if (profileId !== undefined) fail('duplicate --profile flag');
      profileId = argv[index + 1];
      if (!profileId || profileId.startsWith('--')) fail('--profile requires a profile id');
      index += 1;
    } else if (arg === '--config') {
      if (configPath !== undefined) fail('duplicate --config flag');
      configPath = argv[index + 1];
      if (!configPath || configPath.startsWith('--')) fail('--config requires a config path');
      index += 1;
    } else if (arg === '--concurrency') {
      if (concurrency !== undefined) fail('duplicate --concurrency flag');
      const raw = argv[index + 1];
      if (!raw || !/^[1-9]\d*$/.test(raw)) {
        fail(`--concurrency requires a positive integer (got: ${raw ?? ''})`);
      }
      concurrency = Number(raw);
      index += 1;
    } else if (arg === '--temp-dir-name' || arg === '--tempDirName') {
      if (tempDirName !== undefined) fail('duplicate --temp-dir-name flag');
      tempDirName = argv[index + 1];
      if (
        !tempDirName
        || tempDirName.startsWith('--')
        || tempDirName.startsWith('/')
        || tempDirName.includes('..')
        || tempDirName.includes('\\')
      ) {
        fail(`--temp-dir-name requires a safe relative directory name (got: ${tempDirName ?? ''})`);
      }
      index += 1;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (!profileId || !configPath) {
    fail(
      'usage: run-two-pass-mutation-proof.mjs --profile <profileId> --config <strykerConfigPath> [--concurrency <n>] [--temp-dir-name <dir>]',
    );
  }

  return { profileId, configPath, concurrency, tempDirName };
}

export function buildPassConfigSources({
  baseConfigImport,
  canaryRanges,
  pass1ReportPath,
  pass2ReportPath,
  concurrency,
  tempDirName,
}) {
  const configPrelude = [
    `import base from ${JSON.stringify(baseConfigImport)};`,
    "if (!base || typeof base !== 'object' || Array.isArray(base)) {",
    "  throw new Error('two-pass mutation proof: base Stryker config must export a plain object');",
    '}',
    "const baseReporters = Array.isArray(base.reporters) ? base.reporters : ['clear-text', 'progress'];",
    "const reporters = baseReporters.includes('json') ? baseReporters : [...baseReporters, 'json'];",
    'const baseIgnore = Array.isArray(base.ignorePatterns) ? base.ignorePatterns : [];',
    "const ignorePatterns = baseIgnore.includes('.tmp') ? baseIgnore : [...baseIgnore, '.tmp'];",
  ];

  const overrideLines = [];
  if (concurrency !== undefined) {
    overrideLines.push(`  concurrency: ${concurrency},`);
  }
  if (tempDirName !== undefined) {
    overrideLines.push(`  tempDirName: ${JSON.stringify(tempDirName)},`);
  }

  const pass1Source = [
    ...configPrelude,
    'export default {',
    '  ...base,',
    '  reporters,',
    '  ignorePatterns,',
    ...overrideLines,
    '  disableBail: false,',
    '  incremental: false,',
    `  jsonReporter: { fileName: ${JSON.stringify(pass1ReportPath)} },`,
    '};',
    '',
  ].join('\n');

  const pass2Source = [
    ...configPrelude,
    'export default {',
    '  ...base,',
    '  reporters,',
    '  ignorePatterns,',
    ...overrideLines,
    '  disableBail: true,',
    '  incremental: false,',
    `  mutate: ${JSON.stringify(canaryRanges)},`,
    '  thresholds: { ...(base.thresholds ?? {}), break: 0 },',
    `  jsonReporter: { fileName: ${JSON.stringify(pass2ReportPath)} },`,
    '};',
    '',
  ].join('\n');

  return { pass1Source, pass2Source };
}

function resolveStrykerCli(cwd, repoRoot) {
  const candidates = [
    resolve(cwd, 'node_modules/@stryker-mutator/core/bin/stryker.js'),
    resolve(cwd, '../node_modules/@stryker-mutator/core/bin/stryker.js'),
    resolve(repoRoot, 'node_modules/@stryker-mutator/core/bin/stryker.js'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    fail(`local stryker CLI not found (checked: ${candidates.join(', ')})`);
  }
  return found;
}

function runStryker(strykerCli, configPath, cwd) {
  execFileSync(process.execPath, [strykerCli, 'run', configPath], {
    cwd,
    stdio: 'inherit',
  });
}

function createPrivateTempDir(repoRoot, profileId) {
  const parent = resolve(repoRoot, TEMP_PARENT_RELATIVE);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, `${profileId}-${process.pid}-`));
  chmodSync(dir, 0o700);
  return dir;
}

function cleanupTempFiles(tempDir, files) {
  for (const file of files) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      // Best-effort cleanup of temp artifacts; never mask a primary failure.
    }
  }
  try {
    if (existsSync(tempDir)) rmdirSync(tempDir);
  } catch {
    // Best-effort cleanup of empty staging directory.
  }
}

export function runTwoPassMutationProof(argv = process.argv.slice(2)) {
  const { profileId, configPath, concurrency, tempDirName } = parseArgs(argv);
  const cwd = process.cwd();
  const absConfig = resolve(cwd, configPath);
  if (!existsSync(absConfig)) {
    fail(`Stryker config not found: ${absConfig}`);
  }

  const map = JSON.parse(readFileSync(resolve(REPO_ROOT, MAP_PATH), 'utf8'));
  const profile = (map.profiles ?? []).find((entry) => entry.id === profileId);
  if (!profile) {
    fail(`unknown profile in ${MAP_PATH}: ${profileId}`);
  }

  const canaryRanges = extractCanaryMutatePatterns(profile);
  const strykerCli = resolveStrykerCli(cwd, REPO_ROOT);
  const finalReportPath = resolve(REPO_ROOT, profile.reportPath);
  if (existsSync(finalReportPath)) {
    unlinkSync(finalReportPath);
  }
  const tempDir = createPrivateTempDir(REPO_ROOT, profile.id);
  const pass1ConfigPath = join(tempDir, 'pass1.stryker.config.mjs');
  const pass2ConfigPath = join(tempDir, 'pass2.stryker.config.mjs');
  const pass1ReportPath = join(tempDir, 'pass1-report.json');
  const pass2ReportPath = join(tempDir, 'pass2-report.json');
  const baseConfigImport = pathToFileURL(absConfig).href;
  const { pass1Source, pass2Source } = buildPassConfigSources({
    baseConfigImport,
    canaryRanges,
    pass1ReportPath,
    pass2ReportPath,
    concurrency,
    tempDirName,
  });

  try {
    writeFileSync(pass1ConfigPath, pass1Source, 'utf8');
    writeFileSync(pass2ConfigPath, pass2Source, 'utf8');

    runStryker(strykerCli, pass1ConfigPath, cwd);
    runStryker(strykerCli, pass2ConfigPath, cwd);

    const pass1Report = JSON.parse(readFileSync(pass1ReportPath, 'utf8'));
    const pass2Report = JSON.parse(readFileSync(pass2ReportPath, 'utf8'));
    const mergedReport = mergeTwoPassReports(pass1Report, pass2Report, profile);

    mkdirSync(dirname(finalReportPath), { recursive: true });
    writeFileSync(finalReportPath, `${JSON.stringify(mergedReport, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `two-pass mutation proof (${profile.id}): merged ${canaryRanges.length} canary range(s) into ${profile.reportPath}\n`,
    );
  } finally {
    cleanupTempFiles(tempDir, [pass1ConfigPath, pass2ConfigPath, pass1ReportPath, pass2ReportPath]);
  }
}

if (isMainModule(import.meta.url)) {
  runTwoPassMutationProof();
}
