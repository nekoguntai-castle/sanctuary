/**
 * Gateway info and effective-state routes
 *
 * `/health` (in index.ts) stays a pure liveness probe: the compose healthcheck
 * restarts the container on it, and push credentials are optional. `/status`
 * reports what decides whether push delivery works.
 */

import { Router, type Request } from 'express';
import { version as gatewayVersion } from '../../package.json';
import { config } from '../config';
import { getDroppedAuditCount } from '../middleware/requestLogger';
import { getBackendLinkStatus, getDroppedEventCount } from '../services/backendEvents';
import { getPushProviderStatus } from '../services/push/readiness';

const GATEWAY_NAME = 'Sanctuary Gateway';
const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * True when the TCP peer is this container. Reads the socket, not `req.ip`,
 * so a forwarded-for header cannot claim it.
 */
export function isLoopbackRequest(req: Request): boolean {
  return LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? '');
}

export function createStatusRouter(isLocalRequest: (req: Request) => boolean = isLoopbackRequest): Router {
  const router = Router();

  router.get('/info', (_req, res) => {
    res.json({
      name: GATEWAY_NAME,
      version: gatewayVersion,
      environment: config.nodeEnv,
    });
  });

  router.get('/status', (req, res) => {
    const providers = getPushProviderStatus();
    const backendLink = getBackendLinkStatus();
    res.json({
      name: GATEWAY_NAME,
      version: gatewayVersion,
      timestamp: new Date().toISOString(),
      trustProxy: config.trustProxy,
      tls: {
        enabled: config.tls.enabled,
      },
      rateLimit: {
        store: 'memory',
        singleReplicaOnly: true,
        windowMs: config.rateLimit.windowMs,
        maxRequests: config.rateLimit.maxRequests,
      },
      push: {
        ready:
          backendLink.state === 'authenticated' &&
          (providers.fcm.state === 'valid' || providers.apns.state === 'valid'),
        fcm: providers.fcm,
        apns: {
          ...providers.apns,
          environment: config.apns.production ? 'production' : 'sandbox',
        },
      },
      backendLink: backendLink.state,
      dropped: {
        auditEvents: getDroppedAuditCount(),
        backendEvents: getDroppedEventCount(),
      },
      // Event timing reveals wallet activity, so it is only returned to a
      // caller inside the container (docker exec), never to the public port.
      ...(isLocalRequest(req) ? { lastBackendEventAt: backendLink.lastEventAt } : {}),
    });
  });

  return router;
}
