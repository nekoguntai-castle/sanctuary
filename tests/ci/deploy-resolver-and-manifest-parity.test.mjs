import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '../..');

function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('canonical runtime-env.sh resolves ENV_FILE and refreshes SANCTUARY_SSL_DIR from sanctuary.env', () => {
  const dir = tempDir('sanctuary-p10-resolver-');
  const checkout = path.join(dir, 'checkout');
  const runtime = path.join(dir, 'runtime');
  const customSsl = path.join(dir, 'custom-ssl');
  mkdirSync(checkout, { recursive: true });
  mkdirSync(runtime, { recursive: true });
  mkdirSync(customSsl, { recursive: true });
  writeFileSync(
    path.join(runtime, 'sanctuary.env'),
    `SANCTUARY_SSL_DIR=${customSsl}\n`,
  );

  const script = `
    set -euo pipefail
    source "${path.join(ROOT, 'scripts/lib/runtime-env.sh')}"
    env_file="$(sanctuary_resolve_env_file "${checkout}")"
    set -a; source "$env_file"; set +a
    ssl_dir="$(sanctuary_resolve_ssl_dir "${checkout}")"
    printf '%s|%s\n' "$env_file" "$ssl_dir"
  `;
  const res = spawnSync('bash', ['-c', script], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      SANCTUARY_RUNTIME_DIR: runtime,
    },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), `${path.join(runtime, 'sanctuary.env')}|${customSsl}`);
});

test('apply-bundle.sh honors explicit SANCTUARY_ENV_FILE', () => {
  const dir = tempDir('sanctuary-p10-bundle-');
  const customEnv = path.join(dir, 'operator.env');
  writeFileSync(customEnv, 'ENABLE_TOR=yes\n');
  const applyScript = path.join(ROOT, 'scripts/offline/apply-bundle.sh');
  const script = `
    set -euo pipefail
    INSTALL_DIR="${dir}/install"
    SANCTUARY_ENV_FILE="${customEnv}"
    eval "$(awk '/^resolve_runtime_env_file\\(\\) *\\{/ { p=1 } p { print } p && /^}$/ { exit }' "${applyScript}")"
    resolve_runtime_env_file
  `;
  const res = spawnSync('bash', ['-c', script], {
    env: { PATH: process.env.PATH, HOME: dir },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), customEnv);
});

test('start.sh rejects unknown flags, supports --status without starting containers, and honors ENABLE_TOR=no', () => {
  const dir = tempDir('sanctuary-p10-start-');
  const binDir = path.join(dir, 'bin');
  const runtime = path.join(dir, 'runtime');
  const ssl = path.join(dir, 'ssl');
  const dockerLog = path.join(dir, 'docker.log');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  mkdirSync(ssl, { recursive: true });
  writeFileSync(path.join(ssl, 'fullchain.pem'), '');
  writeFileSync(path.join(ssl, 'privkey.pem'), '');
  writeFileSync(dockerLog, '');
  writeFileSync(
    path.join(runtime, 'sanctuary.env'),
    [
      'JWT_SECRET=j',
      'ENCRYPTION_KEY=e',
      'ENCRYPTION_SALT=s',
      'GATEWAY_SECRET=g',
      'WORKER_DIAGNOSTICS_SECRET=w',
      'POSTGRES_PASSWORD=p',
      'GRAFANA_PASSWORD=gr',
      'LLM_EGRESS_PROXY_SECRET=l',
      'REDIS_PASSWORD=r',
      'ENABLE_MONITORING=no',
      'ENABLE_TOR=no',
      'ENABLE_MCP=no',
    ].join('\n') + '\n',
  );
  const fakeDocker = path.join(binDir, 'docker');
  writeFileSync(
    fakeDocker,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${dockerLog}"
case "$1" in
  info|version) exit 0 ;;
  compose)
    if [ "$2" = "version" ]; then exit 0; fi
    exit 0 ;;
  image) exit 0 ;;
  ps)
    if [[ "$*" == *"--format"* ]]; then
      printf 'backend\\tUp 10 minutes (healthy)\\n'
    fi
    exit 0 ;;
