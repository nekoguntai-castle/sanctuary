import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkWorkspaceDepSync,
  writeWorkspaceDepSyncStamp,
} from '../../scripts/ci/check-workspace-dep-sync.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function withFixture(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sanctuary-dep-sync-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJson(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function createSyncedWorkspaceFixture(dir) {
  mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  writeJson(path.join(dir, 'package.json'), {
    name: 'fixture-root',
    workspaces: ['shared', 'server', 'gateway'],
    engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
    devEngines: { runtime: { name: 'node', version: '>=24 <25', onFail: 'error' } },
    allowScripts: { esbuild: true, usb: false },
    scripts: { test: 'vitest' },
    dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
    devDependencies: { vitest: '4.0.0' },
    overrides: { axios: '1.21.1' },
  });
  writeJson(path.join(dir, 'shared/package.json'), {
    name: '@fixture/shared',
    devDependencies: { typescript: '6.0.0', '@types/node': '24.0.0' },
  });
  writeJson(path.join(dir, 'server/package.json'), {
    name: '@fixture/server',
    engines: { node: '>=24 <25' },
    dependencies: { express: '^5.0.0' },
    optionalDependencies: { fsevents: '^2.0.0' },
  });
  writeJson(path.join(dir, 'gateway/package.json'), {
    name: '@fixture/gateway',
    engines: { node: '>=24 <25' },
    dependencies: { ws: '^8.0.0' },
    peerDependencies: { node: '^24.0.0' },
  });
  writeJson(path.join(dir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'fixture-root',
        workspaces: ['shared', 'server', 'gateway'],
        engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
        dependencies: { dotenv: '17.0.0', zod: '4.0.0' },
        devDependencies: { vitest: '4.0.0' },
      },
      shared: {
        name: '@fixture/shared',
        devDependencies: { '@types/node': '24.0.0', typescript: '6.0.0' },
      },
      server: {
        name: '@fixture/server',
        engines: { node: '>=24 <25' },
        dependencies: { express: '^5.0.0' },
        optionalDependencies: { fsevents: '^2.0.0' },
      },
      gateway: {
        name: '@fixture/gateway',
        engines: { node: '>=24 <25' },
        dependencies: { ws: '^8.0.0' },
        peerDependencies: { node: '^24.0.0' },
      },
      'node_modules/axios': {
        version: '1.21.1',
      },
    },
  });
}

test('real repository root, docs/site, and llm-egress-proxy pass dep-sync check', () => {
  for (const rel of ['.', 'docs/site', 'llm-egress-proxy']) {
    const result = checkWorkspaceDepSync(path.join(REPO_ROOT, rel));
    assert.equal(result.ok, true, `expected ${rel} to pass, got: ${result.errors.join('; ')}`);
  }
});

test('passes when only scripts or key ordering differ from package-lock.json and stamp matches', () => {
  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    const written = writeWorkspaceDepSyncStamp(dir);
    assert.equal(written.ok, true, written.errors.join('; '));

    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server', 'gateway'],
      engines: { npm: '>=12.0.2 <13', node: '>=24 <25' },
      devEngines: { runtime: { onFail: 'error', version: '>=24 <25', name: 'node' } },
      allowScripts: { usb: false, esbuild: true },
      scripts: { test: 'vitest --run', extra: 'echo ok' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
      overrides: { axios: '1.21.1' },
    });
    const result = checkWorkspaceDepSync(dir, { requireStamp: true });
    assert.equal(result.ok, true, result.errors.join('; '));
  });
});

