/**
 * Email Service Tests
 *
 * Tests for SMTP email sending functionality.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoist mocks to avoid reference before initialization
const { mockSystemSettingRepository, mockNodemailer, mockTransporter } = vi.hoisted(() => {
  const mockTransporter = {
    sendMail: vi.fn(),
    verify: vi.fn(),
    close: vi.fn(),
  };

  const mockNodemailer = {
    createTransport: vi.fn(() => mockTransporter),
  };

  const mockSystemSettingRepository = {
    findByKeys: vi.fn(),
  };

  return { mockSystemSettingRepository, mockNodemailer, mockTransporter };
});

// Mock dependencies
vi.mock('nodemailer', () => ({
  default: mockNodemailer,
}));

vi.mock('../../../../src/repositories', () => ({
  systemSettingRepository: mockSystemSettingRepository,
  SystemSettingKeys: {
    SMTP_HOST: 'smtp.host',
    SMTP_PORT: 'smtp.port',
    SMTP_SECURE: 'smtp.secure',
    SMTP_USER: 'smtp.user',
    SMTP_PASSWORD: 'smtp.password',
    SMTP_FROM_ADDRESS: 'smtp.fromAddress',
    SMTP_FROM_NAME: 'smtp.fromName',
  },
}));

vi.mock('../../../../src/utils/encryption', () => ({
  decrypt: vi.fn((val: string) => val.replace('encrypted:', '')),
  isEncrypted: vi.fn((val: string) => val.startsWith('encrypted:')),
}));

vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

// Import after mocks
import {
  getSmtpConfig,
  isSmtpConfigured,
  sendEmail,
  verifySmtpConnection,
  clearTransporterCache,
} from '../../../../src/services/email/emailService';
import { decrypt } from '../../../../src/utils/encryption';

function mockSmtpSettings(values: Record<string, string | null | undefined>) {
  const rows = Object.entries(values)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, value]) => ({ key, value }));
  mockSystemSettingRepository.findByKeys.mockResolvedValue(rows);
}

describe('Email Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Clear transporter cache before each test
    clearTransporterCache();
  });

  afterEach(() => {
    clearTransporterCache();
  });

  describe('getSmtpConfig', () => {
    it('should return null when SMTP host is not configured', async () => {
      mockSmtpSettings({});

      const config = await getSmtpConfig();

      expect(config).toBeNull();
      expect(mockSystemSettingRepository.findByKeys).toHaveBeenCalledTimes(1);
    });

    it('should return config when SMTP host is configured in a single batch query', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.port': '587',
        'smtp.secure': 'false',
        'smtp.user': 'user@example.com',
        'smtp.password': 'password123',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });

      const config = await getSmtpConfig();

      expect(mockSystemSettingRepository.findByKeys).toHaveBeenCalledTimes(1);
      expect(config).toEqual({
        host: 'smtp.example.com',
        port: 587,
        secure: false,
        user: 'user@example.com',
        password: 'password123',
        fromAddress: 'noreply@example.com',
        fromName: 'Test App',
      });
    });

    it('should default port to 587 when missing or invalid and support secure="1"', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.port': 'not-a-number',
        'smtp.secure': '1',
        'smtp.fromAddress': 'noreply@example.com',
      });

      const config = await getSmtpConfig();

      expect(config?.port).toBe(587);
      expect(config?.secure).toBe(true);
    });

    it('should decrypt encrypted password', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.port': '587',
        'smtp.secure': 'false',
        'smtp.user': 'user@example.com',
        'smtp.password': 'encrypted:secret123',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });

      const config = await getSmtpConfig();

      expect(config?.password).toBe('secret123');
    });

    it('falls back to empty password when decryption fails', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.port': '587',
        'smtp.secure': 'false',
        'smtp.user': 'user@example.com',
        'smtp.password': 'encrypted:broken',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });
      (decrypt as any).mockImplementationOnce(() => {
        throw new Error('decrypt failed');
      });

      const config = await getSmtpConfig();

      expect(config?.password).toBe('');
    });

    it('should use default fromName when not configured', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.user': '',
        'smtp.password': '',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': null,
      });

      const config = await getSmtpConfig();

      expect(config?.fromName).toBe('Sanctuary');
      expect(config?.port).toBe(587);
    });
  });

  describe('isSmtpConfigured', () => {
    it('should return false when no SMTP host configured', async () => {
      mockSmtpSettings({});

      const result = await isSmtpConfigured();

      expect(result).toBe(false);
    });

    it('should return false when no fromAddress configured', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': '',
      });

      const result = await isSmtpConfigured();

      expect(result).toBe(false);
    });

    it('should return true when host and fromAddress are configured', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test',
      });

      const result = await isSmtpConfigured();

      expect(result).toBe(true);
    });
  });

  describe('sendEmail', () => {
    const testMessage = {
      to: 'recipient@example.com',
      subject: 'Test Email',
      text: 'Plain text content',
      html: '<p>HTML content</p>',
    };

    it('should return error when SMTP not configured', async () => {
      mockSmtpSettings({});

      const result = await sendEmail(testMessage);

      expect(result).toEqual({
        success: false,
        error: 'SMTP not configured',
      });
    });

    it('should send email with a single settings query and configured timeouts', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.port': '587',
        'smtp.secure': 'false',
        'smtp.user': 'user@example.com',
        'smtp.password': 'password',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });

      mockTransporter.sendMail.mockResolvedValue({ messageId: 'test-message-id' });

      const result = await sendEmail(testMessage);

      expect(result).toEqual({
        success: true,
        messageId: 'test-message-id',
      });
      expect(mockSystemSettingRepository.findByKeys).toHaveBeenCalledTimes(1);
      expect(mockNodemailer.createTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          connectionTimeout: 10_000,
          socketTimeout: 30_000,
        })
      );
      expect(mockTransporter.sendMail).toHaveBeenCalledWith({
        from: '"Test App" <noreply@example.com>',
        to: 'recipient@example.com',
        subject: 'Test Email',
        text: 'Plain text content',
        html: '<p>HTML content</p>',
      });
    });

    it('should handle nodemailer send errors', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });

      mockTransporter.sendMail.mockRejectedValue(new Error('SMTP connection refused'));

      const result = await sendEmail(testMessage);

      expect(result).toEqual({
        success: false,
        error: 'SMTP connection refused',
      });
    });

    it('returns SMTP not configured when transporter creation throws', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });
      mockNodemailer.createTransport.mockImplementationOnce(() => {
        throw new Error('bad transport config');
      });

      const result = await sendEmail(testMessage);

      expect(result).toEqual({
        success: false,
        error: 'SMTP not configured',
      });
    });

    it('should cache transporter and reuse it', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test App',
      });

      mockTransporter.sendMail.mockResolvedValue({ messageId: 'test-id' });

      // Send two emails
      await sendEmail(testMessage);
      await sendEmail({ ...testMessage, to: 'other@example.com' });

      // Transporter should only be created once
      expect(mockNodemailer.createTransport).toHaveBeenCalledTimes(1);
    });
  });

  describe('verifySmtpConnection', () => {
    it('should return error when SMTP not configured', async () => {
      mockSmtpSettings({});

      const result = await verifySmtpConnection();

      expect(result).toEqual({
        success: false,
        error: 'SMTP not configured',
      });
    });

    it('should return success when connection is valid', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
      });

      mockTransporter.verify.mockResolvedValue(true);

      const result = await verifySmtpConnection();

      expect(result).toEqual({ success: true });
    });

    it('should return error when connection verification fails', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
      });

      mockTransporter.verify.mockRejectedValue(new Error('Connection timeout'));

      const result = await verifySmtpConnection();

      expect(result).toEqual({
        success: false,
        error: 'Connection timeout',
      });
    });
  });

  describe('clearTransporterCache', () => {
    it('should clear cached transporter', async () => {
      mockSmtpSettings({
        'smtp.host': 'smtp.example.com',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Test',
      });

      mockTransporter.sendMail.mockResolvedValue({ messageId: 'test-id' });

      // Send first email (creates transporter)
      await sendEmail({ to: 'test@example.com', subject: 'Test', text: 'Test', html: '<p>Test</p>' });

      // Clear cache
      clearTransporterCache();

      // Send second email (should create new transporter)
      await sendEmail({ to: 'test@example.com', subject: 'Test', text: 'Test', html: '<p>Test</p>' });

      // Transporter should be created twice
      expect(mockNodemailer.createTransport).toHaveBeenCalledTimes(2);
      expect(mockTransporter.close).toHaveBeenCalledTimes(1);
    });

    it('P3-7: closes the previous transporter before replacing it when SMTP config changes', async () => {
      let smtpHost = 'smtp1.example.com';
      mockSystemSettingRepository.findByKeys.mockImplementation(async () => [
        { key: 'smtp.host', value: smtpHost },
        { key: 'smtp.port', value: '587' },
        { key: 'smtp.secure', value: 'false' },
        { key: 'smtp.fromAddress', value: 'noreply@example.com' },
        { key: 'smtp.fromName', value: 'Test' },
      ]);

      const firstTransporter = {
        sendMail: vi.fn().mockResolvedValue({ messageId: 'msg-1' }),
        verify: vi.fn(),
        close: vi.fn(),
      };
      const secondTransporter = {
        sendMail: vi.fn().mockResolvedValue({ messageId: 'msg-2' }),
        verify: vi.fn(),
        close: vi.fn(),
      };
      mockNodemailer.createTransport
        .mockReturnValueOnce(firstTransporter as any)
        .mockReturnValueOnce(secondTransporter as any);

      await sendEmail({ to: 'a@example.com', subject: 'S1', text: 'T1', html: '<p>T1</p>' });
      expect(firstTransporter.close).not.toHaveBeenCalled();

      smtpHost = 'smtp2.example.com';
      await sendEmail({ to: 'b@example.com', subject: 'S2', text: 'T2', html: '<p>T2</p>' });

      expect(firstTransporter.close).toHaveBeenCalledTimes(1);
      expect(secondTransporter.close).not.toHaveBeenCalled();
    });
  });
});
