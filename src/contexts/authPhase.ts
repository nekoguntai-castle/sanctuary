import type { User } from '../types';
import type { AuthPhase, SessionProbe, TwoFactorPending } from './userContextTypes';

interface AuthPhaseInputs {
  sessionProbe: SessionProbe;
  user: User | null;
  isSubmitting: boolean;
  twoFactorPending: TwoFactorPending | null;
}

/**
 * The one place that decides which auth phase the tab is in.
 *
 * Order matters. While the session is being read from the server nothing else
 * is known, so the probe wins. A signed-in user wins over a submit that is
 * still unwinding. A submit wins over the pending second factor, because
 * verifying the code is itself a submit.
 */
export function deriveAuthPhase({
  sessionProbe,
  user,
  isSubmitting,
  twoFactorPending,
}: AuthPhaseInputs): AuthPhase {
  if (sessionProbe !== 'settled') return sessionProbe;
  if (user) return 'authenticated';
  if (isSubmitting) return 'submitting';
  if (twoFactorPending) return 'pending2FA';
  return 'anonymous';
}

/** True while the session is being read from the server (boot or resync). */
export function isSessionProbePhase(phase: AuthPhase): boolean {
  return phase === 'booting' || phase === 'resyncing';
}
