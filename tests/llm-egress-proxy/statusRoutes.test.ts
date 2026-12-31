import { afterEach, describe, expect, it, vi } from "vitest";
import { registerStatusRoutes } from "../../llm-egress-proxy/src/statusRoutes";

function makeApp() {
  const routes = new Map<string, Function>();
  return {
    app: {
      get: (path: string, ...handlers: Function[]) =>
        routes.set(path, handlers.at(-1)!),
    },
    routes,
  };
}

function makeResponse() {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res;
}

describe("LLM egress proxy health and status routes", () => {
  afterEach(() => {
    delete process.env.LLM_EGRESS_PROXY_ALLOWED_HOSTS;
    delete process.env.LLM_EGRESS_PROXY_ALLOWED_CIDRS;
    delete process.env.LLM_EGRESS_PROXY_ALLOW_PUBLIC_HTTPS;
  });

  it("reports ok when secret is configured and degraded when auto-generated", () => {
    const okApp = makeApp();
    registerStatusRoutes(okApp.app as any, {
      secretConfigured: true,
      getAiConfig: () => ({
        enabled: true,
        endpoint: "http://host.docker.internal:11434",
        model: "llama3.2",
        apiKey: "secret",
      }),
    });
    const okRes = makeResponse();
    okApp.routes.get("/health")!({}, okRes);
    expect(okRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        secretConfigured: true,
        aiEnabled: true,
        credentialConfigured: true,
      }),
    );

    const degradedApp = makeApp();
    registerStatusRoutes(degradedApp.app as any, {
      secretConfigured: false,
      getAiConfig: () => ({
        enabled: false,
        endpoint: "",
        model: "",
      }),
    });
    const degradedRes = makeResponse();
    degradedApp.routes.get("/health")!({}, degradedRes);
    expect(degradedRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "degraded",
        secretConfigured: false,
      }),
    );
  });

  it("exposes effective egress policy summary on /status", () => {
    process.env.LLM_EGRESS_PROXY_ALLOWED_HOSTS = "api.openai.com,*.local";
    process.env.LLM_EGRESS_PROXY_ALLOWED_CIDRS = "192.168.1.0/24";
    process.env.LLM_EGRESS_PROXY_ALLOW_PUBLIC_HTTPS = "true";

    const { app, routes } = makeApp();
    registerStatusRoutes(app as any, {
      secretConfigured: true,
      getAiConfig: () => ({
        enabled: true,
        endpoint: "http://192.168.1.50:11434",
        model: "llama3.2",
      }),
    });

    const res = makeResponse();
    routes.get("/status")!({}, res);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        service: "sanctuary-llm-egress-proxy",
        secretConfigured: true,
        egressPolicy: {
          allowPublicHttps: true,
          allowedHosts: ["api.openai.com", "*.local"],
          allowedCidrs: ["192.168.1.0/24"],
          hasConfiguredEndpoint: true,
        },
        rateLimit: {
          store: "memory",
          singleReplicaOnly: true,
          windowMs: expect.any(Number),
          maxRequests: expect.any(Number),
        },
      }),
    );
  });
});