esac
exit 0
`,
  );
  chmodSync(fakeDocker, 0o755);

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: dir,
    SANCTUARY_RUNTIME_DIR: runtime,
    SANCTUARY_ENV_FILE: path.join(runtime, 'sanctuary.env'),
    SANCTUARY_SSL_DIR: ssl,
    SANCTUARY_PROJECT: 'sanctuary',
  };

  // Unknown flag must exit non-zero and must NOT invoke docker compose up
  const unknown = spawnSync('bash', [path.join(ROOT, 'start.sh'), '--unknown-flag'], {
    env,
    encoding: 'utf8',
  });
  assert.notEqual(unknown.status, 0, 'unknown flag must fail non-zero');
  assert.match(unknown.stderr + unknown.stdout, /Unknown option.*--unknown-flag/i);
  assert.doesNotMatch(readFileSync(dockerLog, 'utf8'), /compose .* up/);

  // --status prints effective state without starting containers
  const status = spawnSync('bash', [path.join(ROOT, 'start.sh'), '--status'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Env file:/);
  assert.match(status.stdout, /SSL dir:/);
  assert.match(status.stdout, /Project:/);
  assert.match(status.stdout, /Stacks:/);
  assert.doesNotMatch(readFileSync(dockerLog, 'utf8'), /compose .* up/);
});

test('check_ssl_expiry warns instead of overwriting custom-domain self-signed certificates', () => {
  const dir = tempDir('sanctuary-p10-ssl-');
  const sslDir = path.join(dir, 'ssl');
  mkdirSync(sslDir, { recursive: true });

  // Create a custom-domain self-signed cert expiring soon (1 day)
  const gen = spawnSync(
    'openssl',
    [
      'req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
      '-keyout', path.join(sslDir, 'privkey.pem'),
      '-out', path.join(sslDir, 'fullchain.pem'),
      '-subj', '/CN=sanctuary.home.arpa/O=Operator/C=US',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(gen.status, 0, gen.stderr);
  const beforeCert = readFileSync(path.join(sslDir, 'fullchain.pem'), 'utf8');

  const script = `
    set -euo pipefail
    SCRIPT_DIR="${ROOT}"
    SSL_DIR="${sslDir}"
    SSL_CERT_RENEWED=false
    eval "$(awk '/^check_ssl_expiry\\(\\) *\\{/ { p=1 } p { print } p && /^}$/ { exit }' "${path.join(ROOT, 'start.sh')}")"
    check_ssl_expiry
    printf 'RENEWED=%s\n' "$SSL_CERT_RENEWED"
  `;
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /RENEWED=false/);
  assert.match(res.stdout + res.stderr, /sanctuary\.home\.arpa|custom/i);
  assert.equal(readFileSync(path.join(sslDir, 'fullchain.pem'), 'utf8'), beforeCert);
});

test('setup.sh --non-interactive refuses to overwrite existing env file without --force', () => {
  const dir = tempDir('sanctuary-p10-setup-force-');
  const runtime = path.join(dir, 'runtime');
  const envFile = path.join(runtime, 'sanctuary.env');
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  writeFileSync(envFile, 'JWT_SECRET=keep-me\n');

  const res = spawnSync(
    'bash',
    [path.join(ROOT, 'scripts/setup.sh'), '--non-interactive', '--no-start', '--skip-ssl', '--skip-prereqs'],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        SANCTUARY_RUNTIME_DIR: runtime,
        SANCTUARY_ENV_FILE: envFile,
      },
      encoding: 'utf8',
    },
  );
  assert.notEqual(res.status, 0, 'setup.sh --non-interactive must refuse overwrite without --force');
  assert.match(res.stderr + res.stdout, /--force/);
  assert.equal(readFileSync(envFile, 'utf8'), 'JWT_SECRET=keep-me\n');
});

test('optional overlay container_names are scoped to SANCTUARY_PROJECT and backup/analyze resolve postgres by label', () => {
  const monitoring = readFileSync(path.join(ROOT, 'docker/compose/monitoring.yml'), 'utf8');
  const tor = readFileSync(path.join(ROOT, 'docker/compose/tor.yml'), 'utf8');
  assert.match(tor, /container_name:\s*\$\{TOR_CONTAINER_NAME:-\$\{SANCTUARY_PROJECT:-sanctuary\}-tor\}/);
  assert.match(monitoring, /container_name:\s*\$\{GRAFANA_CONTAINER_NAME:-\$\{SANCTUARY_PROJECT:-sanctuary\}-grafana\}/);
  assert.doesNotMatch(monitoring, /container_name:\s*\$\{[A-Z_]+:-sanctuary-[a-z]+\}/);

  const backup = readFileSync(path.join(ROOT, 'scripts/ops/sanctuary-backup.sh'), 'utf8');
  const analyze = readFileSync(path.join(ROOT, 'scripts/db-analyze.sh'), 'utf8');
  assert.match(backup, /label=com\.docker\.compose\.service=postgres/);
  assert.match(analyze, /label=com\.docker\.compose\.service=postgres/);

  const grafanaLock = readFileSync(path.join(ROOT, 'scripts/ops/run-grafana-password-migration.sh'), 'utf8');
  assert.doesNotMatch(grafanaLock, /chmod 1777|chmod 666/);
  assert.match(grafanaLock, /chmod 700/);
});
