import type { Express, Request, Response } from "express";
import { config, readEndpointPolicyEnv } from "./config";
import type { GetAiConfig } from "./llmEgressProxyRuntime";

interface StatusRouteDeps {
  secretConfigured: boolean;
  getAiConfig: GetAiConfig;
}

export function registerStatusRoutes(app: Express, deps: StatusRouteDeps): void {
  app.get("/health", (_req: Request, res: Response) => {
    const aiConfig = deps.getAiConfig();
    res.json({
      status: deps.secretConfigured ? "ok" : "degraded",
      service: "sanctuary-llm-egress-proxy",
      secretConfigured: deps.secretConfigured,
      aiEnabled: aiConfig.enabled,
      aiEndpoint: aiConfig.endpoint ? "(configured)" : "(not configured)",
      credentialConfigured: Boolean(aiConfig.apiKey),
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/status", (_req: Request, res: Response) => {
    const aiConfig = deps.getAiConfig();
    const policy = readEndpointPolicyEnv();
    res.json({
      service: "sanctuary-llm-egress-proxy",
      secretConfigured: deps.secretConfigured,
      aiEnabled: aiConfig.enabled,
      credentialConfigured: Boolean(aiConfig.apiKey),
      egressPolicy: {
        allowPublicHttps: policy.allowPublicHttps,
        allowedHosts: policy.allowedHosts,
        allowedCidrs: policy.allowedCidrs,
        hasConfiguredEndpoint: Boolean(aiConfig.endpoint),
      },
      rateLimit: {
        store: "memory",
        singleReplicaOnly: true,
        windowMs: config.rateLimitWindowMs,
        maxRequests: config.rateLimitMaxRequests,
      },
      timestamp: new Date().toISOString(),
    });
  });
}
