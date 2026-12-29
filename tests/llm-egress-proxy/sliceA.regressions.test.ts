import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchTransactionContext,
  fetchWalletContext,
  fetchWalletLabels,
} from "../../llm-egress-proxy/src/backendContextClient";
import {
  QueryBodySchema,
  SuggestLabelBodySchema,
} from "../../llm-egress-proxy/src/requestSchemas";
import { normalizeProxyTransactionFilterType } from "../../llm-egress-proxy/src/transactionTypes";
import { createExpressErrorHandler } from "../../llm-egress-proxy/src/llmEgressProxyRuntime";
import { parseStructuredResponse } from "../../llm-egress-proxy/src/aiClient";
import { resolveWalletReferenceFromPrompt } from "../../llm-egress-proxy/src/walletReferenceResolver";
import { buildFallbackToolPlan } from "../../llm-egress-proxy/src/consoleProtocolPlanning";
import * as utils from "../../llm-egress-proxy/src/utils";
import { formatRateLimitWindow } from "../../llm-egress-proxy/src/rateLimit";
import { registerProviderRoutes } from "../../llm-egress-proxy/src/providerRoutes";

describe("llm-egress-proxy Slice A regressions", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  describe("path traversal defense", () => {
    it("URL-encodes txId and walletId in backend context requests", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ ok: true }),
      });

      await fetchTransactionContext(
        "http://backend:3001",
        "../admin?x=1#frag",
        "tok",
      );
      await fetchWalletLabels(
        "http://backend:3001",
        "w/../../secret?a=1",
        "tok",
      );
      await fetchWalletContext("http://backend:3001", "id#hash", "tok");

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "http://backend:3001/internal/ai/tx/..%2Fadmin%3Fx%3D1%23frag",
        expect.any(Object),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "http://backend:3001/internal/ai/wallet/w%2F..%2F..%2Fsecret%3Fa%3D1/labels",
        expect.any(Object),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        "http://backend:3001/internal/ai/wallet/id%23hash/context",
        expect.any(Object),
      );
    });

    it("accepts valid IDs and rejects traversal or URL delimiters in request schemas", () => {
      const validIds = [
        "550e8400-e29b-41d4-a716-446655440000",
        "a".repeat(64),
        "wallet_1-slug",
      ];
      for (const id of validIds) {
        expect(
          SuggestLabelBodySchema.parse({ transactionId: id }).transactionId,
        ).toBe(id);
        expect(
          QueryBodySchema.parse({ query: "recent", walletId: id }).walletId,
        ).toBe(id);
      }

      const invalidIds = [
        "../other",
        "tx/123",
        "tx..123",
        "tx?foo=bar",
        "tx#frag",
        "tx with space",
        "tx%2F123",
      ];
      for (const badId of invalidIds) {
        expect(() =>
          SuggestLabelBodySchema.parse({ transactionId: badId }),
        ).toThrow();
        expect(() =>
          QueryBodySchema.parse({ query: "recent", walletId: badId }),
        ).toThrow();
      }
    });
  });

  describe("transaction type alias prototype safety", () => {
    it("returns null for Object.prototype property names", () => {
      for (const key of [
        "constructor",
        "toString",
        "__proto__",
        "valueOf",
        "hasOwnProperty",
      ]) {
        expect(normalizeProxyTransactionFilterType(key)).toBeNull();
      }
      expect(normalizeProxyTransactionFilterType("send")).toBe("sent");
      expect(normalizeProxyTransactionFilterType("receive")).toBe("received");
      expect(normalizeProxyTransactionFilterType("consolidation")).toBe(
        "consolidation",
      );
    });
  });

  describe("Express 4xx error handling", () => {
    function makeRes(headersSent = false) {
      const res = {
        headersSent,
        status: vi.fn(),
        json: vi.fn(),
      };
      res.status.mockReturnValue(res);
      return res;
    }

    it("returns 4xx status and logs at warn for client errors", () => {
      const log = { warn: vi.fn(), error: vi.fn() };
      const handler = createExpressErrorHandler(log);
      const next = vi.fn();

      const badJsonRes = makeRes();
      const badJsonErr = Object.assign(new SyntaxError("Unexpected token"), {
        status: 400,
      });
      handler(badJsonErr, {} as never, badJsonRes as never, next);
      expect(badJsonRes.status).toHaveBeenCalledWith(400);
      expect(badJsonRes.json).toHaveBeenCalledWith({ error: "Bad request" });
      expect(log.warn).toHaveBeenCalledWith("Client request error", {
        status: 400,
        error: "Unexpected token",
      });
      expect(log.error).not.toHaveBeenCalled();

      const tooLargeRes = makeRes();
      const tooLargeErr = Object.assign(new Error("request entity too large"), {
        statusCode: 413,
      });
      handler(tooLargeErr, {} as never, tooLargeRes as never, next);
      expect(tooLargeRes.status).toHaveBeenCalledWith(413);
      expect(tooLargeRes.json).toHaveBeenCalledWith({
        error: "Payload too large",
      });
    });

    it("returns 500 and logs at error for non-4xx errors and delegates when headersSent", () => {
      const log = { warn: vi.fn(), error: vi.fn() };
      const handler = createExpressErrorHandler(log);
      const next = vi.fn();

      const serverRes = makeRes();
      handler(new Error("boom"), {} as never, serverRes as never, next);
      expect(serverRes.status).toHaveBeenCalledWith(500);
      expect(serverRes.json).toHaveBeenCalledWith({ error: "Internal error" });
      expect(log.error).toHaveBeenCalledWith("Unhandled error", {
        error: "boom",
      });

      const sentRes = makeRes(true);
      const sentErr = new Error("late");
      handler(sentErr, {} as never, sentRes as never, next);
      expect(next).toHaveBeenCalledWith(sentErr);
      expect(sentRes.status).not.toHaveBeenCalled();
    });
  });

  describe("lazy parseStructuredResponse", () => {
    it("parses valid JSON in a single JSON.parse pass without running lenient cleanup", () => {
      const parseSpy = vi.spyOn(JSON, "parse");
      const result = parseStructuredResponse('{"ok": true, "items": [1, 2]}');
      expect(result).toEqual({ ok: true, items: [1, 2] });
      expect(parseSpy).toHaveBeenCalledTimes(1);
    });

    it("falls back to stripping comments and trailing commas when strict parse fails", () => {
      const parseSpy = vi.spyOn(JSON, "parse");
      const raw = '{\n  "url": "https://example.test", // comment\n  "items": [1, 2,],\n}';
      expect(parseStructuredResponse(raw)).toEqual({
        url: "https://example.test",
        items: [1, 2],
      });
      expect(parseSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("wallet resolver and lazy fallback planning", () => {
    it("matches quoted wallet references with precomputed quoted segments", () => {
      const result = resolveWalletReferenceFromPrompt({
        prompt: 'Compare "Other" with \'A\'',
        wallets: [
          { id: "w-1", name: "Vault" },
          { id: "w-2", name: "A" },
          { id: "w-3", name: "Savings" },
        ],
        scopedWalletIds: ["w-1", "w-2", "w-3"],
      });
      expect(result).toEqual({ ok: true, walletId: "w-2" });
    });

    it("short-circuits fallback planning once a higher-priority builder produces tool calls", () => {
      const plan = buildFallbackToolPlan(
        {
          prompt: "what are the current fee estimates for my transactions?",
          maxToolCalls: 2,
          scope: { kind: "wallet_set", walletIds: ["w-1", "w-2"] },
          context: {
            mode: "auto",
            wallets: [
              { id: "w-1", name: "Main" },
              { id: "w-2", name: "Savings" },
            ],
          },
          tools: [
            {
              name: "get_fee_estimates",
              title: "Fee Estimates",
              description: "Fee estimates",
              sensitivity: "public",
              requiredScope: "authenticated",
              inputFields: [],
            },
            {
              name: "query_transactions",
              title: "Transactions",
              description: "Query txs",
              sensitivity: "wallet",
              requiredScope: "wallet",
              inputFields: ["walletId"],
            },
          ],
        },
        2,
      );

      expect(plan.toolCalls).toEqual([
        {
          name: "get_fee_estimates",
          input: {},
          reason: "Fallback plan for fee estimate request.",
        },
      ]);
      expect(plan.warnings).toEqual(["fallback_plan_applied"]);
    });
  });

  describe("resource cleanup and rate limit headers", () => {
    it.each([401, 403, 404, 500])(
      "cancels unconsumed response body on HTTP %i backend errors",
      async (status) => {
        const cancel = vi.fn().mockResolvedValue(undefined);
        fetchMock.mockResolvedValueOnce({
          ok: false,
          status,
          body: { cancel },
        });

        const result = await utils.fetchFromBackend(
          "http://backend:3001",
          "/internal/ai/tx/tx-1",
          "token",
          "tx context",
        );

        expect(result.success).toBe(false);
        expect(cancel).toHaveBeenCalledTimes(1);
      },
    );

    it("handles body.cancel() rejections without failing error classification", async () => {
      const cancel = vi.fn().mockRejectedValue(new Error("already disturbed"));
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        body: { cancel },
      });

      await expect(
        utils.fetchFromBackend(
          "http://backend:3001",
          "/internal/ai/tx/tx-1",
          "token",
          "tx context",
        ),
      ).resolves.toEqual({ success: false, error: "not_found", status: 404 });
    });

    it("emits standard rate-limit headers on header-capable responses and formats custom windows", async () => {
      expect(formatRateLimitWindow(60_000)).toBe("per minute");
      expect(formatRateLimitWindow(120_000)).toBe("per 2 minutes");
      expect(formatRateLimitWindow(45_000)).toBe("per 45s");

      const { rateLimit, stopRateLimitCleanup } = await import(
        "../../llm-egress-proxy/src/rateLimit"
      );
      const makeHeaderRes = () => {
        const headers = new Map<string, string>();
        const res = {
          headersSent: false,
          setHeader: vi.fn((name: string, value: string | number) => {
            headers.set(name.toLowerCase(), String(value));
            return res;
          }),
          getHeader: vi.fn((name: string) => headers.get(name.toLowerCase())),
          status: vi.fn(),
          json: vi.fn(),
        };
        res.status.mockReturnValue(res);
        return { res, headers };
      };
      const req = {
        ip: "10.0.0.50",
        method: "POST",
        path: "/analyze",
        headers: { "x-llm-egress-rate-key": "user:hdr" },
        app: { get: vi.fn().mockReturnValue(false) },
      };

      for (let i = 0; i < 10; i++) {
        const { res } = makeHeaderRes();
        await rateLimit(req as never, res as never, vi.fn());
        expect(res.setHeader).toHaveBeenCalledWith(
          "RateLimit-Limit",
          expect.any(String),
        );
      }

      const { res: blockedRes, headers } = makeHeaderRes();
      await rateLimit(req as never, blockedRes as never, vi.fn());
      expect(blockedRes.status).toHaveBeenCalledWith(429);
      expect(headers.get("retry-after")).toBe("60");
      expect(blockedRes.json).toHaveBeenCalledWith({
        error:
          "Rate limit exceeded. AI requests are limited to 10 per minute. Please wait 60s before trying again.",
        retryAfter: 60,
      });
      stopRateLimitCleanup();
    });
  });

  describe("slimming", () => {
    it("removes dead normalizeOllamaChatUrl and unused backendUrl dependency", () => {
      expect("normalizeOllamaChatUrl" in utils).toBe(false);

      const post = vi.fn();
      const get = vi.fn();
      registerProviderRoutes(
        { post, get } as never,
        {
          getAiConfig: () => ({
            enabled: false,
            endpoint: "",
            model: "",
          }),
          log: {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
          },
        },
      );
      expect(get).toHaveBeenCalledWith(
        "/list-models",
        expect.any(Function),
        expect.any(Function),
      );
    });
  });
});
