#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const SYNCED_PACKAGE_FIELDS = [
  'name',
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundledDependencies',
  'bundleDependencies',
  'engines',
  'workspaces',
];

// Install-affecting manifest fields that npm does not persist verbatim inside
// package-lock.json. These are captured in node_modules/.sanctuary-manifest-sync.json
// immediately after a clean dependency install succeeds and verified fail-closed
// on cache hits.
const STAMP_TRACKED_FIELDS = ['allowScripts', 'devEngines', 'overrides'];
export const MANIFEST_SYNC_STAMP_RELPATH = path.posix.join(
  'node_modules',
  '.sanctuary-manifest-sync.json',
);

const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function canonicalize(value) {
  if (value === undefined || value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function readJson(filePath, label, errors) {
  if (!existsSync(filePath)) {
    errors.push(`missing ${label}: ${filePath}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    errors.push(`invalid JSON in ${label} (${filePath}): ${error.message}`);
    return null;
  }
}

function comparePackageEntry(pkg, lockEntry, label, errors) {
  if (!lockEntry || typeof lockEntry !== 'object') {
    errors.push(`package-lock.json is missing packages[${JSON.stringify(label)}]`);
    return;
  }

  for (const field of SYNCED_PACKAGE_FIELDS) {
    const pkgValue = JSON.stringify(canonicalize(pkg[field] ?? null));
    const lockValue = JSON.stringify(canonicalize(lockEntry[field] ?? null));
    if (pkgValue !== lockValue) {
      errors.push(
        `dependency manifest drift in ${label || 'root'}.${field}: package.json does not match package-lock.json`,
      );
    }
  }
}

function checkOverrides(rootPkg, lockPackages, errors) {
  const overrides = rootPkg.overrides;
  const lockRootOverrides = lockPackages['']?.overrides;

  if (lockRootOverrides !== undefined) {
    const pkgValue = JSON.stringify(canonicalize(overrides ?? null));
    const lockValue = JSON.stringify(canonicalize(lockRootOverrides ?? null));
    if (pkgValue !== lockValue) {
      errors.push(
        'dependency manifest drift in root.overrides: package.json does not match package-lock.json',
      );
    }
    return;
  }

  if (overrides === undefined || overrides === null) {
    return;
  }
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    errors.push('root.overrides must be an object');
    return;
  }

  const packageEntries = Object.entries(lockPackages);
  for (const [pkgName, targetSpec] of Object.entries(overrides)) {
    if (typeof targetSpec !== 'string' || !EXACT_VERSION_PATTERN.test(targetSpec)) {
      errors.push(
        `root.overrides[${JSON.stringify(pkgName)}] uses a non-exact or nested spec; forcing clean install to verify resolution`,
      );
      continue;
    }

    const suffix = `/node_modules/${pkgName}`;
    const exactKey = `node_modules/${pkgName}`;
    const resolved = packageEntries.filter(
      ([entryPath, meta]) =>
        meta && !meta.link && (entryPath === exactKey || entryPath.endsWith(suffix)),
    );

    if (resolved.length === 0) {
      errors.push(
        `root.overrides[${JSON.stringify(pkgName)}]=${targetSpec} has no matching resolved entry in package-lock.json`,
      );
      continue;
    }

    for (const [entryPath, meta] of resolved) {
      if (meta.version !== targetSpec) {
        errors.push(
          `root.overrides[${JSON.stringify(pkgName)}]=${targetSpec} drifted from package-lock.json (${entryPath}@${meta.version ?? 'missing'})`,
        );
      }
    }
  }
}

function buildStampEntry(pkg) {
  const entry = {};
  for (const field of STAMP_TRACKED_FIELDS) {
    entry[field] = canonicalize(pkg[field] ?? null);
  }
  return entry;
}

function buildManifestStamp(rootPkg, workspacePackages) {
  const packages = {
    '': buildStampEntry(rootPkg),
  };
  for (const [workspacePath, workspacePkg] of workspacePackages) {
    packages[workspacePath] = buildStampEntry(workspacePkg);
  }
  return canonicalize({
    schemaVersion: 1,
    packages,
  });
}

function compareManifestStamp(expectedStamp, nodeModulesRoot, errors) {
  const stampPath = path.join(nodeModulesRoot, 'node_modules', '.sanctuary-manifest-sync.json');
  const actualStamp = readJson(stampPath, 'manifest sync stamp', errors);
  if (!actualStamp) {
    return;
  }
  const expectedJson = JSON.stringify(expectedStamp);
  const actualJson = JSON.stringify(canonicalize(actualStamp));
  if (actualJson !== expectedJson) {
    errors.push(
      `manifest sync stamp drift (${stampPath}): allowScripts, overrides, or devEngines changed since node_modules was built`,
    );
  }
}

export function checkWorkspaceDepSync(rootDir = process.cwd(), options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const nodeModulesRoot = path.resolve(options.nodeModulesRoot ?? resolvedRoot);
  const requireStamp = Boolean(options.requireStamp);
  const errors = [];

  const rootPkg = readJson(path.join(resolvedRoot, 'package.json'), 'root package.json', errors);
  const lockfile = readJson(
    path.join(resolvedRoot, 'package-lock.json'),
    'package-lock.json',
    errors,
  );

  if (!rootPkg || !lockfile) {
    return { ok: false, errors, stamp: null };
  }

  if (!lockfile.packages || typeof lockfile.packages !== 'object') {
    errors.push('package-lock.json is missing lockfileVersion 2/3 packages map');
    return { ok: false, errors, stamp: null };
  }

  comparePackageEntry(rootPkg, lockfile.packages[''], '', errors);
  checkOverrides(rootPkg, lockfile.packages, errors);

  const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  const workspacePackages = [];
  for (const workspace of workspaces) {
    if (typeof workspace !== 'string' || workspace.includes('*')) {
      errors.push(`unsupported workspace pattern in root package.json: ${String(workspace)}`);
      continue;
    }
    const normalized = workspace.replace(/\\/g, '/').replace(/\/+$/, '');
    const workspacePkg = readJson(
      path.join(resolvedRoot, normalized, 'package.json'),
      `${normalized}/package.json`,
      errors,
    );
    if (workspacePkg) {
      workspacePackages.push([normalized, workspacePkg]);
      comparePackageEntry(workspacePkg, lockfile.packages[normalized], normalized, errors);
    }
  }

  const stamp = buildManifestStamp(rootPkg, workspacePackages);
  if (requireStamp && errors.length === 0) {
    compareManifestStamp(stamp, nodeModulesRoot, errors);
  }

  return { ok: errors.length === 0, errors, stamp };
}

export function writeWorkspaceDepSyncStamp(rootDir = process.cwd(), options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const nodeModulesRoot = path.resolve(options.nodeModulesRoot ?? resolvedRoot);
  const result = checkWorkspaceDepSync(resolvedRoot, { requireStamp: false });
  if (!result.ok) {
    return { ok: false, errors: result.errors, stampPath: null };
  }
  const nodeModulesDir = path.join(nodeModulesRoot, 'node_modules');
  if (!existsSync(nodeModulesDir)) {
    return {
      ok: false,
      errors: [`cannot write manifest sync stamp because node_modules is missing: ${nodeModulesDir}`],
      stampPath: null,
    };
  }
  const stampPath = path.join(nodeModulesDir, '.sanctuary-manifest-sync.json');
  writeFileSync(stampPath, `${JSON.stringify(result.stamp, null, 2)}\n`, 'utf8');
  return { ok: true, errors: [], stampPath };
}

function parseArgs(argv) {
  const options = {
    writeStamp: false,
    requireStamp: false,
    nodeModulesRoot: undefined,
    targetDir: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--write-stamp') {
      options.writeStamp = true;
    } else if (arg === '--require-stamp') {
      options.requireStamp = true;
    } else if (arg === '--node-modules-root') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('missing value for --node-modules-root');
      }
      options.nodeModulesRoot = value;
      index += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else if (options.targetDir === undefined) {
      options.targetDir = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (options.writeStamp && options.requireStamp) {
    throw new Error('--write-stamp and --require-stamp cannot be combined');
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`check-workspace-dep-sync: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const targetDir = options.targetDir ?? process.cwd();
  if (options.writeStamp) {
    const result = writeWorkspaceDepSyncStamp(targetDir, {
      nodeModulesRoot: options.nodeModulesRoot,
    });
    if (!result.ok) {
      for (const error of result.errors) {
        console.error(`check-workspace-dep-sync: ${error}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(`check-workspace-dep-sync: wrote manifest sync stamp (${result.stampPath})`);
    return;
  }

  const result = checkWorkspaceDepSync(targetDir, {
    requireStamp: options.requireStamp,
    nodeModulesRoot: options.nodeModulesRoot,
  });
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`check-workspace-dep-sync: ${error}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`check-workspace-dep-sync: package manifests match package-lock.json (${targetDir})`);
}

if (isMainModule(import.meta.url)) {
  main();
}
