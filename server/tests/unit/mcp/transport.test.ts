import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  authenticateMcpRequest: vi.fn(),
  consumeRateLimit: vi.fn(),
  auditLog: vi.fn(),
  getClientInfo: vi.fn(),
  getMcpHealth: vi.fn(),
  connect: vi.fn(),
  serverClose: vi.fn(),
  handleRequest: vi.fn(),
  transportClose: vi.fn(),
  recordMcpRequest: vi.fn(),
  authFailuresInc: vi.fn(),
  rateLimitHitsInc: vi.fn(),
  metricsHandler: vi.fn((_req: unknown, res: { type: (value: string) => unknown; send: (value: string) => unknown }) => {
    res.type('text/plain');
    res.send('metrics');
  }),
  logWarn: vi.fn(),
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: mocks.logWarn,
    error: vi.fn(),
  }),
}));

vi.mock('@modelcontextprotocol/sdk/server/express.js', async () => {
  const express = (await import('express')).default;
  return {
    createMcpExpressApp: vi.fn(() => {
      const app = express();
      app.use(express.json());
      return app;
    }),
  };
});

vi.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: vi.fn(function StreamableHTTPServerTransport() {
    return {
    handleRequest: mocks.handleRequest,
    close: mocks.transportClose,
    };
  }),
}));

vi.mock('../../../src/config', () => ({
  default: {
    mcp: {
      host: '127.0.0.1',
      port: 3003,
      allowedHosts: ['localhost'],
    },
  },
}));

vi.mock('../../../src/services/rateLimiting', () => ({
  rateLimitService: {
    consume: mocks.consumeRateLimit,
  },
}));

vi.mock('../../../src/services/auditService', () => ({
  AuditAction: {
    MCP_OPERATION: 'mcp.operation',
    MCP_OPERATION_FAILED: 'mcp.operation_failed',
  },
  AuditCategory: {
    MCP: 'mcp',
  },
  auditService: {
    log: mocks.auditLog,
  },
  getClientInfo: mocks.getClientInfo,
}));

vi.mock('../../../src/middleware/metrics', () => ({
  metricsHandler: mocks.metricsHandler,
}));

vi.mock('../../../src/mcp/auth', () => ({
  authenticateMcpRequest: mocks.authenticateMcpRequest,
}));

vi.mock('../../../src/mcp/health', () => ({
  getMcpHealth: mocks.getMcpHealth,
}));

vi.mock('../../../src/mcp/index', () => ({
  createSanctuaryMcpServer: vi.fn(() => ({
    connect: mocks.connect,
    close: mocks.serverClose,
  })),
}));

vi.mock('../../../src/mcp/metrics', () => ({
  mcpAuthFailuresTotal: {
    inc: mocks.authFailuresInc,
  },
  mcpRateLimitHitsTotal: {
    inc: mocks.rateLimitHitsInc,
  },
  recordMcpRequest: mocks.recordMcpRequest,
}));

import { createMcpHttpApp } from '../../../src/mcp/transport';
import { McpUnauthorizedError, type McpRequestContext } from '../../../src/mcp/types';

