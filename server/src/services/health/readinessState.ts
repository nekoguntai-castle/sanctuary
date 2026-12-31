/**
 * Process Readiness / Draining State
 *
 * Explicit process-level draining latch so readiness probes immediately return
 * 503 once graceful shutdown begins.
 */

let draining = false;

export function markServerDraining(): void {
  draining = true;
}

export function isServerDraining(): boolean {
  return draining;
}

export function resetServerDraining(): void {
  draining = false;
}
