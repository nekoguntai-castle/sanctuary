#!/usr/bin/env node
/**
 * Fail-closed diff-hunk line-range calculator for Critical Mutation Shards on
 * `pull_request` events.
 *
 * When a PR modifies lines ONLY inside already-existing mutated files owned by
 * a shard (with zero test, contract, config, lockfile, shared, or non-mutated
 * server helper changes), this script maps each changed hunk (+ configurable
 * context lines) into Stryker `file.ts:start-end` mutate patterns so PR
 * iteration runs in ~15-45s instead of mutating every file in the shard.
 *
 * Non-PR events (`forgejo-mq/**`, `merge_group`, `schedule`, `workflow_dispatch`)
 * and ANY diff touching tests, contracts, configs, helpers, or deleted/renamed
 * files fail closed by emitting an empty output (forcing full shard mutation).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveMutateFiles } from './classify-critical-mutation-shards.mjs';
import { resolveShard } from '../../server/scripts/mutation/shards.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;

export function mergeRanges(ranges) {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [start, end] = sorted[i];
    const prev = merged[merged.length - 1];
    if (start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function extractChangedLineRanges(unifiedZeroDiff, totalLines, contextLines = 5) {
  if (!Number.isSafeInteger(totalLines) || totalLines < 1) return [];
  const ranges = [];
  for (const match of unifiedZeroDiff.matchAll(HUNK_HEADER_RE)) {
    const startLine = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    // Pure deletion (`+N,0`) still affects the boundary around line N.
    const rawStart = count === 0 ? Math.max(1, startLine) : startLine;
    const rawEnd = count === 0 ? Math.max(1, startLine + 1) : startLine + count - 1;
    const clampedStart = Math.max(1, rawStart - contextLines);
    const clampedEnd = Math.min(totalLines, rawEnd + contextLines);
    if (clampedStart <= clampedEnd) {
      ranges.push([clampedStart, clampedEnd]);
    }
  }
  return mergeRanges(ranges);
}

function isNonMutatedServerOrSharedInput(file) {
  return (
    file.startsWith('server/') ||
    file.startsWith('shared/') ||
    file === 'package.json' ||
    file === 'package-lock.json' ||
    file === '.nvmrc' ||
    file === '.github/mutation-baseline.json' ||
    file === '.github/workflows/test.yml' ||
    file.startsWith('config/tooling/')
  );
}

function collectModifiedOwnedFiles(changedStatusLines, shardOwnedFiles) {
  const modifiedOwnedFiles = [];
  for (const rawLine of changedStatusLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const [status = '', file = ''] = line.split('\t');
    if (!file) return null;

    if (shardOwnedFiles.has(file)) {
      // Any deletion, rename, or non-M status fails closed to full shard.
      if (status !== 'M') return null;
      modifiedOwnedFiles.push(file);
    } else if (isNonMutatedServerOrSharedInput(file)) {
      // Editing any server test, helper, shared module, config, or lockfile
      // can change mutation kill behavior across the shard -> fail closed.
      return null;
    }
  }
  return modifiedOwnedFiles.length > 0 ? modifiedOwnedFiles.sort() : null;
}

function buildRangePatterns(repoRoot, modifiedOwnedFiles, getFileDiff, contextLines) {
  const patterns = [];
  for (const repoRelFile of modifiedOwnedFiles) {
    const absPath = resolve(repoRoot, repoRelFile);
    if (!existsSync(absPath)) return null;
    const lineCount = readFileSync(absPath, 'utf8').split(/\r?\n/).length;
    const diffText = getFileDiff(repoRelFile);
    if (typeof diffText !== 'string' || diffText.length === 0) return null;
    const ranges = extractChangedLineRanges(diffText, lineCount, contextLines);
    if (ranges.length === 0) return null;
    const serverRelFile = repoRelFile.slice('server/'.length);
    for (const [start, end] of ranges) {
      patterns.push(`${serverRelFile}:${start}-${end}`);
    }
  }
  return patterns.length > 0 ? patterns : null;
}

export function computeDiffMutationRanges({
  repoRoot = DEFAULT_REPO_ROOT,
  eventName,
  shardId,
  changedStatusLines,
  getFileDiff,
  contextLines = 5,
}) {
  // Non-PR events (including forgejo-mq/** push, merge_group, schedule,
  // workflow_dispatch) ALWAYS fail closed to full non-incremental shards.
  if (eventName !== 'pull_request') return null;

  const serverRoot = resolve(repoRoot, 'server');
  const shard = resolveShard(String(shardId));
  const shardOwnedFiles = new Set(
    resolveMutateFiles(serverRoot, shard.mutate).map((file) => `server/${file}`),
  );
  if (shardOwnedFiles.size === 0) return null;

  const modifiedOwnedFiles = collectModifiedOwnedFiles(changedStatusLines, shardOwnedFiles);
  if (!modifiedOwnedFiles) return null;
  return buildRangePatterns(repoRoot, modifiedOwnedFiles, getFileDiff, contextLines);
}

function parseArgs(argv) {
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
  const opts = parseArgs(argv);
  const repoRoot = opts['repo-root'] ? resolve(opts['repo-root']) : DEFAULT_REPO_ROOT;
  const eventName = opts['event-name'] ?? '';
  const shardId = Number(opts.shard);
  const baseSha = opts['base-sha'] ?? '';
  const headSha = opts['head-sha'] ?? 'HEAD';
  const contextLines = opts['context-lines'] ? Number(opts['context-lines']) : 5;

  if (eventName !== 'pull_request' || !baseSha || !Number.isSafeInteger(shardId)) {
    return 0;
  }

  let statusOutput;
  try {
    statusOutput = execFileSync(
      'git',
      ['-C', repoRoot, 'diff', '--no-renames', '--name-status', `${baseSha}...${headSha}`],
      { encoding: 'utf8' },
    );
  } catch {
    return 0;
  }

  const patterns = computeDiffMutationRanges({
    repoRoot,
    eventName,
    shardId,
    changedStatusLines: statusOutput.split('\n').filter(Boolean),
    contextLines,
    getFileDiff: (repoRelFile) =>
      execFileSync(
        'git',
        ['-C', repoRoot, 'diff', '--no-renames', '-U0', `${baseSha}...${headSha}`, '--', repoRelFile],
        { encoding: 'utf8' },
      ),
  });

  if (patterns && patterns.length > 0) {
    process.stdout.write(`${JSON.stringify(patterns)}\n`);
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch {
    // Always fail closed to empty stdout (full shard mutation).
    process.exitCode = 0;
  }
}
