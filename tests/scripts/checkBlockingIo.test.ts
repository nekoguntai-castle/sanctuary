// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('exempts only listed paths and still detects blocking calls elsewhere', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sanctuary-blocking-io-'));
  try {
    const script = 'scripts/check-blocking-io.mjs';
    for (const dir of ['scripts', 'server/src/config', 'gateway/src']) {
      await mkdir(join(root, dir), { recursive: true });
    }
    await copyFile(script, join(root, script));
    const run = () => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    await writeFile(join(root, 'server/src/config/packageInfo.ts'), 'readFileSync(path)');
    expect(run().status).toBe(0);
    await writeFile(join(root, 'gateway/src/packageInfo.ts'), 'readFileSync(path)');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('gateway/src/packageInfo.ts');
    expect(result.stderr).not.toContain('server/src/config/packageInfo.ts');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
