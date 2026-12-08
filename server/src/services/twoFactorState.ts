/**
 * Two-factor state of a user row.
 *
 * The row stores the state as a column combination, so it is derived in one
 * place instead of at each reader:
 *
 * | twoFactorEnabled | twoFactorSecret | state           |
 * |------------------|-----------------|-----------------|
 * | false            | absent          | `off`           |
 * | false            | present         | `pending_setup` |
 * | true             | present         | `on`            |
 * | true             | absent          | `corrupt`       |
 *
 * `pending_setup` is a started but unconfirmed enrolment: password login is
 * still single-factor. `corrupt` cannot be produced by the compare-and-set
 * transitions in userRepository; it can only arrive from outside them (a
 * hand-edited row or an imported backup). It claims a second factor that
 * cannot be checked, so authentication must fail closed on it. Recovery is
 * the host-side `scripts/reset-user-2fa.sh`.
 *
 * An empty secret counts as absent. Backup codes do not change the state:
 * they are only ever usable alongside an enrolled secret.
 */
export type TwoFactorState = 'off' | 'pending_setup' | 'on' | 'corrupt';

export interface TwoFactorStateFields {
  twoFactorEnabled?: boolean | null;
  twoFactorSecret?: string | null;
}

export function getTwoFactorState(user: TwoFactorStateFields): TwoFactorState {
  const hasSecret = typeof user.twoFactorSecret === 'string' && user.twoFactorSecret.length > 0;
  if (user.twoFactorEnabled === true) return hasSecret ? 'on' : 'corrupt';
  return hasSecret ? 'pending_setup' : 'off';
}

/** Narrowing form of `getTwoFactorState(user) === 'on'`. */
export function hasActiveTwoFactor<T extends TwoFactorStateFields>(
  user: T,
): user is T & { twoFactorEnabled: true; twoFactorSecret: string } {
  return getTwoFactorState(user) === 'on';
}

/**
 * 2FA is switched on for the account, whether or not its secret is usable.
 * Management endpoints gate on this so an authenticated user can still turn a
 * `corrupt` enrolment off with a backup code.
 */
export function isTwoFactorSwitchedOn(user: TwoFactorStateFields): boolean {
  const state = getTwoFactorState(user);
  return state === 'on' || state === 'corrupt';
}
