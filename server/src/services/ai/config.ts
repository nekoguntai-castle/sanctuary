/**
 * AI Configuration and Sync
 *
 * Manages AI configuration from system settings and syncs it
 * to the LLM egress proxy with hash-based change detection.
 *
 * SECURITY: Only syncs when config actually changes (hash-based detection)
 * SECURITY: Requires LLM_EGRESS_PROXY_SECRET for authentication
 */

import { z } from "zod";
import { systemSettingRepository } from "../../repositories";
import { createLogger } from "../../utils/logger";
import { getErrorMessage } from "../../utils/errors";
import {
  safeJsonParse,
  safeJsonParseUntyped,
  SystemSettingSchemas,
} from "../../utils/safeJson";
import { createHash } from "crypto";
import { decrypt } from "../../utils/encryption";
import { getConfig } from "../../config";
import { getRedisClient, isRedisConnected } from "../../infrastructure/redis";
import type { AIConfig, ConfigSyncState } from "./types";
import {
  AI_ACTIVE_PROVIDER_PROFILE_ID_KEY,
  AI_PROVIDER_PROFILES_KEY,
  buildAIProviderProfileState,
} from "./providerProfile";
import {
  AI_PROVIDER_CREDENTIALS_KEY,
  parseAIProviderCredentials,
} from "./providerCredentials";
import {
  buildLlmEgressProxyJsonHeaders,
  getLlmEgressProxyServiceSecret,
} from "./llmEgressProxyClient";

const log = createLogger("AI:CONFIG");

// Re-sync config periodically to handle proxy restarts
const CONFIG_RESYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// One llm-egress-proxy serves every process (API replicas and the worker), and
// it holds only the last config it was sent. This process's `configSyncState`
// cannot see pushes from other processes, so the boot-scoped hash the proxy
// last received is recorded in Redis and a push is skipped only when both agree.
const SHARED_PROXY_CONFIG_HASH_KEY = "ai:llm-egress-proxy:config-hash";
const SHARED_PROXY_CONFIG_HASH_TTL_SEC = 24 * 60 * 60;

const SharedProxyConfigMarkerSchema = z.object({
  bootId: z.string().nullable(),
  hash: z.string(),
});

type SharedProxyConfigMarker = z.infer<typeof SharedProxyConfigMarkerSchema>;

/** `undefined` = no shared store (single process); `null` = unknown/missing. */
async function readSharedProxyConfigMarker(): Promise<SharedProxyConfigMarker | null | undefined> {
  const redis = getRedisClient();
  if (!redis) return undefined;
  if (!isRedisConnected()) return null; // unknown: push rather than skip
  try {
    const raw = await redis.get(SHARED_PROXY_CONFIG_HASH_KEY);
    if (!raw) return null;
    return safeJsonParse(raw, SharedProxyConfigMarkerSchema, null, SHARED_PROXY_CONFIG_HASH_KEY);
  } catch (error) {
    log.warn("Could not read shared LLM egress proxy config marker", {
      error: getErrorMessage(error),
    });
    return null;
  }
}

async function recordSharedProxyConfigMarker(bootId: string | null, hash: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis || !isRedisConnected()) return;
  try {
    await redis.set(
      SHARED_PROXY_CONFIG_HASH_KEY,
      JSON.stringify({ bootId, hash }),
      "EX",
      SHARED_PROXY_CONFIG_HASH_TTL_SEC,
    );
  } catch (error) {
    log.warn("Could not record shared LLM egress proxy config marker", {
      error: getErrorMessage(error),
    });
  }
}

async function clearSharedProxyConfigMarker(): Promise<void> {
  const redis = getRedisClient();
  if (!redis || !isRedisConnected() || typeof redis.del !== "function") return;
  try {
    await redis.del(SHARED_PROXY_CONFIG_HASH_KEY);
  } catch (error) {
    log.warn("Could not clear shared LLM egress proxy config marker", {
      error: getErrorMessage(error),
    });
  }
}

let configSyncState: ConfigSyncState = {
  lastHash: "",
  lastSyncTime: 0,
  syncSuccess: false,
};

