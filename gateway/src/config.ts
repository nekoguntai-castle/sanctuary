/**
 * Gateway Configuration
 *
 * All configuration is loaded from environment variables.
 * This module exports a typed config object for use throughout the gateway.
 *
 * ## Required Environment Variables
 *
 * - `JWT_SECRET` - Must match the backend's JWT secret for token validation
 * - `GATEWAY_SECRET` - Shared secret for HMAC-based gateway authentication
 *
 * ## Optional Environment Variables
 *
 * ### Server
 * - `PORT` - Port to listen on inside the container (default: 4000)
 * - `GATEWAY_PORT` - Backward-compatible listener port alias when `PORT` is unset
 * - `NODE_ENV` - Environment mode (default: development)
 *
 * ### TLS/HTTPS
 * - `TLS_ENABLED` - Enable HTTPS (default: false, set to 'true' to enable)
 * - `TLS_CERT_PATH` - Path to certificate file (fullchain.pem)
 * - `TLS_KEY_PATH` - Path to private key file (privkey.pem)
 * - `TLS_CA_PATH` - Path to CA certificate chain file (optional, for intermediate certs)
 * - `TLS_MIN_VERSION` - Minimum TLS version (default: TLSv1.2)
 * - `GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP` - Explicit internal-only override for production HTTP
 *
 * ### Backend Connection
 * - `BACKEND_URL` - Backend HTTP URL (default: http://backend:3001)
 * - `BACKEND_WS_URL` - Backend WebSocket URL (default: ws://backend:3001)
 *
 * ### Rate Limiting
 * - `RATE_LIMIT_WINDOW_MS` - Time window in ms (default: 60000 = 1 minute)
 * - `RATE_LIMIT_MAX` - Max requests per window (default: 60)
 * - `RATE_LIMIT_MAX_REQUESTS` - Backward-compatible alias for `RATE_LIMIT_MAX`
 *
 * ### CORS
 * - `CORS_ALLOWED_ORIGINS` - Comma-separated list of allowed browser origins
 *   (default: native/no-origin requests plus loopback development origins)
 *
 * ### Push Notifications
 * - `FCM_SERVICE_ACCOUNT_PATH` - Firebase service account JSON path
 *   (default: /app/config/fcm-service-account.json)
 * - `FCM_PROJECT_ID`, `FCM_PRIVATE_KEY`, `FCM_CLIENT_EMAIL` - Optional FCM env overrides
 * - `APNS_PRIVATE_KEY_PATH` - APNs `.p8` key path (default: /app/config/apns-key.p8)
 * - `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY`, `APNS_BUNDLE_ID` - Optional APNs env config
 * - `APNS_PRODUCTION` - Use Apple's production APNs endpoint (default: false)
 */

import {
  getApnsPrivateKey,
  getCorsAllowedOrigins,
  getFcmConfig,
  getGatewayPort,
  getGatewayRateLimitMax,
  getTrimmedEnv,
  parseBooleanEnv,
  parsePositiveIntEnv,
  parseTrustProxyEnv,
} from './config/env';
import { exitNow } from './utils/processExit';

