#!/usr/bin/env node
// CI helper for the backend-integration lanes.
//
// The Forgejo `services: postgres` health gate (`pg_isready`) reports ready as
// soon as Postgres accepts connections, which can precede the database being
// usable for `prisma migrate deploy`. The result is a race where migrate exits
// 0 but the schema is absent at test time (`table public.users does not
// exist`). This helper provides three primitives used by
// `scripts/ci/prepare-integration-db.sh` and the integration test step:
//
//   node check-integration-db.mjs wait           [--timeout=90]
//   node check-integration-db.mjs assert         [--table=users]
//   node check-integration-db.mjs tune-ephemeral
//   node check-integration-db.mjs ensure-db      --name=<db_name> [--template=<db_name>] [--recreate]
//
// `wait`           blocks until a real `SELECT 1` succeeds (or times out).
// `assert`         exits non-zero (with a clear ::error::) if `public.<table>` is
//                  missing — i.e. migrations did not land on the database the tests
//                  will actually connect to.
// `tune-ephemeral` disables crash-durability fsyncs on the guarded ephemeral test
//                  Postgres server (`fsync=off`, `synchronous_commit=off`,
//                  `full_page_writes=off`) via `ALTER SYSTEM` + `pg_reload_conf()`.
// `ensure-db`      creates an isolated test database (such as a shard database) on
//                  the guarded Postgres server, optionally cloning a pre-migrated
//                  template database in ~50ms instead of re-running Prisma migrations.
//
// The database URL is resolved exactly like the integration tests
// (`server/tests/integration/repositories/setup/database.ts`):
// `TEST_DATABASE_URL || DATABASE_URL`, so the assertion reflects what the
// tests see.

import { assertAllowedIntegrationDbTarget } from './integration-db-guard.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (const arg of argv) {
    const match = arg.match(/^--([^=]+)=(.*)$/);
    if (match) {
      out[match[1]] = match[2];
    } else if (arg.startsWith('--')) {
      out[arg.slice(2)] = true;
    } else {
      out._.push(arg);
    }
  }
  return out;
}

function resolveUrl() {
  const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error(
      '::error::check-integration-db: neither TEST_DATABASE_URL nor DATABASE_URL is set'
    );
    process.exit(2);
  }
  try {
    assertAllowedIntegrationDbTarget(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
  }
  return url;
}

