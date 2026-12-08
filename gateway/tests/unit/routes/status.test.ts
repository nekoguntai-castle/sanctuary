/**
 * Gateway /info and /status.
 *
 * Non-regression: /info reported a hard-coded version 0.1.0, and no endpoint
 * reported whether push providers or the backend link were working.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type Request } from 'express';
import request from 'supertest';
import { version as packageVersion } from '../../../package.json';

const mocks = vi.hoisted(() => ({
  providers: vi.fn(),
  link: vi.fn(),
}));

vi.mock('../../../src/config', () => ({ config: { nodeEnv: 'test' } }));
vi.mock('../../../src/services/push/readiness', () => ({ getPushProviderStatus: mocks.providers }));
vi.mock('../../../src/services/backendEvents', () => ({ getBackendLinkStatus: mocks.link }));

import { createStatusRouter, isLoopbackRequest } from '../../../src/routes/status';

function app(isLocalRequest?: (req: Request) => boolean) {
  return express().use(createStatusRouter(isLocalRequest));
}

describe('gateway status routes', () => {
  beforeEach(() => {
    mocks.providers.mockReturnValue({ fcm: { state: 'valid' }, apns: { state: 'absent' } });
    mocks.link.mockReturnValue({ state: 'authenticated', lastEventAt: '2026-12-08T10:00:00.000Z' });
  });

  it('reports the package version in /info', async () => {
    const res = await request(app()).get('/info').expect(200);
    expect(res.body).toEqual({ name: 'Sanctuary Gateway', version: packageVersion, environment: 'test' });
    expect(res.body.version).not.toBe('0.1.0');
  });

  it('reports provider, link and version state to a local caller', async () => {
    const res = await request(app(() => true)).get('/status').expect(200);
    expect(res.body).toEqual({
      name: 'Sanctuary Gateway',
      version: packageVersion,
      timestamp: expect.any(String),
      push: { ready: true, fcm: { state: 'valid' }, apns: { state: 'absent' } },
      backendLink: 'authenticated',
      lastBackendEventAt: '2026-12-08T10:00:00.000Z',
    });
  });

  it('omits event timing for a caller outside the container', async () => {
    const res = await request(app(() => false)).get('/status').expect(200);
    expect(res.body).not.toHaveProperty('lastBackendEventAt');
    expect(res.body.backendLink).toBe('authenticated');
  });

  it('treats a supertest loopback connection as local by default', async () => {
    const res = await request(app()).get('/status').expect(200);
    expect(res.body).toHaveProperty('lastBackendEventAt');
  });

  it('is not push-ready when only APNs is valid but the link is down, and ready when it is up', async () => {
    mocks.providers.mockReturnValue({ fcm: { state: 'absent' }, apns: { state: 'valid' } });
    mocks.link.mockReturnValue({ state: 'auth_failed', lastEventAt: null });
    let res = await request(app()).get('/status').expect(200);
    expect(res.body.push.ready).toBe(false);
    expect(res.body.backendLink).toBe('auth_failed');
    expect(res.body.lastBackendEventAt).toBeNull();

    mocks.link.mockReturnValue({ state: 'authenticated', lastEventAt: null });
    res = await request(app()).get('/status').expect(200);
    expect(res.body.push.ready).toBe(true);
  });

  it('is not push-ready without a valid provider, and reports the reason', async () => {
    mocks.providers.mockReturnValue({
      fcm: { state: 'invalid', reason: 'not_a_file' },
      apns: { state: 'absent' },
    });
    const res = await request(app()).get('/status').expect(200);
    expect(res.body.push).toEqual({
      ready: false,
      fcm: { state: 'invalid', reason: 'not_a_file' },
      apns: { state: 'absent' },
    });
  });

  it.each([
    ['127.0.0.1', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['172.18.0.1', false],
    [undefined, false],
  ])('classifies peer %s as loopback=%s', (remoteAddress, expected) => {
    expect(isLoopbackRequest({ socket: { remoteAddress } } as unknown as Request)).toBe(expected);
  });
});
