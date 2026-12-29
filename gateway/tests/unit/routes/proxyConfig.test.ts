import { beforeAll, describe, expect, it, vi } from 'vitest';

const {
  mockFixRequestBody,
  mockLogger,
  capturedConfig,
} = vi.hoisted(() => {
  const captured: { value: Record<string, unknown> | null } = { value: null };
  return {
    mockFixRequestBody: vi.fn(),
    mockLogger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    capturedConfig: captured,
  };
});

vi.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: (opts: Record<string, unknown>) => {
    capturedConfig.value = opts;
    return vi.fn();
  },
  fixRequestBody: mockFixRequestBody,
}));

vi.mock('../../../src/config', () => ({
  config: {
    backendUrl: 'http://backend:3001',
  },
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

type ProxyConfig = {
  target: string;
  changeOrigin: boolean;
  proxyTimeout: number;
  timeout: number;
  on: {
    proxyReq: (proxyReq: unknown, req: unknown) => void;
    proxyRes: (proxyRes: unknown, req: unknown) => void;
    error: (err: unknown, req: unknown, res: unknown) => void;
  };
};

let config: ProxyConfig;

beforeAll(async () => {
  await import('../../../src/routes/proxy/proxyConfig');
  config = capturedConfig.value as ProxyConfig;
});

describe('proxyConfig', () => {
  it('creates proxy middleware with backend target configuration and explicit timeouts', () => {
    expect(config.target).toBe('http://backend:3001');
    expect(config.changeOrigin).toBe(true);
    expect(config.proxyTimeout).toBe(30_000);
    expect(config.timeout).toBe(30_000);
  });

  it('forwards gateway and authenticated user headers on proxy requests', () => {
    const setHeader = vi.fn();
    const proxyReq = { setHeader, removeHeader: vi.fn() } as unknown;
    const req = {
      method: 'POST',
      url: '/api/v1/wallets',
      user: { userId: 'user-1', username: 'alice' },
      body: { hello: 'world' },
    } as unknown;

    config.on.proxyReq(proxyReq, req);

    expect(mockFixRequestBody).toHaveBeenCalledWith(proxyReq, req);
    expect(setHeader).toHaveBeenCalledWith('X-Gateway-User-Id', 'user-1');
    expect(setHeader).toHaveBeenCalledWith('X-Gateway-Username', 'alice');
    expect(setHeader).toHaveBeenCalledWith('X-Gateway-Request', 'true');
  });

  it('always sets gateway marker and strips client-supplied user headers when unauthenticated', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const proxyReq = { setHeader, removeHeader } as unknown;
    const req = {
      method: 'GET',
      url: '/api/v1/price',
      headers: {
        'x-gateway-user-id': 'spoofed-id',
        'x-gateway-username': 'spoofed-admin',
      },
    } as unknown;

    config.on.proxyReq(proxyReq, req);

    expect(setHeader).toHaveBeenCalledWith('X-Gateway-Request', 'true');
    expect(setHeader).not.toHaveBeenCalledWith('X-Gateway-User-Id', expect.anything());
    expect(setHeader).not.toHaveBeenCalledWith('X-Gateway-Username', expect.anything());
    expect(removeHeader).toHaveBeenCalledWith('X-Gateway-User-Id');
    expect(removeHeader).toHaveBeenCalledWith('X-Gateway-Username');
  });

  it('replaces a client-supplied X-Forwarded-For with the observed client IP', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const req = {
      method: 'GET',
      url: '/api/v1/wallets',
      ip: '203.0.113.7',
      headers: { 'x-forwarded-for': '6.6.6.6' },
    } as unknown;

    config.on.proxyReq({ setHeader, removeHeader } as unknown, req);

    expect(setHeader).toHaveBeenCalledWith('X-Forwarded-For', '203.0.113.7');
    expect(setHeader).not.toHaveBeenCalledWith('X-Forwarded-For', '6.6.6.6');
    expect(removeHeader).toHaveBeenCalledWith('Forwarded');
    expect(removeHeader).toHaveBeenCalledWith('X-Real-IP');
  });

  it('falls back to the socket address when req.ip is unavailable', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const req = {
      method: 'GET',
      url: '/api/v1/wallets',
      socket: { remoteAddress: '198.51.100.9' },
      headers: { 'x-forwarded-for': '6.6.6.6' },
    } as unknown;

    config.on.proxyReq({ setHeader, removeHeader } as unknown, req);

    expect(setHeader).toHaveBeenCalledWith('X-Forwarded-For', '198.51.100.9');
    expect(removeHeader).not.toHaveBeenCalledWith('X-Forwarded-For');
  });

  it('drops the client X-Forwarded-For when no client address is known', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const req = {
      method: 'GET',
      url: '/api/v1/wallets',
      headers: { 'x-forwarded-for': '6.6.6.6' },
    } as unknown;

    expect(() => config.on.proxyReq({ setHeader, removeHeader } as unknown, req)).not.toThrow();

    expect(setHeader).not.toHaveBeenCalledWith('X-Forwarded-For', expect.anything());
    expect(removeHeader).toHaveBeenCalledWith('X-Forwarded-For');
  });

  it('strips stale browser auth cookies when forwarding body refresh credentials', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const proxyReq = { setHeader, removeHeader } as unknown;
    const req = {
      method: 'POST',
      url: '/api/v1/auth/refresh',
      path: '/api/v1/auth/refresh',
      headers: {
        cookie: 'sanctuary_refresh=stale-cookie; sanctuary_access=stale-access',
      },
      body: { refreshToken: 'trusted-body-token' },
    } as unknown;

    config.on.proxyReq(proxyReq, req);

    expect(mockFixRequestBody).toHaveBeenCalledWith(proxyReq, req);
    expect(removeHeader).toHaveBeenCalledWith('cookie');
    expect(setHeader).not.toHaveBeenCalledWith('cookie', expect.anything());
  });

  it('preserves unrelated cookies while removing logout auth cookies', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const proxyReq = { setHeader, removeHeader } as unknown;
    const req = {
      method: 'POST',
      url: '/api/v1/auth/logout',
      path: '/api/v1/auth/logout',
      headers: {
        cookie: 'locale=en; sanctuary_refresh=stale-cookie; sanctuary_csrf=stale-csrf',
      },
      body: { refreshToken: 'trusted-body-token' },
    } as unknown;

    config.on.proxyReq(proxyReq, req);

    expect(setHeader).toHaveBeenCalledWith('cookie', 'locale=en');
    expect(removeHeader).not.toHaveBeenCalledWith('cookie');
  });

  it('strips browser auth cookies on mounted /api/v1 logout routes where Express strips baseUrl from req.path', () => {
    const setHeader = vi.fn();
    const removeHeader = vi.fn();
    const proxyReq = { setHeader, removeHeader } as unknown;
    const req = {
      method: 'POST',
      url: '/auth/logout',
      baseUrl: '/api/v1',
      path: '/auth/logout',
      headers: {
        cookie: 'sanctuary_refresh=stale-cookie; sanctuary_access=stale-access',
      },
      body: { refreshToken: 'mobile-body-token' },
    } as unknown;

    config.on.proxyReq(proxyReq, req);

    expect(removeHeader).toHaveBeenCalledWith('cookie');
    expect(setHeader).not.toHaveBeenCalledWith('cookie', expect.anything());
  });

  it('logs proxy responses and returns 502 payload on proxy errors', () => {
    config.on.proxyRes({ statusCode: 503 }, { method: 'GET', url: '/api/v1/test' });
    expect(mockLogger.debug).toHaveBeenCalledWith(
      'Proxy response',
      expect.objectContaining({ status: 503 })
    );

    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const end = vi.fn();
    config.on.error(
      new Error('backend unreachable'),
      { url: '/api/v1/test' },
      { headersSent: false, status, json, end }
    );

    expect(mockLogger.error).toHaveBeenCalledWith(
      'Proxy error',
      expect.objectContaining({ error: 'backend unreachable', path: '/api/v1/test' })
    );
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({
      error: 'Bad Gateway',
      message: 'Unable to reach backend service',
    });
    expect(end).not.toHaveBeenCalled();
  });

  it('ends the response instead of writing 502 when headers are already sent', () => {
    const status = vi.fn();
    const end = vi.fn();

    config.on.error(
      new Error('stream interrupted'),
      { url: '/api/v1/test' },
      { headersSent: true, status, end }
    );

    expect(status).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('destroys raw socket targets on proxy errors without throwing', () => {
    const destroy = vi.fn();

    config.on.error(
      new Error('upgrade error'),
      { url: '/api/v1/ws' },
      { destroy }
    );

    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
