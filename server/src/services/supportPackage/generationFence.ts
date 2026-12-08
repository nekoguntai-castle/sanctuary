/**
 * Support-package generation fence
 *
 * Set when a timed-out collector cannot prove it released its resources. From
 * then on this process cannot guarantee that late collector work stays out of
 * a later package, so generation is refused until the process restarts.
 *
 * The latch intentionally has no reset. It lives in its own module so health
 * reporting can read it without loading the collectors.
 */
import { createLogger } from '../../utils/logger';

const log = createLogger('SUPPORT_PKG:FENCE');

export const SUPPORT_PACKAGE_GENERATION_FENCED = 'support_package_generation_fenced';

let fenced = false;

/**
 * Latch the fence. Logs once, naming the first collector that failed to
 * quiesce; collector names are code constants, never user data.
 */
export function fenceSupportPackageGeneration(collector: string): void {
  if (fenced) return;
  fenced = true;
  log.error('Support package generation fenced; restart the API service to clear', {
    collector,
    code: 'collector_quiescence_failed',
  });
}

export function isSupportPackageGenerationFenced(): boolean {
  return fenced;
}
