/**
 * Sanctuary LLM Egress Proxy
 *
 * Isolated LLM egress service that handles provider calls in a separate security
 * domain. The backend owns database access and signing boundaries; this
 * sidecar owns provider calls and sanitized AI request handling only.
 */

import express, { Request, Response, NextFunction } from "express";
import { randomBytes } from "node:crypto";
import type { AiConfig } from "./aiClient";
import { config } from "./config";
import { createLogger } from "./logger";
import { exitNow } from "./processExit";
import { registerFatalProcessHandlers } from "./fatalProcessHandlers";
import { registerConsoleRoutes } from "./consoleRoutes";
import { requireLlmEgressProxySecret } from "./auth";
import { stampBootId } from "./bootId";
import {
  applyConfigUpdate,
  createDefaultAiConfig,
  createExpressErrorHandler,
} from "./llmEgressProxyRuntime";
import { registerConfigRoutes } from "./configRoutes";
import { registerLabelQueryRoutes } from "./labelQueryRoutes";
import { registerProviderRoutes } from "./providerRoutes";
import { registerInsightRoutes } from "./insightRoutes";
import { stopRateLimitCleanup } from "./rateLimit";
import type { ConfigBody } from "./requestSchemas";

const log = createLogger("AI");

const app = express();
const PORT = config.port;
const BACKEND_URL = config.backendUrl;

function generateSecureSecret(): string {
  return randomBytes(32).toString("hex");
}

const ENV_CONFIG_SECRET = config.configSecret;
const CONFIG_SECRET = ENV_CONFIG_SECRET || generateSecureSecret();
const IS_AUTO_GENERATED_SECRET = !ENV_CONFIG_SECRET;

let aiConfig: AiConfig = createDefaultAiConfig();
const getAiConfig = () => aiConfig;
const updateAiConfig = (update: ConfigBody) => {
  aiConfig = applyConfigUpdate(aiConfig, update);
  return aiConfig;
};

// First, so every response carries it: health, auth failures and errors too.
app.use(stampBootId);
app.use(express.json({ limit: "1mb" }));

app.use((req: Request, _res: Response, next: NextFunction) => {
  log.debug(`${req.method} ${req.path}`);
  next();
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    service: "sanctuary-llm-egress-proxy",
    aiEnabled: aiConfig.enabled,
    aiEndpoint: aiConfig.endpoint ? "(configured)" : "(not configured)",
    credentialConfigured: Boolean(aiConfig.apiKey),
    timestamp: new Date().toISOString(),
  });
});

app.use(requireLlmEgressProxySecret(CONFIG_SECRET));

registerConfigRoutes(app, { getAiConfig, updateAiConfig, log });
registerLabelQueryRoutes(app, { backendUrl: BACKEND_URL, getAiConfig, log });
registerProviderRoutes(app, { getAiConfig, log });
registerInsightRoutes(app, { getAiConfig, log });
registerConsoleRoutes(app, { getAiConfig });

app.use(createExpressErrorHandler(log));

let isShuttingDown = false;
let shutdownExitCode: 0 | 1 = 0;

function shutdown(signal: string, exitCode: 0 | 1 = 0): void {
  if (isShuttingDown) {
    if (exitCode === 1) {
      shutdownExitCode = 1;
    }
    log.warn(`Received ${signal} while shutdown is already in progress`);
    return;
  }
  isShuttingDown = true;
  shutdownExitCode = exitCode;

  log.info(`Received ${signal}, shutting down LLM egress proxy...`);
  stopRateLimitCleanup();

  const forceExit = setTimeout(() => {
    log.error("Forced LLM egress proxy shutdown after timeout");
    exitNow(1);
  }, 10000);
  forceExit.unref();

  server.close((err) => {
    clearTimeout(forceExit);
    if (err) {
      log.error("Error closing LLM egress proxy server", {
        error: err.message,
      });
      exitNow(1);
      return;
    }
    log.info("LLM egress proxy shutdown complete");
    exitNow(shutdownExitCode);
  });
  server.closeIdleConnections?.();
}

const server = app.listen(PORT, () => {
  log.info(`Sanctuary LLM Egress Proxy started on port ${PORT}`);
  log.info("Backend URL", { url: BACKEND_URL });
  log.info(
    "Security: isolated LLM egress proxy - no DB access, no keys, read-only metadata",
  );

  if (IS_AUTO_GENERATED_SECRET) {
    log.warn("LLM_EGRESS_PROXY_SECRET not set - using auto-generated secret");
    log.warn(
      "Backend config sync will be rejected unless it is configured with the same runtime secret",
    );
  } else {
    log.info("Config secret: configured via environment");
  }
});

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
registerFatalProcessHandlers({ log, shutdown, exitNow });