let configSyncGeneration = 0;
let configSyncQueue: Promise<void> = Promise.resolve();

function enqueueConfigSync<T>(operation: () => Promise<T>): Promise<T> {
  const run = configSyncQueue.then(operation);
  configSyncQueue = run.then(() => undefined);
  return run;
}

const SUPERSEDED_CONFIG_SYNC_RESULT: ConfigSyncResult = {
  success: false,
  reason: "config_superseded",
  error: "AI configuration changed during sync",
};

// Must match PROXY_BOOT_ID_HEADER in llm-egress-proxy/src/bootId.ts (the proxy
// is network-isolated and shares no code with the server).
const PROXY_BOOT_ID_HEADER = "x-sanctuary-proxy-boot-id";
let lastProxyBootId: string | null = null;

/**
 * The proxy stamps every response with an id that changes when it restarts.
 * A new id means the proxy lost its in-memory config, so the cached successful
 * sync is forgotten and the next ensureLlmProxyConfigured pushes again. This
 * covers the routes that answer 200 or 400 while unconfigured.
 * Returns true when a boot-id transition was observed.
 */
function observeProxyBootId(response: Response): boolean {
  const bootId = response.headers?.get(PROXY_BOOT_ID_HEADER);
  if (!bootId) return false;
  const restarted = lastProxyBootId !== null && lastProxyBootId !== bootId;
  if (restarted) {
    log.info("LLM egress proxy restarted; its config will be pushed again");
    configSyncState.syncSuccess = false;
  }
  lastProxyBootId = bootId;
  return restarted;
}

/**
 * Generate a hash of the config for change detection
 */
function hashConfig(config: AIConfig): string {
  const data = JSON.stringify({
    enabled: config.enabled,
    endpoint: config.endpoint,
    model: config.model,
    providerProfileId: config.providerProfileId,
    providerType: config.providerType,
    credentialConfigured: Boolean(config.apiKey),
    credentialConfiguredAt: config.credentialConfiguredAt ?? "",
  });
  return createHash("sha256").update(data).digest("hex");
}

interface ActiveProviderCredentialSyncState {
  apiKey?: string;
  credentialConfiguredAt?: string;
}

export interface ConfigSyncResult {
  success: boolean;
  status?: number;
  error?: string;
  reason?: string;
}

export type LlmProxyReadinessResult =
  | { ready: true; config: AIConfig }
  | { ready: false; reason: "provider_not_configured" }
  | {
      ready: false;
      reason: "provider_config_sync_failed";
      syncResult: ConfigSyncResult;
    };

function getStringField(
  value: unknown,
  field: string,
): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const fieldValue = (value as Record<string, unknown>)[field];
  return typeof fieldValue === "string" && fieldValue.trim()
    ? fieldValue.trim()
    : undefined;
}

async function buildFailedConfigSyncResult(
  response: Response,
): Promise<ConfigSyncResult> {
  const body = await response.json().catch(() => undefined);
  return {
    success: false,
    status: response.status,
    error: getStringField(body, "error") ?? "Failed to sync AI configuration",
    reason: getStringField(body, "reason"),
  };
}

export function describeConfigSyncFailure(result: ConfigSyncResult): string {
  const error = result.error ?? "Failed to sync AI configuration";

  if (result.reason === "host_not_allowed") {
    return `${error}: host_not_allowed. Private LAN IP endpoints are allowed once saved in AI settings, and host.docker.internal reaches the Docker host; public endpoints need HTTPS with LLM_EGRESS_PROXY_ALLOW_PUBLIC_HTTPS=true or an LLM_EGRESS_PROXY_ALLOWED_HOSTS entry.`;
  }

  if (result.reason) {
    return `${error}: ${result.reason}`;
  }

  if (result.status) {
    return `${error} (HTTP ${result.status})`;
  }

  return error;
}

