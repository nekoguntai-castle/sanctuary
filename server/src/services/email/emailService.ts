/**
 * Email Service
 *
 * Handles SMTP email sending using nodemailer.
 * Configuration is loaded from system settings (admin-configurable).
 */

import nodemailer, { Transporter } from 'nodemailer';
import { systemSettingRepository, SystemSettingKeys } from '../../repositories';
import { decrypt, isEncrypted } from '../../utils/encryption';
import { decodeStoredString } from '../../utils/safeJson';
import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';
import type { SmtpConfig, EmailMessage, EmailSendResult } from './types';

const log = createLogger('EMAIL:SVC');

const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
const SMTP_SOCKET_TIMEOUT_MS = 30_000;

interface TransporterWithConfig {
  transporter: Transporter;
  config: SmtpConfig;
}

// Cache transporter to reuse connections
let transporter: Transporter | null = null;
let cachedConfig: SmtpConfig | null = null;

/**
 * Get SMTP configuration from system settings in a single batch query
 */
export async function getSmtpConfig(): Promise<SmtpConfig | null> {
  const settings = await systemSettingRepository.findByKeys([
    SystemSettingKeys.SMTP_HOST,
    SystemSettingKeys.SMTP_PORT,
    SystemSettingKeys.SMTP_SECURE,
    SystemSettingKeys.SMTP_USER,
    SystemSettingKeys.SMTP_PASSWORD,
    SystemSettingKeys.SMTP_FROM_ADDRESS,
    SystemSettingKeys.SMTP_FROM_NAME,
  ]);
  const byKey = new Map(settings.map((setting) => [setting.key, setting.value]));

  const readString = (key: string): string | null => {
    const raw = byKey.get(key);
    return raw === undefined ? null : decodeStoredString(raw);
  };

  const host = readString(SystemSettingKeys.SMTP_HOST);

  // If no host configured, SMTP is not set up
  if (!host) {
    return null;
  }

  const rawPort = byKey.get(SystemSettingKeys.SMTP_PORT);
  const parsedPort = rawPort === undefined ? NaN : Number(rawPort);
  const port = Number.isNaN(parsedPort) ? 587 : parsedPort;

  const rawSecure = byKey.get(SystemSettingKeys.SMTP_SECURE);
  const secure = rawSecure === 'true' || rawSecure === '1';

  const user = readString(SystemSettingKeys.SMTP_USER) || '';
  const passwordRaw = readString(SystemSettingKeys.SMTP_PASSWORD) || '';
  const fromAddress = readString(SystemSettingKeys.SMTP_FROM_ADDRESS) || '';
  const fromName = readString(SystemSettingKeys.SMTP_FROM_NAME) || 'Sanctuary';

  // Decrypt password if encrypted
  let password = passwordRaw;
  if (passwordRaw && isEncrypted(passwordRaw)) {
    try {
      password = decrypt(passwordRaw);
    } catch (error) {
      log.error('Failed to decrypt SMTP password', { error: getErrorMessage(error) });
      password = '';
    }
  }

  return {
    host,
    port,
    secure,
    user,
    password,
    fromAddress,
    fromName,
  };
}

/**
 * Check if SMTP is configured
 */
export async function isSmtpConfigured(): Promise<boolean> {
  const config = await getSmtpConfig();
  return config !== null && config.host.length > 0 && config.fromAddress.length > 0;
}

/**
 * Create or get cached nodemailer transporter along with its config
 */
async function getTransporter(): Promise<TransporterWithConfig | null> {
  const config = await getSmtpConfig();

  if (!config) {
    return null;
  }

  // Check if config changed (invalidate cache)
  const configHash = JSON.stringify(config);
  const cachedHash = cachedConfig ? JSON.stringify(cachedConfig) : null;

  if (transporter && configHash === cachedHash) {
    return { transporter, config };
  }

  // Create new transporter and close the previous one before replacing it
  try {
    const previousTransporter = transporter;
    const nextTransporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      auth: config.user
        ? {
            user: config.user,
            pass: config.password,
          }
        : undefined,
    });

    if (previousTransporter && typeof previousTransporter.close === 'function') {
      previousTransporter.close();
    }

    transporter = nextTransporter;
    cachedConfig = config;
    log.info('SMTP transporter created', { host: config.host, port: config.port });
    return { transporter, config };
  } catch (error) {
    log.error('Failed to create SMTP transporter', { error: getErrorMessage(error) });
    return null;
  }
}

/**
 * Send an email
 */
export async function sendEmail(message: EmailMessage): Promise<EmailSendResult> {
  const resolved = await getTransporter();

  if (!resolved) {
    log.warn('SMTP not configured, email not sent', { to: message.to });
    return {
      success: false,
      error: 'SMTP not configured',
    };
  }

  const { transporter: transport, config } = resolved;

  try {
    const result = await transport.sendMail({
      from: `"${config.fromName}" <${config.fromAddress}>`,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });

    log.info('Email sent successfully', {
      to: message.to,
      subject: message.subject,
      messageId: result.messageId,
    });

    return {
      success: true,
      messageId: result.messageId,
    };
  } catch (error) {
    const errorMessage = getErrorMessage(error, 'Unknown error');
    log.error('Failed to send email', {
      to: message.to,
      subject: message.subject,
      error: errorMessage,
    });

    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Verify SMTP connection (for testing configuration)
 */
export async function verifySmtpConnection(): Promise<{ success: boolean; error?: string }> {
  const resolved = await getTransporter();

  if (!resolved) {
    return {
      success: false,
      error: 'SMTP not configured',
    };
  }

  try {
    await resolved.transporter.verify();
    log.info('SMTP connection verified successfully');
    return { success: true };
  } catch (error) {
    const errorMessage = getErrorMessage(error, 'Unknown error');
    log.error('SMTP connection verification failed', { error: errorMessage });
    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Clear cached transporter (call when settings change)
 */
export function clearTransporterCache(): void {
  if (transporter) {
    transporter.close();
  }
  transporter = null;
  cachedConfig = null;
  log.debug('SMTP transporter cache cleared');
}

export default {
  getSmtpConfig,
  isSmtpConfigured,
  sendEmail,
  verifySmtpConnection,
  clearTransporterCache,
};
