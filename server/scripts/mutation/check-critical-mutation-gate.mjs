#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule } from '../../../scripts/lib/is-main-module.mjs';
import { parseExpectedShards } from './merge-shard-reports.mjs';
import { SHARD_IDS, resolveShard } from './shards.mjs';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ALL_SHARD_IDS = [...SHARD_IDS].map(Number).sort((a, b) => a - b);

const WEIGHTED_PATH_RULES = [
  { prefix: 'src/services/bitcoin/addressDerivation.ts', weight: 5 },
  { prefix: 'src/services/bitcoin/addressDerivation/', weight: 5 },
  { prefix: 'src/services/bitcoin/psbtValidation.ts', weight: 4 },
  { prefix: 'src/services/bitcoin/psbtInfo.ts', weight: 4 },
  { prefix: 'src/services/bitcoin/signingIntent/', weight: 5 },
  { prefix: 'src/repositories/transactionSigningIntentRepository.ts', weight: 5 },
  { prefix: 'src/api/transactions/broadcasting.ts', weight: 5 },
  { prefix: 'src/services/bitcoin/transactions/broadcasting.ts', weight: 5 },
  { prefix: 'src/services/bitcoin/transactions/broadcastContracts.ts', weight: 4 },
  { prefix: 'src/middleware/auth.ts', weight: 3 },
  { prefix: 'src/services/accessControl.ts', weight: 3 },
];

const KILLED_STATUSES = new Set(['Killed', 'Timeout']);
const COUNTED_NON_KILLED = new Set(['Survived', 'NoCoverage', 'RuntimeError', 'CompileError']);