function getActiveProviderCredentialSyncState(
  credentialsValue: unknown,
  profileId: string,
): ActiveProviderCredentialSyncState {
  const credentials = parseAIProviderCredentials(credentialsValue);
  const credential = credentials[profileId];

  if (!credential?.encryptedApiKey || credential.disabledReason) {
    return {};
  }

  try {
    return {
      apiKey: decrypt(credential.encryptedApiKey),
      credentialConfiguredAt: credential.configuredAt,
    };
  } catch (error) {
    // Fail closed: keep the proxy credential-free when stored encrypted
    // material cannot be decrypted, and log only metadata.
    log.warn("Failed to decrypt AI provider credential", {
      providerProfileId: profileId,
      error: getErrorMessage(error),
    });
    return {};
  }
}

/** System settings that make up the config pushed to the LLM egress proxy. */
export const AI_CONFIG_SETTING_KEYS: readonly string[] = [
  "aiEnabled",
  "aiEndpoint",
  "aiModel",
  AI_PROVIDER_PROFILES_KEY,
  AI_ACTIVE_PROVIDER_PROFILE_ID_KEY,
  AI_PROVIDER_CREDENTIALS_KEY,
];

/** A disabled config never carries the credential to the proxy. */
function proxyConfigFor(config: AIConfig): AIConfig {
  return config.enabled ? config : { ...config, apiKey: undefined };
}

/**
 * Get AI configuration from system settings
 */
export async function getAIConfig(): Promise<AIConfig> {
  try {
    const settings = await systemSettingRepository.findByKeys([...AI_CONFIG_SETTING_KEYS]);

    let enabled = false;
    let endpoint = "";
    let model = "";
    let providerProfiles: unknown;
    let activeProviderProfileId = "";
    let providerCredentials: unknown;

    for (const setting of settings) {
      const key = setting.key;
      if (key === "aiEnabled") {
        enabled = safeJsonParse(
          setting.value,
          SystemSettingSchemas.boolean,
          false,
          "aiEnabled",
        );
      } else if (key === "aiEndpoint") {
        endpoint = safeJsonParse(
          setting.value,
          SystemSettingSchemas.string,
          "",
          "aiEndpoint",
        );
      } else if (key === "aiModel") {
        model = safeJsonParse(
          setting.value,
          SystemSettingSchemas.string,
          "",
          "aiModel",
        );
      } else if (key === AI_PROVIDER_PROFILES_KEY) {
        providerProfiles = safeJsonParseUntyped<unknown>(
          setting.value,
          undefined,
          AI_PROVIDER_PROFILES_KEY,
        );
      } else if (key === AI_ACTIVE_PROVIDER_PROFILE_ID_KEY) {
        activeProviderProfileId = safeJsonParse(
          setting.value,
          SystemSettingSchemas.string,
          "",
          AI_ACTIVE_PROVIDER_PROFILE_ID_KEY,
        );
      } else if (key === AI_PROVIDER_CREDENTIALS_KEY) {
        providerCredentials = safeJsonParseUntyped<unknown>(
          setting.value,
          undefined,
          AI_PROVIDER_CREDENTIALS_KEY,
        );
      }
    }

    const providerState = buildAIProviderProfileState({
      endpoint,
      model,
      providerProfiles,
      activeProviderProfileId,
    });

    const activeCredential = getActiveProviderCredentialSyncState(
      providerCredentials,
      providerState.aiActiveProviderProfile.id,
    );

    return {
      enabled,
      endpoint: providerState.aiActiveProviderProfile.endpoint,
      model: providerState.aiActiveProviderProfile.model,
      providerProfileId: providerState.aiActiveProviderProfile.id,
      providerType: providerState.aiActiveProviderProfile.providerType,
      apiKey: activeCredential.apiKey,
      credentialConfiguredAt: activeCredential.credentialConfiguredAt,
    };
  } catch (error) {
    log.error("Failed to get AI config", { error: getErrorMessage(error) });
    return {
      enabled: false,
      endpoint: "",
      model: "",
    };
  }
}

