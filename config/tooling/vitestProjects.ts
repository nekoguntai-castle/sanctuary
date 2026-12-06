import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic static classifier that splits root Vitest test files into
 * disjoint projects so pure-Node tests never pay jsdom/React/setup overhead
 * and transitively mock-free tests share a worker context (`isolate: false`).
 *
 * Any test file that uses `vi.mock`, `vi.doMock`, `vi.unmock`,
 * `vi.resetModules`, `vi.stubGlobal`, `vi.stubEnv`, or defines properties on
 * global browser/Node singletons (directly or via any relative helper under
 * `tests/`) is automatically placed in an isolated project (`isolate: true`).
 * That guarantees zero manual allowlist drift as tests are added or edited.
 */

const NODE_ONLY_EXCLUDED_PREFIXES = [
  'tests/components/',
  'tests/hooks/',
  'tests/contexts/',
  'tests/pages/',
  'tests/themes/',
  'tests/api/',
  'tests/app/',
  'tests/providers/',
  'tests/integration/',
] as const;

const EXPLICIT_DOM_FILES = new Set<string>([
  'tests/setupApiStubs.test.ts',
  'tests/App.branches.test.tsx',
  'tests/index.branches.test.tsx',
]);

const DOM_REFERENCE_RE =
  /\b(document|window|localStorage|sessionStorage|navigator|HTMLElement|HTMLDialogElement|HTMLCanvasElement|HTMLInputElement|render\(|screen\.|@testing-library|jsdom|ReactDOM|AudioContext|BroadcastChannel|ResizeObserver|IntersectionObserver|matchMedia|fireEvent|userEvent|act\(|DOMParser|CustomEvent|MouseEvent|KeyboardEvent|FileReader|Blob|URL\.createObjectURL)\b/;

const ISOLATION_TRIGGER_RE =
  /\bvi\.(mock|doMock|unmock|resetModules|stubGlobal|stubEnv)\b|process\.env\.|Object\.defineProperty\(\s*(window|global|globalThis|document|navigator|process)\b/;

const RELATIVE_IMPORT_RE = /(?:from|import)\s*['"](\.\.?\/[^'"]+)['"]/g;
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx'];

const EXCLUDED_TEST_FILES = new Set<string>([
  'tests/integration/ledgerEmulator.integration.test.ts',
  'tests/integration/trezorEmulator.integration.test.ts',
  'tests/integration/jadeEmulator.integration.test.ts',
]);

export interface ClassifiedFrontendProjects {
  nodeShared: string[];
  nodeIsolated: string[];
  domShared: string[];
  domIsolated: string[];
}

function collectTestFiles(rootDir: string, currentDir: string, out: string[]): void {
  if (!fs.existsSync(currentDir)) return;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'e2e') continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (
        (rel.endsWith('.test.ts') ||
          rel.endsWith('.test.tsx') ||
          rel === 'tests/ci/verify-jade-junit.test.mjs') &&
        !EXCLUDED_TEST_FILES.has(rel)
      ) {
        out.push(rel);
      }
    }
  }
}

function resolveRelativeTestImport(
  repoRoot: string,
  fromRelPath: string,
  specifier: string,
): string | null {
  const dir = path.posix.dirname(fromRelPath);
  const resolvedBase = path.posix.normalize(path.posix.join(dir, specifier));
  if (!resolvedBase.startsWith('tests/')) return null;
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${resolvedBase}${suffix}`;
    const candidateAbs = path.join(repoRoot, candidate);
    if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
      return candidate;
    }
  }
  return null;
}

function createIsolationChecker(repoRoot: string): (relPath: string) => boolean {
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();

  const requiresIsolation = (relPath: string): boolean => {
    const cached = memo.get(relPath);
    if (cached !== undefined) return cached;
    if (visiting.has(relPath)) return false;

    const absPath = path.join(repoRoot, relPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      memo.set(relPath, false);
      return false;
    }

    visiting.add(relPath);
    let result = false;
    try {
      const source = fs.readFileSync(absPath, 'utf8');
      if (ISOLATION_TRIGGER_RE.test(source)) {
        result = true;
      } else {
        for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
          const candidate = resolveRelativeTestImport(repoRoot, relPath, match[1]);
          if (candidate && requiresIsolation(candidate)) {
            result = true;
            break;
          }
        }
      }
    } finally {
      visiting.delete(relPath);
    }

    memo.set(relPath, result);
    return result;
  };

  return requiresIsolation;
}

function isPureNodeTest(repoRoot: string, relPath: string): boolean {
  if (relPath.endsWith('.tsx') || EXPLICIT_DOM_FILES.has(relPath)) {
    return false;
  }
  for (const prefix of NODE_ONLY_EXCLUDED_PREFIXES) {
    if (relPath.startsWith(prefix)) {
      return false;
    }
  }
  const source = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
  return !DOM_REFERENCE_RE.test(source);
}

export function classifyFrontendTestProjects(repoRoot: string): ClassifiedFrontendProjects {
  const files: string[] = [];
  collectTestFiles(repoRoot, path.join(repoRoot, 'tests'), files);
  files.sort();

  const requiresIsolation = createIsolationChecker(repoRoot);
  const nodeShared: string[] = [];
  const nodeIsolated: string[] = [];
  const domShared: string[] = [];
  const domIsolated: string[] = [];

  for (const file of files) {
    const isolated = requiresIsolation(file);
    if (isPureNodeTest(repoRoot, file)) {
      if (isolated) nodeIsolated.push(file);
      else nodeShared.push(file);
    } else if (isolated) {
      domIsolated.push(file);
    } else {
      domShared.push(file);
    }
  }

  return { nodeShared, nodeIsolated, domShared, domIsolated };
}
