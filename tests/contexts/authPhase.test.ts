import { describe, expect, it } from 'vitest';
import { deriveAuthPhase, isSessionProbePhase } from '../../src/contexts/authPhase';
import type { AuthPhase } from '../../src/contexts/userContextTypes';
import type { User } from '../../src/types';

const user = { id: 'user-1' } as User;
const pending = { tempToken: 'temp-1' };
const idle = { sessionProbe: 'settled', user: null, isSubmitting: false, twoFactorPending: null } as const;

describe('deriveAuthPhase', () => {
  it.each<[string, Parameters<typeof deriveAuthPhase>[0], AuthPhase]>([
    ['the boot probe', { ...idle, sessionProbe: 'booting' }, 'booting'],
    ['a resync, even with a submit in flight', { ...idle, sessionProbe: 'resyncing', isSubmitting: true }, 'resyncing'],
    ['a resync, even with a stale user', { ...idle, sessionProbe: 'resyncing', user }, 'resyncing'],
    ['a signed-in user', { ...idle, user }, 'authenticated'],
    ['a signed-in user whose submit is unwinding', { ...idle, user, isSubmitting: true }, 'authenticated'],
    ['a credential submit', { ...idle, isSubmitting: true }, 'submitting'],
    ['a second-factor verification', { ...idle, isSubmitting: true, twoFactorPending: pending }, 'submitting'],
    ['an awaited second factor', { ...idle, twoFactorPending: pending }, 'pending2FA'],
    ['nothing at all', idle, 'anonymous'],
  ])('reports %s', (_name, inputs, expected) => {
    expect(deriveAuthPhase(inputs)).toBe(expected);
  });
});

describe('isSessionProbePhase', () => {
  it.each<[AuthPhase, boolean]>([
    ['booting', true],
    ['resyncing', true],
    ['anonymous', false],
    ['submitting', false],
    ['pending2FA', false],
    ['authenticated', false],
  ])('%s -> %s', (phase, expected) => {
    expect(isSessionProbePhase(phase)).toBe(expected);
  });
});
