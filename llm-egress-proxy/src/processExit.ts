type ExitCode = 0 | 1;

export function exitNow(code: ExitCode): never {
  process.exit(code);
}
