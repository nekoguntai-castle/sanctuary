import { statSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import baseConfig from './vitest.config';

/**
 * Deterministic LPT (largest-file-first) shard bin-packing sequencer.
 * Replaces Vitest's SHA-1 hash slice so heavy test files never cluster into
 * a single tail-straggler shard, while guaranteeing an exact partition.
 */
class WeightedShardSequencer extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard || shard.count <= 0) return files;
    const { index, count } = shard;
    const weighted = files.map((spec) => {
      let size = 1;
      try {
        size = Math.max(1, statSync(spec.moduleId).size);
      } catch {
        size = 1;
      }
      // Weight isolated jsdom specs higher than shared/node specs so all 6
      // shards finish together without an isolated-DOM tail straggler.
      const projectName = spec.project.name;
      const projectOverhead =
        projectName === 'dom-isolated'
          ? 12_000
          : projectName === 'dom-shared' || projectName === 'node-isolated'
            ? 2_500
            : 500;
      return { spec, size: size + projectOverhead, key: spec.moduleId };
    });
    weighted.sort((a, b) => b.size - a.size || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const binWeights = new Array<number>(count).fill(0);
    const bins: TestSpecification[][] = Array.from({ length: count }, () => []);
    for (const item of weighted) {
      let minBin = 0;
      for (let i = 1; i < count; i += 1) {
        if (binWeights[i] < binWeights[minBin]) minBin = i;
      }
      binWeights[minBin] += item.size;
      bins[minBin].push(item.spec);
    }
    return bins[index - 1] ?? [];
  }
}

const base = baseConfig as {
  test?: {
    coverage?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

const baseTest = base.test ?? {};
const baseCoverage =
  typeof baseTest.coverage === 'object' && baseTest.coverage !== null
    ? baseTest.coverage
    : {};
const reportsDirectory =
  process.env.SANCTUARY_FRONTEND_COVERAGE_REPORTS_DIR ??
  './coverage-shards/shard-local';

export default defineConfig({
  ...base,
  test: {
    ...baseTest,
    sequence: {
      sequencer: WeightedShardSequencer,
    },
    coverage: {
      ...baseCoverage,
      reporter: ['json-summary'],
      reportsDirectory,
      thresholds: {
        branches: 0,
        functions: 0,
        lines: 0,
        statements: 0,
      },
    },
    outputFile: {},
    reporters: ['dot', 'blob'],
    teardownTimeout: 60_000,
  },
});