describe('MCP HTTP transport', () => {
  const context: McpRequestContext = {
    keyId: 'key-1',
    keyPrefix: 'mcp_prefix',
    userId: 'user-1',
    username: 'alice',
    isAdmin: true,
    scope: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getClientInfo.mockReturnValue({ ipAddress: '127.0.0.1', userAgent: 'agent' });
    mocks.getMcpHealth.mockResolvedValue({
      status: 'ok',
      dependencies: { database: true, redis: true },
      mcp: { enabled: true },
    });
    mocks.authenticateMcpRequest.mockResolvedValue(context);
    mocks.consumeRateLimit.mockResolvedValue({
      allowed: true,
      limit: 120,
      remaining: 119,
      resetAt: Date.now() + 60_000,
    });
    mocks.handleRequest.mockImplementation((_req, res) => {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', result: { ok: true }, id: 1 }));
    });
  });

  it('serves health and metrics endpoints', async () => {
    const app = createMcpHttpApp();

    await request(app).get('/health').expect(200).expect(response => {
      expect(response.body.status).toBe('ok');
    });

    mocks.getMcpHealth.mockResolvedValueOnce({ status: 'degraded' });
    await request(app).get('/health').expect(503);

    await request(app).get('/metrics').expect(200).expect(response => {
      expect(response.text).toBe('metrics');
    });
  });

  it('rejects unsupported MCP methods with JSON-RPC errors', async () => {
    const app = createMcpHttpApp();

    await request(app).get('/mcp').expect(405).expect('Allow', 'POST').expect(response => {
      expect(response.body.error.message).toBe('Method not allowed.');
    });
    await request(app).delete('/mcp').expect(405).expect('Allow', 'POST');
  });

  it('validates the protocol version before authentication', async () => {
    const app = createMcpHttpApp();

    await request(app)
      .post('/mcp')
      .send({ method: 'tools/call', params: { name: 'query_transactions' } })
      .expect(400)
      .expect(response => {
        expect(response.body.error.message).toBe('MCP-Protocol-Version header is required except on initialize requests');
      });

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2024-01-01')
      .send({ method: 'resources/read', params: { uri: 'not a url' } })
      .expect(400)
      .expect(response => {
        expect(response.body.error.message).toContain('Unsupported MCP protocol version');
      });

    expect(mocks.authenticateMcpRequest).not.toHaveBeenCalled();
    expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      username: 'anonymous',
      action: 'mcp.operation_failed',
    }));
  });

  it('accepts an initialize request without a protocol header for client compatibility', async () => {
    const app = createMcpHttpApp();

    await request(app)
      .post('/mcp')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 })
      .expect(202);

    expect(mocks.authenticateMcpRequest).toHaveBeenCalled();
    expect(mocks.recordMcpRequest).toHaveBeenCalledWith('initialize', 202, expect.any(Number));
  });

  it('classifies unknown and generic MCP operations for auditing and metrics', async () => {
    const app = createMcpHttpApp();

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .expect(202);
    expect(mocks.recordMcpRequest).toHaveBeenLastCalledWith('unknown', 202, expect.any(Number));

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({})
      .expect(202);
    expect(mocks.recordMcpRequest).toHaveBeenLastCalledWith('unknown', 202, expect.any(Number));

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'initialize' })
      .expect(202);
    expect(mocks.recordMcpRequest).toHaveBeenLastCalledWith('initialize', 202, expect.any(Number));
  });

  it('records authentication failures', async () => {
    const app = createMcpHttpApp();
    mocks.authenticateMcpRequest.mockRejectedValueOnce(new McpUnauthorizedError('bad token'));

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'prompts/get', params: { name: 'wallet_health' } })
      .expect(401)
      .expect('WWW-Authenticate', 'Bearer realm="sanctuary-mcp"')
      .expect(response => {
        expect(response.body.error.message).toBe('bad token');
      });

    expect(mocks.authFailuresInc).toHaveBeenCalledWith({ reason: 'unauthorized' });
    expect(mocks.recordMcpRequest).toHaveBeenCalledWith('prompt:wallet_health', 401, expect.any(Number));
  });

  it('bounds an oversized tool name before it reaches audit, logs and metrics', async () => {
    const app = createMcpHttpApp();
    mocks.authenticateMcpRequest.mockRejectedValueOnce(new McpUnauthorizedError('bad token'));
    const oversizedName = 'x'.repeat(5000);

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'tools/call', params: { name: oversizedName } })
      .expect(401);

    expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      details: expect.objectContaining({ operation: expect.any(String) }),
    }));
    const auditedOperation = mocks.auditLog.mock.calls[0][0].details.operation as string;
    expect(Array.from(auditedOperation).length).toBeLessThanOrEqual(129);
    expect(auditedOperation.startsWith('tool:x')).toBe(true);
    expect(auditedOperation.endsWith('…')).toBe(true);

    expect(mocks.recordMcpRequest).toHaveBeenCalledWith(auditedOperation, 401, expect.any(Number));
    expect(mocks.logWarn).toHaveBeenCalledWith('MCP request failed', expect.objectContaining({
      operation: auditedOperation,
    }));
  });

  it('bounds an oversized resource URI scheme before it reaches audit', async () => {
    const app = createMcpHttpApp();
    mocks.authenticateMcpRequest.mockRejectedValueOnce(new McpUnauthorizedError('bad token'));
    const oversizedScheme = `${'a'.repeat(5000)}://x`;

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'resources/read', params: { uri: oversizedScheme } })
      .expect(401);

    const auditedOperation = mocks.auditLog.mock.calls[0][0].details.operation as string;
    expect(auditedOperation.startsWith('resource:a')).toBe(true);
    expect(Array.from(auditedOperation).length).toBeLessThanOrEqual(129);
  });

  it('cuts on code points, not UTF-16 code units, so a surrogate pair is never split', async () => {
    const app = createMcpHttpApp();
    mocks.authenticateMcpRequest.mockRejectedValueOnce(new McpUnauthorizedError('bad token'));
    const name = `${'x'.repeat(122)}😀😀😀😀`;

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'tools/call', params: { name } })
      .expect(401);

    const auditedOperation = mocks.auditLog.mock.calls[0][0].details.operation as string;
    expect(auditedOperation.endsWith('😀…')).toBe(true);
    expect(Buffer.from(auditedOperation, 'utf8').toString('utf8')).toBe(auditedOperation);
  });

  it('does not overwrite an unauthorized transport response after headers are sent', async () => {
    const app = createMcpHttpApp();
    mocks.handleRequest.mockImplementationOnce((_req, res) => {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="transport"',
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'transport rejected' },
        id: null,
      }));
      throw new McpUnauthorizedError('transport rejected');
    });

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'tools/list' })
      .expect(401)
      .expect('WWW-Authenticate', 'Bearer realm="transport"')
      .expect(response => {
        expect(response.body.error.message).toBe('transport rejected');
      });

    expect(mocks.authFailuresInc).toHaveBeenCalledWith({ reason: 'unauthorized' });
    expect(mocks.recordMcpRequest).toHaveBeenCalledWith('tools/list', 401, expect.any(Number));
  });

  // mcp:default refuses on a limiter backend failure (the service rejects). The
  // request must not reach a tool, and the client is not blamed with a 429.
  it('does not admit a request when the rate limiter backend fails', async () => {
    const app = createMcpHttpApp();
    mocks.consumeRateLimit.mockRejectedValueOnce(new Error('Rate limiting service temporarily unavailable'));

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'tools/list' })
      .expect(500)
      .expect(response => {
        expect(response.body.error.message).toBe('Internal server error');
      });

    expect(mocks.handleRequest).not.toHaveBeenCalled();
    expect(mocks.rateLimitHitsInc).not.toHaveBeenCalled();
  });

  it('rejects requests that exceed the MCP rate limit', async () => {
    const app = createMcpHttpApp();
    mocks.consumeRateLimit.mockResolvedValueOnce({
      allowed: false,
      limit: 120,
      remaining: 0,
      resetAt: 60_000,
      retryAfter: 30,
    });

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send([{ method: 'tools/list' }])
      .expect(429)
      .expect('Retry-After', '30')
      .expect(response => {
        expect(response.body.error.message).toBe('Rate limit exceeded');
      });

    expect(mocks.rateLimitHitsInc).toHaveBeenCalled();
    expect(mocks.handleRequest).not.toHaveBeenCalled();
    expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      errorMsg: 'rate_limit_exceeded',
      details: expect.objectContaining({ operation: 'batch', keyId: 'key-1' }),
    }));
  });

  it('lets the real SDK transport accept a JSON-RPC batch of 3 messages', async () => {
    const express = (await import('express')).default;
    const { StreamableHTTPServerTransport: RealTransport } = await vi.importActual<
      typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js')
    >('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const transport = new RealTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    let received = 0;
    transport.onmessage = message => {
      received++;
      if ('id' in message && message.id !== undefined) {
        void transport.send({ jsonrpc: '2.0', id: message.id, result: {} });
      }
    };
    const app = express();
    app.use(express.json());
    app.post('/', (req, res) => {
      void transport.handleRequest(req, res, req.body);
    });

    const batch = [1, 2, 3].map(id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'x' } }));
    const response = await request(app)
      .post('/')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .send(batch);

    expect(response.status).toBe(200);
    expect(received).toBe(3);
    await transport.close();
  });

  it('charges one rate-limit token per message in a JSON-RPC batch', async () => {
    const app = createMcpHttpApp();
    const batch = [1, 2, 3].map(id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'x' } }));

    await request(app).post('/mcp').set('mcp-protocol-version', '2025-03-26').send(batch).expect(202);
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith('mcp:default', 'key-1', 3);

    mocks.consumeRateLimit.mockClear();
    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-03-26')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(202);
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith('mcp:default', 'key-1', 1);

    mocks.consumeRateLimit.mockClear();
    await request(app).post('/mcp').set('mcp-protocol-version', '2025-03-26').send([]).expect(202);
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith('mcp:default', 'key-1', 1);
  });

  it('refuses a batch larger than the remaining rate-limit budget', async () => {
    const app = createMcpHttpApp();
    mocks.consumeRateLimit.mockImplementation(async (_policy: string, _key: string, cost: number = 1) => ({
      allowed: cost <= 2,
      limit: 120,
      remaining: 2,
      resetAt: Date.now() + 60_000,
      retryAfter: 30,
    }));

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-03-26')
      .send([1, 2, 3].map(id => ({ jsonrpc: '2.0', id, method: 'tools/list' })))
      .expect(429)
      .expect(response => {
        expect(response.body.error.message).toBe('Rate limit exceeded');
      });
    expect(mocks.handleRequest).not.toHaveBeenCalled();
  });

  it('omits Retry-After when the rate limiter has no retry window', async () => {
    const app = createMcpHttpApp();
    mocks.consumeRateLimit.mockResolvedValueOnce({
      allowed: false,
      limit: 120,
      remaining: 0,
      resetAt: 60_000,
    });

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'tools/list' })
      .expect(429)
      .expect(response => {
        expect(response.headers['retry-after']).toBeUndefined();
      });
  });

  it('connects a stateless MCP server for successful POST requests', async () => {
    const app = createMcpHttpApp();

    const response = await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-06-18')
      .send({ method: 'tools/call', params: { name: 'query_transactions' }, id: 1 });

    expect({
      status: response.status,
      body: response.body,
      auditCalls: mocks.auditLog.mock.calls,
    }).toMatchObject({ status: 202 });
    expect(response.headers['x-ratelimit-limit']).toBe('120');

    expect(mocks.connect).toHaveBeenCalled();
    expect(mocks.handleRequest).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ clientId: 'mcp-key:key-1' }),
    }), expect.anything(), expect.objectContaining({ method: 'tools/call' }));
    expect(mocks.transportClose).toHaveBeenCalled();
    expect(mocks.serverClose).toHaveBeenCalled();
    expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mcp.operation',
      success: true,
      details: expect.objectContaining({ operation: 'tool:query_transactions' }),
    }));
    expect(mocks.recordMcpRequest).toHaveBeenCalledWith('tool:query_transactions', 202, expect.any(Number));
  });

  it('returns generic transport errors without double-sending responses', async () => {
    const app = createMcpHttpApp();
    mocks.handleRequest.mockRejectedValueOnce(new Error('boom'));

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-03-26')
      .send({ method: 'resources/read', params: { uri: '::::' } })
      .expect(500)
      .expect(response => {
        expect(response.body.error.message).toBe('Internal server error');
      });
  });

  it('does not double-send when transport fails after writing a response', async () => {
    const app = createMcpHttpApp();
    mocks.handleRequest.mockImplementationOnce((_req, res) => {
      res.writeHead(204);
      res.end();
      throw new Error('after response');
    });

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-03-26')
      .send({ method: 'resources/read', params: { uri: 'bitcoin:wallet' } })
      .expect(204);

    expect(mocks.recordMcpRequest).toHaveBeenCalledWith('resource:bitcoin:', 500, expect.any(Number));
  });

  it('uses the outer route catch when an unexpected rejection escapes the handler', async () => {
    const app = createMcpHttpApp();
    mocks.auditLog.mockRejectedValueOnce(new Error('audit down'));

    await request(app)
      .post('/mcp')
      .send({ method: 'tools/list' })
      .expect(500)
      .expect(response => {
        expect(response.body.error.message).toBe('Internal server error');
      });
  });

  it('does not double-send when final metrics fail after writing a response', async () => {
    const app = createMcpHttpApp();
    mocks.recordMcpRequest.mockImplementationOnce(() => {
      throw new Error('metrics down');
    });

    await request(app)
      .post('/mcp')
      .set('mcp-protocol-version', '2025-11-25')
      .send({ method: 'tools/list' })
      .expect(202);

    expect(mocks.recordMcpRequest).toHaveBeenCalledWith('tools/list', 202, expect.any(Number));
  });
});