/** The proxy's 503/400 replies when it has no provider config (e.g. after a restart). */
async function isProxyUnconfiguredResponse(response: Response): Promise<boolean> {
  if (response.status !== 503 && response.status !== 400) return false;
  const probe = typeof response.clone === "function" ? response.clone() : response;
  const body: unknown = await probe.json().catch(() => null);
  if (!body || typeof body !== "object") return false;
  const { reason, error } = body as { reason?: unknown; error?: unknown };
  if (response.status === 400) {
    return error === "No AI endpoint configured";
  }
  return reason === "provider_not_configured" || error === "AI is not enabled";
}

function isProxyConfigEndpoint(input: string): boolean {
  try {
    return new URL(input).pathname.endsWith("/config");
  } catch {
    return input.endsWith("/config");
  }
}

export interface FetchLlmEgressProxyOptions {
  skipConfigRetry?: boolean;
}

/**
 * fetch() for calls to the LLM egress proxy. The proxy keeps its provider
 * config in memory and boots disabled, so after a restart it answers "not
 * configured" until the server pushes the config again. That reply forgets the
 * cached successful sync, clears the shared Redis marker, and—for outbound
 * calls other than /config when AI is configured—forces one config re-push and
 * replays the request once. Other 503s (the upstream provider is down) leave
 * the cache alone.
 */
export async function fetchLlmEgressProxy(
  input: string,
  init?: RequestInit,
  options?: FetchLlmEgressProxyOptions,
): Promise<Response> {
  const response = await fetch(input, init);
  const bootIdChanged = observeProxyBootId(response);
  const unconfigured = await isProxyUnconfiguredResponse(response);

  if (bootIdChanged || unconfigured) {
    configSyncGeneration += 1;
    if (unconfigured) {
      configSyncState.syncSuccess = false;
    }
    await clearSharedProxyConfigMarker();
  }

  if (unconfigured && !options?.skipConfigRetry && !isProxyConfigEndpoint(input)) {
    const generation = configSyncGeneration;
    const aiConfig = await getAIConfig();
    if (aiConfig.enabled && aiConfig.endpoint && aiConfig.model) {
      const syncResult = await syncConfigToLlmEgressProxyResult(aiConfig, true, generation);
      if (syncResult.success) {
        const retryResponse = await fetch(input, init);
        const retryBootChanged = observeProxyBootId(retryResponse);
        const retryUnconfigured = await isProxyUnconfiguredResponse(retryResponse);
        if (retryBootChanged || retryUnconfigured) {
          configSyncGeneration += 1;
          if (retryUnconfigured) {
            configSyncState.syncSuccess = false;
          }
          await clearSharedProxyConfigMarker();
        }
        return retryResponse;
      }
    }
  }

  return response;
}

async function sharedMarkerAllowsCachedSync(currentHash: string): Promise<boolean> {
  const marker = await readSharedProxyConfigMarker();
  return marker === undefined ||
    (marker !== null && marker.hash === currentHash && marker.bootId === lastProxyBootId);
}

/**
 * Sync configuration to LLM egress proxy
 * SECURITY: Only syncs when config actually changes (hash-based detection)
 * SECURITY: Requires LLM_EGRESS_PROXY_SECRET for authentication
 *
 * All pushes serialize through `configSyncQueue` and carry a monotonic
 * generation token so an older in-flight push cannot overwrite a newer
 * admin `forceSyncConfig()` disable in memory or Redis.
 */
export async function syncConfigToLlmEgressProxyResult(
  config: AIConfig,
  force = false,
  expectedGeneration = configSyncGeneration,
): Promise<ConfigSyncResult> {
  return enqueueConfigSync(() =>
    performConfigSync(config, force, expectedGeneration),
  );
}