export const config = {
  // Server
  port: parsePositiveIntEnv(getGatewayPort(), 4000),
  nodeEnv: getTrimmedEnv(process.env.NODE_ENV, 'development'),
  trustProxy: parseTrustProxyEnv(process.env.TRUST_PROXY),

  // TLS/HTTPS configuration
  tls: {
    enabled: parseBooleanEnv(process.env.TLS_ENABLED, false, 'TLS_ENABLED'),
    certPath: getTrimmedEnv(process.env.TLS_CERT_PATH, '/app/config/ssl/fullchain.pem'),
    keyPath: getTrimmedEnv(process.env.TLS_KEY_PATH, '/app/config/ssl/privkey.pem'),
    caPath: getTrimmedEnv(process.env.TLS_CA_PATH, ''), // Optional CA certificate chain
    minVersion: getTrimmedEnv(process.env.TLS_MIN_VERSION, 'TLSv1.2') as 'TLSv1.2' | 'TLSv1.3',
    allowInsecureProductionHttp: parseBooleanEnv(
      process.env.GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP,
      false,
      'GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP',
    ),
  },

  // Backend connection (internal network)
  backendUrl: getTrimmedEnv(process.env.BACKEND_URL, 'http://backend:3001'),
  backendWsUrl: getTrimmedEnv(process.env.BACKEND_WS_URL, 'ws://backend:3001'),
  backendRequestTimeoutMs: 5000,

  // JWT (must match backend)
  jwtSecret: process.env.JWT_SECRET || '',

  // Gateway secret for HMAC-based authentication with backend
  gatewaySecret: process.env.GATEWAY_SECRET || '',

  // CORS configuration (SEC-004)
  corsAllowedOrigins: getCorsAllowedOrigins(),

  // Rate limiting
  rateLimit: {
    windowMs: parsePositiveIntEnv(process.env.RATE_LIMIT_WINDOW_MS, 60000), // 1 minute
    maxRequests: parsePositiveIntEnv(getGatewayRateLimitMax(), 60), // 60 requests per minute
  },

  // Firebase Cloud Messaging (Android)
  // To enable: Create a Firebase project, download the service account JSON,
  // and either mount it at /app/config/fcm-service-account.json or set FCM_* env overrides.
  fcm: getFcmConfig(),

  // Apple Push Notification Service (iOS)
  // To enable: Create an APNs key in Apple Developer portal, download the .p8 file,
  // and mount it at /app/config/apns-key.p8. APNS_PRIVATE_KEY can override the file.
  apns: {
    keyId: process.env.APNS_KEY_ID || '',
    teamId: process.env.APNS_TEAM_ID || '',
    privateKey: getApnsPrivateKey(),
    bundleId: getTrimmedEnv(process.env.APNS_BUNDLE_ID, 'com.sanctuary.app'),
    production: parseBooleanEnv(process.env.APNS_PRODUCTION, false, 'APNS_PRODUCTION'),
  },

  // Logging
  logLevel: getTrimmedEnv(process.env.LOG_LEVEL, 'info'),
};

function validateNumericConfig(errors: string[]): void {
  if (!Number.isSafeInteger(config.port) || config.port < 1 || config.port > 65535) {
    errors.push('PORT must be a positive integer between 1 and 65535');
  }
  if (!Number.isSafeInteger(config.rateLimit.windowMs) || config.rateLimit.windowMs <= 0) {
    errors.push('RATE_LIMIT_WINDOW_MS must be a positive integer');
  }
  if (!Number.isSafeInteger(config.rateLimit.maxRequests) || config.rateLimit.maxRequests <= 0) {
    errors.push('RATE_LIMIT_MAX must be a positive integer');
  }
}

/**
 * Identity-style values are rejected, never defaulted: NODE_ENV=prod must not
 * run as a non-production gateway (which would skip the TLS requirement).
 */
function validateEnumConfig(errors: string[]): void {
  const enums: Array<[name: string, value: string, accepted: readonly string[]]> = [
    ['NODE_ENV', config.nodeEnv, ['development', 'production', 'test']],
    ['TLS_MIN_VERSION', config.tls.minVersion, ['TLSv1.2', 'TLSv1.3']],
  ];
  for (const [name, value, accepted] of enums) {
    if (!accepted.includes(value)) {
      errors.push(`Invalid ${name} "${value}": expected one of ${accepted.join(', ')}`);
    }
  }
}

// Validate required config
export function validateConfig(): void {
  const errors: string[] = [];
  const warnings: string[] = [];

  validateNumericConfig(errors);
  validateEnumConfig(errors);

  if (!config.jwtSecret) {
    errors.push('JWT_SECRET is required');
  }

  if (!config.gatewaySecret) {
    warnings.push('GATEWAY_SECRET is not set - internal gateway calls will be rejected by the backend');
  } else if (config.gatewaySecret.length < 32) {
    warnings.push('GATEWAY_SECRET is shorter than 32 characters');
  }

  // TLS validation
  if (config.tls.enabled) {
    // Certificate files are validated at startup in index.ts
    // Here we just check the paths are configured
    if (!config.tls.certPath) {
      errors.push('TLS_CERT_PATH is required when TLS is enabled');
    }
    if (!config.tls.keyPath) {
      errors.push('TLS_KEY_PATH is required when TLS is enabled');
    }
  } else if (config.nodeEnv === 'production') {
    if (config.tls.allowInsecureProductionHttp) {
      warnings.push(
        'TLS is disabled in production because GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP=true; bind this gateway only to a trusted internal network'
      );
    } else {
      errors.push(
        'TLS is required in production. Set TLS_ENABLED=true or set GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP=true only for an internal-only deployment.'
      );
    }
  }

  if (warnings.length > 0) {
    console.warn('Configuration warnings:');
    warnings.forEach((warn) => console.warn(`  - ${warn}`));
  }

  if (errors.length > 0) {
    console.error('Configuration errors:');
    errors.forEach((err) => console.error(`  - ${err}`));
    exitNow(1);
  }
}