function redact(url) {
  return url.replace(/(\/\/[^:/?#]+:)[^@]*@/, '$1***@');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectClient(url) {
  // Loaded lazily so the target guard can refuse a bad DATABASE_URL before any
  // driver is required; the quality lane runs the guard tests without `pg`.
  const { default: pgPkg } = await import('pg');
  const client = new pgPkg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  return client;
}

async function waitReady(url, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let attempt = 0;
  let lastError = 'unknown error';
  for (;;) {
    attempt += 1;
    let client;
    try {
      client = await connectClient(url);
      await client.query('SELECT 1');
      console.log(
        `check-integration-db: postgres ready after ${attempt} attempt(s) at ${redact(url)}`
      );
      await client.end();
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (client) {
        await client.end().catch(() => {});
      }
      if (Date.now() >= deadline) {
        console.error(
          `::error::check-integration-db: postgres not ready after ${timeoutSeconds}s ` +
            `(${attempt} attempts) at ${redact(url)}: ${lastError}`
        );
        process.exit(1);
      }
      await sleep(1000);
    }
  }
}

async function assertTable(url, table) {
  let client;
  try {
    client = await connectClient(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `::error::check-integration-db: cannot connect at ${redact(url)}: ${message}`
    );
    process.exit(1);
  }
  try {
    const { rows } = await client.query('SELECT to_regclass($1) AS reg', [`public.${table}`]);
    const present = rows[0] && rows[0].reg !== null;
    if (present) {
      console.log(`check-integration-db: schema OK — public.${table} exists at ${redact(url)}`);
      return;
    }
    console.error(
      `::error::check-integration-db: public.${table} is MISSING at ${redact(url)} ` +
        '— prisma migrate deploy did not land on this database'
    );
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

const DB_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;

async function tuneEphemeralServer(url) {
  let client;
  try {
    client = await connectClient(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `::error::check-integration-db: cannot connect at ${redact(url)}: ${message}`
    );
    process.exit(1);
  }
  try {
    // Ephemeral CI/test Postgres needs zero crash durability. All five settings
    // are SIGHUP-reloadable in PostgreSQL 16 (no server restart required) and
    // keep migrations, deletes, and commits purely in OS page cache.
    const statements = [
      'ALTER SYSTEM SET fsync = off',
      'ALTER SYSTEM SET synchronous_commit = off',
      'ALTER SYSTEM SET full_page_writes = off',
      "ALTER SYSTEM SET checkpoint_timeout = '30min'",
      "ALTER SYSTEM SET max_wal_size = '2GB'",
      'SELECT pg_reload_conf()',
    ];
    for (const sql of statements) {
      await client.query(sql);
    }
    console.log(
      `check-integration-db: tuned ephemeral Postgres (fsync=off, synchronous_commit=off, full_page_writes=off) at ${redact(url)}`
    );
  } catch (error) {
    // Non-superuser local Postgres roles cannot run ALTER SYSTEM; fall back
    // gracefully without failing the suite.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `check-integration-db: skipping ephemeral Postgres tuning at ${redact(url)}: ${message}`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function ensureDatabase(url, name, template = '', recreate = false) {
  if (!DB_NAME_RE.test(name)) {
    console.error(
      `::error::check-integration-db: invalid database name "${name}" (expected ^[a-z][a-z0-9_]{0,62}$)`
    );
    process.exit(2);
  }
  if (template && !DB_NAME_RE.test(template)) {
    console.error(
      `::error::check-integration-db: invalid template database name "${template}" (expected ^[a-z][a-z0-9_]{0,62}$)`
    );
    process.exit(2);
  }
  let client;
  try {
    client = await connectClient(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `::error::check-integration-db: cannot connect at ${redact(url)}: ${message}`
    );
    process.exit(1);
  }
  try {
    if (template) {
      // PostgreSQL refuses CREATE DATABASE ... TEMPLATE when the template has
      // active sessions; terminate any lingering sessions on the template DB.
      await client.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [template]
      );
    }
    const { rows } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rows.length > 0 && recreate) {
      await client.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [name]
      );
      await client.query(`DROP DATABASE IF EXISTS "${name}"`);
    }
    if (rows.length === 0 || recreate) {
      const createSql = template
        ? `CREATE DATABASE "${name}" TEMPLATE "${template}"`
        : `CREATE DATABASE "${name}"`;
      try {
        await client.query(createSql);
        const suffix = template ? ` from template ${template}` : '';
        console.log(`check-integration-db: created database ${name}${suffix} at ${redact(url)}`);
      } catch (error) {
        if (
          !recreate &&
          error &&
          typeof error === 'object' &&
          'code' in error &&
          (error.code === '42P04' || error.code === '23505')
        ) {
          console.log(`check-integration-db: database ${name} already exists at ${redact(url)}`);
        } else {
          throw error;
        }
      }
    } else {
      console.log(`check-integration-db: database ${name} already exists at ${redact(url)}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `::error::check-integration-db: failed to ensure database ${name} at ${redact(url)}: ${message}`
    );
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

const args = parseArgs(process.argv.slice(3));
const command = process.argv[2];
const url = resolveUrl();

if (command === 'wait') {
  await waitReady(url, Number(args.timeout ?? 90));
} else if (command === 'assert') {
  await assertTable(url, String(args.table ?? 'users'));
} else if (command === 'tune-ephemeral') {
  await tuneEphemeralServer(url);
} else if (command === 'ensure-db') {
  if (args._.length > 0) {
    console.error(
      `::error::check-integration-db: unexpected positional argument(s) for ensure-db: ${args._.join(' ')} (use --name=<db>)`
    );
    process.exit(2);
  }
  await ensureDatabase(
    url,
    typeof args.name === 'string' ? args.name : '',
    typeof args.template === 'string' ? args.template : '',
    args.recreate === true
  );
} else {
  console.error(
    'Usage: check-integration-db.mjs <wait|assert|tune-ephemeral|ensure-db> [--timeout=N] [--table=NAME] [--name=DB] [--template=DB] [--recreate]'
  );
  process.exit(2);
}