test('fails closed on root, server, gateway, or shared dependency, engines, bundledDependencies, or name drift', () => {
  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'server/package.json'), {
      name: '@fixture/server',
      engines: { node: '>=24 <25' },
      dependencies: { express: '^5.1.0' },
      optionalDependencies: { fsevents: '^2.0.0' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /server\.dependencies/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'gateway/package.json'), {
      name: '@fixture/gateway',
      engines: { node: '>=24 <25' },
      dependencies: { ws: '^8.0.0' },
      peerDependencies: { node: '^22.0.0' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /gateway\.peerDependencies/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'shared/package.json'), {
      name: '@fixture/shared-renamed',
      devDependencies: { typescript: '6.0.0', '@types/node': '24.0.0' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /shared\.name/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'server/package.json'), {
      name: '@fixture/server',
      engines: { node: '>=22 <25' },
      dependencies: { express: '^5.0.0' },
      optionalDependencies: { fsevents: '^2.0.0' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /server\.engines/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'server/package.json'), {
      name: '@fixture/server',
      engines: { node: '>=24 <25' },
      bundledDependencies: ['express'],
      dependencies: { express: '^5.0.0' },
      optionalDependencies: { fsevents: '^2.0.0' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /server\.bundledDependencies/);
  });
});

test('fails closed on workspaces or overrides drift', () => {
  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server'],
      engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
      overrides: { axios: '1.21.1' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /root\.workspaces/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server', 'gateway'],
      engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
      overrides: { axios: '1.22.0' },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /root\.overrides\["axios"\]=1\.22\.0 drifted/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server', 'gateway'],
      engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
      overrides: { axios: { qs: '6.17.1' } },
    });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /non-exact or nested spec/);
  });
});

test('fails closed under --require-stamp on missing stamp, allowScripts change, overrides deletion, or devEngines drift', () => {
  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    const missing = checkWorkspaceDepSync(dir, { requireStamp: true });
    assert.equal(missing.ok, false);
    assert.match(missing.errors[0], /missing manifest sync stamp/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    assert.equal(writeWorkspaceDepSyncStamp(dir).ok, true);
    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server', 'gateway'],
      engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
      devEngines: { runtime: { name: 'node', version: '>=24 <25', onFail: 'error' } },
      allowScripts: { esbuild: true, usb: true },
      scripts: { test: 'vitest' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
      overrides: { axios: '1.21.1' },
    });
    const result = checkWorkspaceDepSync(dir, { requireStamp: true });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /manifest sync stamp drift/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    assert.equal(writeWorkspaceDepSyncStamp(dir).ok, true);
    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server', 'gateway'],
      engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
      devEngines: { runtime: { name: 'node', version: '>=24 <25', onFail: 'error' } },
      allowScripts: { esbuild: true, usb: false },
      scripts: { test: 'vitest' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
    });
    const result = checkWorkspaceDepSync(dir, { requireStamp: true });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /manifest sync stamp drift/);
  });

  withFixture((dir) => {
    createSyncedWorkspaceFixture(dir);
    assert.equal(writeWorkspaceDepSyncStamp(dir).ok, true);
    writeJson(path.join(dir, 'package.json'), {
      name: 'fixture-root',
      workspaces: ['shared', 'server', 'gateway'],
      engines: { node: '>=24 <25', npm: '>=12.0.2 <13' },
      devEngines: { runtime: { name: 'node', version: '>=22 <25', onFail: 'error' } },
      allowScripts: { esbuild: true, usb: false },
      scripts: { test: 'vitest' },
      dependencies: { zod: '4.0.0', dotenv: '17.0.0' },
      devDependencies: { vitest: '4.0.0' },
      overrides: { axios: '1.21.1' },
    });
    const result = checkWorkspaceDepSync(dir, { requireStamp: true });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /manifest sync stamp drift/);
  });
});

test('supports checking stamp under an external --node-modules-root directory', () => {
  withFixture((dir) => {
    const manifestRoot = path.join(dir, 'isolated');
    const cacheRoot = path.join(dir, 'cached');
    createSyncedWorkspaceFixture(manifestRoot);
    mkdirSync(path.join(cacheRoot, 'node_modules'), { recursive: true });
    assert.equal(
      writeWorkspaceDepSyncStamp(manifestRoot, { nodeModulesRoot: cacheRoot }).ok,
      true,
    );
    assert.equal(
      checkWorkspaceDepSync(manifestRoot, {
        requireStamp: true,
        nodeModulesRoot: cacheRoot,
      }).ok,
      true,
    );
  });
});

test('fails closed when package-lock.json is missing', () => {
  withFixture((dir) => {
    writeJson(path.join(dir, 'package.json'), { name: 'solo' });
    const result = checkWorkspaceDepSync(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /missing package-lock\.json/);
  });
});