function readJson(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function resolveWeight(filePath) {
  const rule = WEIGHTED_PATH_RULES.find((entry) => filePath.startsWith(entry.prefix));
  return rule?.weight ?? 1;
}

function pct(numerator, denominator) {
  return denominator > 0 ? (numerator / denominator) * 100 : 0;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function matchesShardPatterns(filePath, patterns) {
  const normalized = filePath.replace(/\\/g, '/');
  return patterns.reduce(
    (mutated, pattern) =>
      pattern.startsWith('!')
        ? mutated && !path.matchesGlob(normalized, pattern.slice(1))
        : mutated || path.matchesGlob(normalized, pattern),
    false,
  );
}

function resolveFileShard(filePath) {
  for (const shardId of ALL_SHARD_IDS) {
    const shard = resolveShard(String(shardId));
    if (matchesShardPatterns(filePath, shard.mutate)) {
      return shardId;
    }
  }
  return null;
}

function toSurvivorRecord(filePath, mutant, weight) {
  return {
    filePath,
    line: mutant?.location?.start?.line ?? 0,
    mutatorName: mutant?.mutatorName ?? 'unknown',
    replacement: mutant?.replacement ?? '',
    weight,
  };
}

function scoreEntries(entries) {
  let rawKilled = 0;
  let rawCounted = 0;
  let weightedKilled = 0;
  let weightedCounted = 0;
  const survivors = [];

  for (const [filePath, fileData] of entries) {
    const mutants = fileData?.mutants ?? [];
    const weight = resolveWeight(filePath);

    for (const mutant of mutants) {
      const status = mutant?.status;
      if (KILLED_STATUSES.has(status)) {
        rawKilled += 1;
        rawCounted += 1;
        weightedKilled += weight;
        weightedCounted += weight;
        continue;
      }

      if (COUNTED_NON_KILLED.has(status)) {
        rawCounted += 1;
        weightedCounted += weight;
      }

      if (status === 'Survived') {
        survivors.push(toSurvivorRecord(filePath, mutant, weight));
      }
    }
  }

  return {
    rawKilled,
    rawCounted,
    weightedKilled,
    weightedCounted,
    rawScore: round2(pct(rawKilled, rawCounted)),
    weightedScore: round2(pct(weightedKilled, weightedCounted)),
    survivors,
  };
}

function buildPerShardResults(fileEntries, expectedShards) {
  const entriesByShard = new Map(expectedShards.map((id) => [id, []]));
  for (const entry of fileEntries) {
    const shardId = resolveFileShard(entry[0]);
    if (shardId !== null && entriesByShard.has(shardId)) {
      entriesByShard.get(shardId).push(entry);
    }
  }
  return expectedShards.map((id) => {
    const entries = entriesByShard.get(id) ?? [];
    return {
      id,
      fileCount: entries.length,
      ...scoreEntries(entries),
    };
  });
}

function formatScopeLabel(isScoped, expectedShards) {
  if (isScoped) {
    return `pull_request scoped (shards ${JSON.stringify(expectedShards)}; full aggregate enforced on merge queue & schedule)`;
  }
  return `full (all ${ALL_SHARD_IDS.length} shards ${JSON.stringify(ALL_SHARD_IDS)})`;
}

function appendPerShardTable(summaryLines, perShardResults) {
  if (perShardResults.length === 0) return;
  summaryLines.push(
    '',
    '### Per-Shard Scores',
    '',
    '| Shard | Files | Counted Mutants | Raw Score | Weighted Score |',
    '|---:|---:|---:|---:|---:|',
  );
  for (const shard of perShardResults) {
    summaryLines.push(
      `| ${shard.id} | ${shard.fileCount} | ${shard.rawCounted} | \`${shard.rawScore}%\` | \`${shard.weightedScore}%\` |`,
    );
  }
}

function appendTopSurvivorsTable(summaryLines, survivors) {
  const topSurvivors = survivors
    .slice()
    .sort((a, b) => b.weight - a.weight || a.filePath.localeCompare(b.filePath) || a.line - b.line)
    .slice(0, 25);
  if (topSurvivors.length === 0) return;
  summaryLines.push(
    '',
    '### Top Surviving Mutants',
    '',
    '| Weight | File | Line | Mutator | Replacement |',
    '|---:|---|---:|---|---|',
  );
  for (const item of topSurvivors) {
    const replacement = item.replacement
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/[\r\n]+/g, ' ');
    summaryLines.push(
      `| ${item.weight} | \`${item.filePath}\` | ${item.line} | \`${item.mutatorName}\` | \`${replacement}\` |`,
    );
  }
}

function collectAggregateFailures(aggregate, rawScoreMin, weightedScoreMin) {
  const failures = [];
  if (aggregate.rawCounted === 0 || aggregate.weightedCounted === 0) {
    failures.push('Mutation gate failed: no counted mutants in report.');
  }
  if (aggregate.rawScore < rawScoreMin) {
    failures.push(`Mutation gate failed: raw score ${aggregate.rawScore}% < ${rawScoreMin}%`);
  }
  if (aggregate.weightedScore < weightedScoreMin) {
    failures.push(
      `Mutation gate failed: weighted score ${aggregate.weightedScore}% < ${weightedScoreMin}%`,
    );
  }
  return failures;
}

function collectPerShardFailures(perShardResults, rawScoreMin, weightedScoreMin) {
  const failures = [];
  for (const shard of perShardResults) {
    if (shard.fileCount === 0 || shard.rawCounted === 0) {
      failures.push(
        `Mutation gate failed: expected shard ${shard.id} has no counted mutants in report.`,
      );
      continue;
    }
    if (shard.rawScore < rawScoreMin) {
      failures.push(
        `Mutation gate failed: shard ${shard.id} raw score ${shard.rawScore}% < ${rawScoreMin}%`,
      );
    }
    if (shard.weightedScore < weightedScoreMin) {
      failures.push(
        `Mutation gate failed: shard ${shard.id} weighted score ${shard.weightedScore}% < ${weightedScoreMin}%`,
      );
    }
  }
  return failures;
}

export function evaluateCriticalMutationGate({
  report,
  baselineRoot,
  profileKey = 'serverCritical',
  reportLabel = 'reports/mutation/critical-mutation-report.json',
  expectedShardsRaw = '',
  eventName = '',
}) {
  const baseline = baselineRoot?.[profileKey] ?? {};
  const weightedScoreMin = Number(baseline.weightedScoreMin ?? 0);
  const rawScoreMin = Number(baseline.rawScoreMin ?? 0);

  const expectedShards = expectedShardsRaw
    ? parseExpectedShards(expectedShardsRaw, eventName)
    : ALL_SHARD_IDS;
  const isScoped = expectedShards.length < ALL_SHARD_IDS.length;

  const fileEntries = Object.entries(report.files ?? {});
  const aggregate = scoreEntries(fileEntries);
  const perShardResults = buildPerShardResults(fileEntries, expectedShards);

  const summaryLines = [
    '## Critical Mutation Gate',
    '',
    `- Report: \`${reportLabel}\``,
    `- Baseline profile: \`${profileKey}\``,
    `- Scope: \`${formatScopeLabel(isScoped, expectedShards)}\``,
    `- Raw mutation score: \`${aggregate.rawScore}%\` (min \`${rawScoreMin}%\`)`,
    `- Weighted mutation score: \`${aggregate.weightedScore}%\` (min \`${weightedScoreMin}%\`)`,
    `- Surviving mutants: \`${aggregate.survivors.length}\``,
  ];
  appendPerShardTable(summaryLines, perShardResults);
  appendTopSurvivorsTable(summaryLines, aggregate.survivors);

  const failures = collectAggregateFailures(aggregate, rawScoreMin, weightedScoreMin);
  // Enforce per-shard presence and baseline floor when evaluating expected shards
  // (only enforced when expectedShardsRaw is explicitly set so single-file
  // synthetic local fixtures still fail on empty expected shards when supplied).
  if (expectedShardsRaw) {
    failures.push(...collectPerShardFailures(perShardResults, rawScoreMin, weightedScoreMin));
  }

  return {
    summaryLines,
    failures,
    isScoped,
    expectedShards,
    aggregate,
    perShardResults,
  };
}

async function main() {
  const reportPath = path.resolve(
    process.cwd(),
    process.env.MUTATION_REPORT_PATH ?? 'reports/mutation/critical-mutation-report.json',
  );
  const baselinePath = path.resolve(
    process.cwd(),
    process.env.MUTATION_BASELINE_PATH ?? path.resolve(SERVER_ROOT, '../.github/mutation-baseline.json'),
  );
  const profileKey = process.env.MUTATION_BASELINE_PROFILE ?? 'serverCritical';

  const report = readJson(reportPath);
  const baselineRoot = readJson(baselinePath);
  const { summaryLines, failures } = evaluateCriticalMutationGate({
    report,
    baselineRoot,
    profileKey,
    reportLabel: path.relative(process.cwd(), reportPath),
    expectedShardsRaw: process.env.EXPECTED_MUTATION_SHARDS ?? '',
    eventName: process.env.EVENT_NAME ?? '',
  });

  for (const line of summaryLines) {
    // eslint-disable-next-line no-console
    console.log(line);
  }

  // Provider-agnostic step-summary emission; falls through to stderr locally.
  const { ciStepSummaryFile } = await import('../../../scripts/ci/provider-context.mjs');
  if (ciStepSummaryFile()) {
    fs.appendFileSync(ciStepSummaryFile(), `${summaryLines.join('\n')}\n`);
  }

  if (failures.length > 0) {
    for (const message of failures) {
      // eslint-disable-next-line no-console
      console.error(message);
    }
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(
      `check-critical-mutation-gate: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
