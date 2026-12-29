import { describe, expect, it, vi } from 'vitest';
import type express from 'express';
import { createGatewayErrorHandler } from '../../../src/middleware/errorHandler';

function makeResponse(headersSent = false) {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  return {
    res: { headersSent, status, json } as unknown as express.Response,
    status,
    json,
  };
}

describe('createGatewayErrorHandler', () => {
  it('preserves 4xx client errors from err.status and err.statusCode and logs at warn', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const handler = createGatewayErrorHandler(log, 'production');
    const next = vi.fn();

    const cases = [
      { err: Object.assign(new SyntaxError('Invalid JSON'), { status: 400 }), status: 400, label: 'Bad Request' },
      { err: Object.assign(new Error('Not allowed by CORS'), { status: 403 }), status: 403, label: 'Forbidden' },
      { err: Object.assign(new Error('request entity too large'), { statusCode: 413 }), status: 413, label: 'Payload Too Large' },
      { err: Object.assign(new Error('Unprocessable'), { status: 422 }), status: 422, label: 'Client Error' },
    ];

    for (const testCase of cases) {
      const { res, status, json } = makeResponse();
      handler(testCase.err, {} as express.Request, res, next);
      expect(status).toHaveBeenCalledWith(testCase.status);
      expect(json).toHaveBeenCalledWith({
        error: testCase.label,
        message: testCase.err.message,
      });
    }

    expect(log.warn).toHaveBeenCalledTimes(cases.length);
    expect(log.error).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 500 with generic message in production and detailed message in development', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const next = vi.fn();

    const prodHandler = createGatewayErrorHandler(log, 'production');
    const prod = makeResponse();
    prodHandler(new Error('db crash'), {} as express.Request, prod.res, next);
    expect(prod.status).toHaveBeenCalledWith(500);
    expect(prod.json).toHaveBeenCalledWith({
      error: 'Internal Server Error',
      message: 'An unexpected error occurred',
    });

    const devHandler = createGatewayErrorHandler(log, 'development');
    const dev = makeResponse();
    devHandler(Object.assign(new Error('upstream down'), { status: 503 }), {} as express.Request, dev.res, next);
    expect(dev.status).toHaveBeenCalledWith(500);
    expect(dev.json).toHaveBeenCalledWith({
      error: 'Internal Server Error',
      message: 'upstream down',
    });
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  it('delegates to next(err) when headers have already been sent', () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const handler = createGatewayErrorHandler(log, 'production');
    const { res, status } = makeResponse(true);
    const next = vi.fn();
    const err = new Error('late failure');

    handler(err, {} as express.Request, res, next);

    expect(next).toHaveBeenCalledWith(err);
    expect(status).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});