async function performConfigSync(
  config: AIConfig,
  force: boolean,
  generation: number,
): Promise<ConfigSyncResult> {
  if (generation !== configSyncGeneration) {
    return SUPERSEDED_CONFIG_SYNC_RESULT;
  }

  const currentHash = hashConfig(config);
  const timeSinceLastSync = Date.now() - configSyncState.lastSyncTime;

  // Skip sync if config hasn't changed, last sync was successful, and within resync interval
  // This ensures we re-sync periodically to handle LLM egress proxy restarts
  if (
    !force &&
    configSyncState.lastHash === currentHash &&
    configSyncState.syncSuccess &&
    timeSinceLastSync < CONFIG_RESYNC_INTERVAL_MS
  ) {
    if (await sharedMarkerAllowsCachedSync(currentHash)) {
      return { success: true };
    }
  }

  // Warn if no secret is configured
  if (!getLlmEgressProxyServiceSecret()) {
    log.warn(
      "LLM_EGRESS_PROXY_SECRET not set - config sync will be rejected by LLM egress proxy",
    );
  }

  try {
    const response = await fetch(`${getLlmEgressProxyUrl()}/config`, {
      method: "POST",
      headers: buildLlmEgressProxyJsonHeaders({ includeConfigSecret: true }),
      body: JSON.stringify({
        enabled: config.enabled,
        endpoint: config.endpoint,
        model: config.model,
        providerProfileId: config.providerProfileId,
        providerType: config.providerType,
        apiKey: config.apiKey ?? "",
      }),
      signal: AbortSignal.timeout(5000),
    });

    // If a newer forceSyncConfig or invalidation arrived while this push was
    // in flight, discard this stale response so it never overwrites newer
    // sync state, proxy boot ID, or the shared Redis marker.
    if (generation !== configSyncGeneration) {
      return SUPERSEDED_CONFIG_SYNC_RESULT;
    }

    // Before the state below is written, so a push to a new boot counts.
    const bootIdChanged = observeProxyBootId(response);
    if (bootIdChanged) {
      await clearSharedProxyConfigMarker();
    }
    const syncResult = response.ok
      ? { success: true }
      : await buildFailedConfigSyncResult(response);

    // Update sync state
    configSyncState = {
      lastHash: currentHash,
      lastSyncTime: Date.now(),
      syncSuccess: syncResult.success,
    };

    if (!syncResult.success) {
      log.error("Failed to sync config to LLM egress proxy", {
        status: syncResult.status,
        reason: syncResult.reason,
      });
    } else {
      await recordSharedProxyConfigMarker(lastProxyBootId, currentHash);
      log.info("AI config synced to LLM egress proxy");
    }

    return syncResult;
  } catch (error) {
    log.error("Failed to sync config to LLM egress proxy", {
      error: getErrorMessage(error),
    });
    configSyncState.syncSuccess = false;
    return {
      success: false,
      error: "Failed to connect to LLM egress proxy for config sync",
    };
  }
}

export async function syncConfigToLlmEgressProxy(
  config: AIConfig,
  force = false,
): Promise<boolean> {
  const result = await syncConfigToLlmEgressProxyResult(config, force);
  return result.success;
}

/**
 * Load the active provider configuration and synchronize it before inference.
 * Callers must not invoke the LLM egress proxy unless this returns ready.
 */
export async function ensureLlmProxyConfigured(
  signal?: AbortSignal,
): Promise<LlmProxyReadinessResult> {
  signal?.throwIfAborted();
  const generation = configSyncGeneration;
  const config = await getAIConfig();
  signal?.throwIfAborted();

  if (!config.enabled || !config.endpoint || !config.model) {
    return { ready: false, reason: "provider_not_configured" };
  }

  const syncResult = await syncConfigToLlmEgressProxyResult(config, false, generation);
  signal?.throwIfAborted();
  if (!syncResult.success) {
    return {
      ready: false,
      reason: "provider_config_sync_failed",
      syncResult,
    };
  }

  return { ready: true, config };
}

/**
 * Force sync configuration to LLM egress proxy
 * Called when admin updates AI settings (adminSettingsService), so a disable
 * reaches the shared proxy at once and clears the credential it held.
 */
export async function forceSyncConfig(): Promise<boolean> {
  const generation = ++configSyncGeneration;
  const result = await enqueueConfigSync(async () => {
    const config = await getAIConfig();
    return performConfigSync(proxyConfigFor(config), true, generation);
  });
  return result.success;
}

/**
 * Get the LLM egress proxy URL
 */
export function getLlmEgressProxyUrl(): string {
  return getConfig().ai.llmEgressProxyUrl;
}
