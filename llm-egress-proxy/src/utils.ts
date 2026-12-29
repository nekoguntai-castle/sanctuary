/**
 * LLM Egress Proxy Utilities
 *
 * Shared helpers for the isolated LLM egress proxy.
 * This container doesn't share dependencies with the main app,
 * so these utilities are standalone.
 */

import { createLogger } from "./logger";

const log = createLogger("AI:UTIL");
export const BACKEND_FETCH_TIMEOUT_MS = 10000;

/**
 * Extract a user-friendly error message from an unknown error
 */
export function extractErrorMessage(
  error: unknown,
  fallback = "Unknown error",
): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return fallback;
}

function trimEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "");
}

/**
 * Normalize an Ollama endpoint to its base URL.
 * Strips OpenAI-compatible suffixes before using Ollama-native APIs.
 */
export function normalizeOllamaBaseUrl(endpoint: string): string {
  return trimEndpoint(endpoint)
    .replace(/\/v1\/chat\/completions$/, "")
    .replace(/\/v1$/, "");
}

/**
 * Normalize an OpenAI-compatible base URL. LM Studio commonly documents
 * `http://host:1234/v1`, while operators may also paste the root URL or
 * full chat-completions URL.
 */
export function normalizeOpenAIBaseUrl(endpoint: string): string {
  const base = trimEndpoint(endpoint);
  if (base.endsWith("/v1/chat/completions")) {
    return base.replace(/\/chat\/completions$/, "");
  }
  if (base.endsWith("/chat/completions")) {
    return base.replace(/\/chat\/completions$/, "");
  }
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

/**
 * Normalize any supported provider endpoint to its chat-completions URL.
 */
export function normalizeChatCompletionsUrl(endpoint: string): string {
  return `${normalizeOpenAIBaseUrl(endpoint)}/chat/completions`;
}

async function cancelResponseBody(
  response: Pick<Response, "body">,
): Promise<void> {
  try {
    await response.body?.cancel();
  } catch (error) {
    log.debug("Failed to cancel backend response body", {
      error: extractErrorMessage(error),
    });
  }
}

/**
 * Fetch data from the backend's internal API
 *
 * @param backendUrl - Base backend URL
 * @param path - API path (e.g., '/internal/ai/tx/123')
 * @param authToken - Bearer token for authentication
 * @param label - Label for logging context
 */
export async function fetchFromBackend<T>(
  backendUrl: string,
  path: string,
  authToken: string,
  label: string,
): Promise<BackendFetchResult<T>> {
  try {
    const response = await fetch(`${backendUrl}${path}`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(BACKEND_FETCH_TIMEOUT_MS),
    });

    if (response.status === 401 || response.status === 403) {
      await cancelResponseBody(response);
      log.warn(`Auth failed for ${label}`, { status: response.status });
      return { success: false, error: "auth_failed", status: response.status };
    }

    if (response.status === 404) {
      await cancelResponseBody(response);
      log.warn(`Not found for ${label}`);
      return { success: false, error: "not_found", status: response.status };
    }

    if (!response.ok) {
      await cancelResponseBody(response);
      log.error(`Failed to fetch ${label}`, { status: response.status });
      return { success: false, error: "server_error", status: response.status };
    }

    const data = await response.json();
    return { success: true, data: data as T };
  } catch (error) {
    log.error(`Failed to fetch ${label}`, {
      error: extractErrorMessage(error),
    });
    return { success: false, error: "network_error" };
  }
}

/**
 * Backend fetch result with explicit error handling
 */
export interface BackendFetchResult<T> {
  success: boolean;
  data?: T;
  error?: "auth_failed" | "not_found" | "server_error" | "network_error";
  status?: number;
}
