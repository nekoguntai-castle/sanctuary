import { describe, expect, it } from 'vitest';
import { processUserRecords } from '../../../../src/services/backupService/restoreTransforms';
import { getTwoFactorState } from '../../../../src/services/twoFactorState';

const restore = (record: Record<string, unknown>) => {
  const warnings: string[] = [];
  const [restored] = processUserRecords([{ id: 'user-1', username: 'alice', ...record }], warnings, new Map());
  return { restored, warnings };
};

describe('restore normalises the 2FA column combination', () => {
  it.each([
    ['null', null],
    ['missing', undefined],
    ['empty', ''],
  ])('restores 2FA disabled with a warning when it is enabled but the secret is %s', (_label, twoFactorSecret) => {
    const { restored, warnings } = restore({
      twoFactorEnabled: true,
      twoFactorSecret,
      twoFactorBackupCodes: '["$2b$10$hashedcode1"]',
    });

    expect(restored).toMatchObject({
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorBackupCodes: null,
    });
    expect(getTwoFactorState(restored)).toBe('off');
    expect(warnings).toEqual([
      '2FA for user "alice" could not be restored (enabled without a secret). User will need to re-setup 2FA.',
    ]);
  });

  it.each([
    ['on', { twoFactorEnabled: true, twoFactorSecret: 'plain-legacy-secret', twoFactorBackupCodes: '[]' }],
    ['pending setup', { twoFactorEnabled: false, twoFactorSecret: 'plain-legacy-secret', twoFactorBackupCodes: null }],
    ['off', { twoFactorEnabled: false, twoFactorSecret: null, twoFactorBackupCodes: null }],
    ['absent columns', {}],
  ])('leaves a valid %s row untouched and silent', (_label, fields) => {
    const { restored, warnings } = restore(fields);

    // Session invalidation is the only change every restored user gets.
    expect(restored).toEqual({ id: 'user-1', username: 'alice', ...fields, sessionVersion: 1 });
    expect(warnings).toEqual([]);
  });
});
