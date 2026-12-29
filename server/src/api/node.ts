/**
 * Node API Routes
 *
 * API endpoints for testing connections to Electrum servers
 */

import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAdmin } from '../middleware/auth';
import { validate } from '../middleware/validate';
import net from 'net';
import tls from 'tls';
import { createLogger } from '../utils/logger';
import { getErrorMessage } from '../utils/errors';
import { asyncHandler } from '../errors/errorHandler';
import { ErrorCodes } from '../errors/ApiError';
import { resolveConfiguredElectrumProxy, testNodeConfig } from '../services/bitcoin/nodeClient';

const router = Router();
const log = createLogger('NODE:ROUTE');

const NodeTestBodySchema = z.object({
  nodeType: z.string().optional(),
  host: z.string().min(1),
  port: z.union([z.number(), z.string()]),
  protocol: z.enum(['tcp', 'ssl']),
  allowSelfSignedCertificate: z.boolean().optional().default(false),
}).superRefine((data, ctx) => {
  if (data.nodeType && data.nodeType !== 'electrum') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Only Electrum connection type is supported',
      path: ['nodeType'],
    });
  }

  const portNum = parseInt(String(data.port), 10);
  if (isNaN(portNum) || portNum <= 0 || portNum > 65535) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Invalid port number',
      path: ['port'],
    });
  }
});

const nodeTestValidationMessage = (issues: Array<{ path: string; message: string }>) => {
  if (issues.some(issue => issue.message === 'Only Electrum connection type is supported')) {
    return 'Only Electrum connection type is supported';
  }
  if (issues.some(issue => issue.message === 'Invalid port number')) {
    return 'Invalid port number';
  }
  if (issues.some(issue => issue.path === 'protocol')) {
    return 'Missing required field: protocol (tcp or ssl)';
  }
  return 'Missing required fields: host, port';
};

// All routes require authentication
router.use(authenticate);

interface ElectrumTestConfig {
  host: string;
  port: number;
  protocol: 'tcp' | 'ssl';
  allowSelfSignedCertificate: boolean;
}

type NodeTestResult = { success: boolean; message: string; serverInfo?: Record<string, unknown> };

const MAX_ELECTRUM_RESPONSE_BYTES = 64 * 1024; // 64 KiB
const ELECTRUM_TEST_TIMEOUT_MS = 10_000;

function parseElectrumVersionResponse(line: string): NodeTestResult | null {
  try {
    const response = JSON.parse(line);
    if (response.id !== 1) return null;

    if (response.error) {
      return { success: false, message: `Electrum error: ${response.error.message}` };
    }
    if (response.result) {
      const serverInfo = {
        server: response.result[0] || 'Unknown',
        protocol: response.result[1] || 'Unknown',
      };
      return {
        success: true,
        message: `Connected to ${serverInfo.server} (protocol ${serverInfo.protocol})`,
        serverInfo,
      };
    }
    return { success: true, message: 'Connected successfully' };
  } catch (e) {
    log.debug('Waiting for complete Electrum server JSON response', { error: getErrorMessage(e) });
    return null;
  }
}

/**
 * Test Electrum server connection
 */
async function testElectrumConnection(config: ElectrumTestConfig): Promise<NodeTestResult> {
  return new Promise((resolve) => {
    const { host, port, protocol, allowSelfSignedCertificate } = config;
    let socket: net.Socket | tls.TLSSocket;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let buffer = '';
    let resolved = false;

    const cleanup = () => {
      clearTimeout(timeout);
      if (socket) {
        socket.destroy();
      }
    };

    const finish = (result: NodeTestResult) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(result);
    };

    try {
      // Create socket based on protocol
      if (protocol === 'ssl') {
        socket = tls.connect({
          host,
          port,
          // lgtm[js/disabling-certificate-validation] Explicit operator opt-in for private self-signed Electrum probes.
          rejectUnauthorized: !allowSelfSignedCertificate,
          timeout: ELECTRUM_TEST_TIMEOUT_MS,
        });
      } else {
        socket = net.connect({
          host,
          port,
          timeout: ELECTRUM_TEST_TIMEOUT_MS,
        });
      }

      // Connection timeout
      timeout = setTimeout(() => {
        finish({ success: false, message: 'Connection timeout (10 seconds)' });
      }, ELECTRUM_TEST_TIMEOUT_MS);

      socket.on('connect', () => {
        // Send server.version request
        const request = {
          jsonrpc: '2.0',
          method: 'server.version',
          params: ['Sanctuary', '1.4'],
          id: 1,
        };

        socket.write(JSON.stringify(request) + '\n');
      });

      socket.on('data', (data) => {
        buffer += data.toString();

        if (Buffer.byteLength(buffer, 'utf8') > MAX_ELECTRUM_RESPONSE_BYTES) {
          finish({ success: false, message: 'Electrum server response exceeded maximum size' });
          return;
        }

        // Parse complete newline-delimited lines and retain only the trailing partial line
        const lines = buffer.split('\n');
        buffer = lines.pop()!;

        for (const line of lines) {
          if (!line.trim()) continue;
          const result = parseElectrumVersionResponse(line);
          if (result) {
            finish(result);
            return;
          }
        }
      });

      socket.on('error', (error: Error) => {
        finish({ success: false, message: `Connection failed: ${error.message}` });
      });

      socket.on('timeout', () => {
        finish({ success: false, message: 'Connection timeout' });
      });

      socket.on('end', () => {
        finish({ success: false, message: 'Connection closed by server before responding' });
      });

      socket.on('close', () => {
        finish({ success: false, message: 'Connection closed by server before responding' });
      });

    } catch (error) {
      finish({ success: false, message: `Connection error: ${getErrorMessage(error)}` });
    }
  });
}

/**
 * Test through the saved Tor proxy when one is configured. The raw-socket probe
 * cannot speak SOCKS, so it is used only without a proxy; a saved proxy that
 * cannot be used fails closed and never falls back to a direct dial.
 */
async function testNodeConnection(config: ElectrumTestConfig): Promise<NodeTestResult> {
  let proxy: Awaited<ReturnType<typeof resolveConfiguredElectrumProxy>>;
  try {
    proxy = await resolveConfiguredElectrumProxy();
  } catch (error) {
    log.warn('Saved Electrum proxy cannot be used for the node test', { error: getErrorMessage(error) });
    return { success: false, message: `Proxy configuration error: ${getErrorMessage(error)}` };
  }

  if (!proxy?.enabled) {
    return testElectrumConnection(config);
  }

  const result = await testNodeConfig({
    host: config.host,
    port: config.port,
    protocol: config.protocol,
    allowSelfSignedCert: config.allowSelfSignedCertificate,
  });
  return { success: result.success, message: result.message };
}

/**
 * POST /api/v1/node/test
 * Test connection to an Electrum server
 */
router.post('/test', requireAdmin, validate(
  { body: NodeTestBodySchema },
  { message: nodeTestValidationMessage, code: ErrorCodes.INVALID_INPUT }
), asyncHandler(async (req, res) => {
  const { nodeType, host, port, protocol, allowSelfSignedCertificate } = req.body;

  log.debug('Testing connection', { nodeType, host, port, protocol, allowSelfSignedCertificate });

  const portNum = parseInt(port, 10);

  const result = await testNodeConnection({
    host,
    port: portNum,
    protocol: protocol as 'tcp' | 'ssl',
    allowSelfSignedCertificate,
  });

  log.debug('Test result', { result });
  res.json(result);
}));

export default router;
