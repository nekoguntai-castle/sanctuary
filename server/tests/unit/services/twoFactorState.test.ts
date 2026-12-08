import { describe, expect, it } from 'vitest';
import {
  getTwoFactorState,
  hasActiveTwoFactor,
  isTwoFactorSwitchedOn,
  type TwoFactorState,
} from '../../../src/services/twoFactorState';

describe('getTwoFactorState', () => {
  const enabledValues = [true, false, null, undefined] as const;
  const secretValues = ['encrypted-secret', '', null, undefined] as const;

  it('classifies the full column truth table', () => {
    const expected = (enabled: boolean | null | undefined, secret: string | null | undefined): TwoFactorState => {
      const hasSecret = secret === 'encrypted-secret';
      if (enabled === true) return hasSecret ? 'on' : 'corrupt';
      return hasSecret ? 'pending_setup' : 'off';
    };
    const seen = new Set<TwoFactorState>();
    for (const twoFactorEnabled of enabledValues) {
      for (const twoFactorSecret of secretValues) {
        const state = getTwoFactorState({ twoFactorEnabled, twoFactorSecret });
        expect(state, JSON.stringify({ twoFactorEnabled, twoFactorSecret })).toBe(expected(twoFactorEnabled, twoFactorSecret));
        seen.add(state);
      }
    }
    expect([...seen].sort()).toEqual(['corrupt', 'off', 'on', 'pending_setup']);
  });

  it('names each state from its defining row', () => {
    expect(getTwoFactorState({ twoFactorEnabled: false, twoFactorSecret: null })).toBe('off');
    expect(getTwoFactorState({ twoFactorEnabled: false, twoFactorSecret: 's' })).toBe('pending_setup');
    expect(getTwoFactorState({ twoFactorEnabled: true, twoFactorSecret: 's' })).toBe('on');
    expect(getTwoFactorState({ twoFactorEnabled: true, twoFactorSecret: null })).toBe('corrupt');
    expect(getTwoFactorState({})).toBe('off');
  });

  it('ignores backup codes: they never stand in for a secret', () => {
    const row = { twoFactorEnabled: true, twoFactorSecret: null, twoFactorBackupCodes: '[{"hash":"x"}]' };
    expect(getTwoFactorState(row)).toBe('corrupt');
  });

  it('derives the two reader predicates from the state', () => {
    for (const twoFactorEnabled of enabledValues) {
      for (const twoFactorSecret of secretValues) {
        const row = { twoFactorEnabled, twoFactorSecret };
        const state = getTwoFactorState(row);
        expect(hasActiveTwoFactor(row)).toBe(state === 'on');
        expect(isTwoFactorSwitchedOn(row)).toBe(state === 'on' || state === 'corrupt');
      }
    }
  });
});
