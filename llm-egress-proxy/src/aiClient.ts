import { AI_REQUEST_TIMEOUT_MS } from "./constants";
import { createLogger } from "./logger";
import { extractErrorMessage, normalizeChatCompletionsUrl } from "./utils";
import {
  requireAllowedProviderEndpoint,
  withApprovedProviderEndpoint,
} from "./endpointPolicy";
import { requestProviderEndpoint } from "./providerHttpClient";

const log = createLogger("AI");

export interface AiConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
  providerProfileId?: string;
  providerType?: string;
  apiKey?: string;
}

export interface AiRequestOptions {
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  allowReasoningContent?: boolean;
}

export type AiRequestFailureReason =
  | "not_configured"
  | "endpoint_not_allowed"
  | "timeout"
  | "http_error"
  | "invalid_response"
  | "request_failed";

export type AiRequestResult =
  | { ok: true; content: string }
  | {
      ok: false;
      reason: AiRequestFailureReason;
      message: string;
      status?: number;
    };

type ChatMessage = { role: string; content: string };
type AiRequestOptionsInput = number | AiRequestOptions | undefined;

interface NormalizedAiRequestOptions {
  timeoutMs: number;
  temperature: number;
  maxTokens: number;
  allowReasoningContent: boolean;
}

function numberOrDefault(
  value: number | undefined,
  defaultValue: number,
): number {
  return value === undefined ? defaultValue : value;
}

function booleanOrDefault(
  value: boolean | undefined,
  defaultValue: boolean,
): boolean {
  return value === undefined ? defaultValue : value;
}

export function buildProviderHeaders(
  aiConfig: AiConfig,
): Record<string, string> {
  // Ollama usually needs no auth; hosted OpenAI-compatible providers use bearer.
  return {
    "Content-Type": "application/json",
    ...(aiConfig.apiKey ? { Authorization: `Bearer ${aiConfig.apiKey}` } : {}),
  };
}

const normalizeRequestOptions = (
  options: AiRequestOptionsInput,
  defaults: NormalizedAiRequestOptions,
): NormalizedAiRequestOptions => {
  if (typeof options === "number") {
    return {
      timeoutMs: options,
      temperature: defaults.temperature,
      maxTokens: defaults.maxTokens,
      allowReasoningContent: defaults.allowReasoningContent,
    };
  }

  if (!options) return defaults;

  return {
    timeoutMs: numberOrDefault(options.timeoutMs, defaults.timeoutMs),
    temperature: numberOrDefault(options.temperature, defaults.temperature),
    maxTokens: numberOrDefault(options.maxTokens, defaults.maxTokens),
    allowReasoningContent: booleanOrDefault(
      options.allowReasoningContent,
      defaults.allowReasoningContent,
    ),
  };
};

const buildFailure = (
  reason: AiRequestFailureReason,
  message: string,
  status?: number,
): AiRequestResult => {
  return status === undefined
    ? { ok: false, reason, message }
    : { ok: false, reason, message, status };
};

const truncateErrorBody = (body: string): string => {
  return body.trim().replace(/\s+/g, " ").slice(0, 500);
};

const parseProviderJson = (body: Buffer): unknown => {
  return JSON.parse(body.toString("utf8"));
};

const isResponseTooLargeError = (error: unknown): boolean => {
  return (
    error instanceof Error && error.name === "ProviderResponseTooLargeError"
  );
};

const getTextValue = (value: unknown): string | null => {
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const extractContentParts = (value: unknown): string | null => {
  if (!Array.isArray(value)) return null;

  const parts = value
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      const record = part as Record<string, unknown>;
      return getTextValue(record.text) ?? getTextValue(record.content) ?? "";
    })
    .filter(Boolean);

  return parts.length > 0 ? parts.join("\n").trim() : null;
};

const extractResponseContent = (
  data: unknown,
  allowReasoningContent: boolean,
): string | null => {
  const choices = (
    data as {
      choices?: Array<{
        text?: unknown;
        message?: {
          content?: unknown;
          reasoning_content?: unknown;
          reasoning?: unknown;
        };
      }>;
    }
  )?.choices;
  const choice = choices?.[0];
  const message = choice?.message;
  const content =
    getTextValue(message?.content) ??
    extractContentParts(message?.content) ??
    getTextValue(choice?.text);
  if (content) return content;

  if (!allowReasoningContent) return null;

  return (
    getTextValue(message?.reasoning_content) ??
    getTextValue(message?.reasoning) ??
    null
  );
};

const callChatCompletions = async (
  aiConfig: AiConfig,
  messages: ChatMessage[],
  options: NormalizedAiRequestOptions,
  logMessage: string,
): Promise<AiRequestResult> => {
  if (!aiConfig.enabled || !aiConfig.endpoint || !aiConfig.model) {
    return buildFailure(
      "not_configured",
      "AI endpoint or model is not configured",
    );
  }

  return withApprovedProviderEndpoint(aiConfig.endpoint, async () => {
    try {
      requireAllowedProviderEndpoint(aiConfig.endpoint);
    } catch (error) {
      const reason = extractErrorMessage(error);
      log.error("Provider endpoint rejected", { reason });
      return buildFailure(
        "endpoint_not_allowed",
        `AI endpoint rejected by proxy policy: ${reason}`,
      );
    }

    const endpoint = normalizeChatCompletionsUrl(aiConfig.endpoint);
    log.info(logMessage, {
      providerType: aiConfig.providerType ?? "unknown",
      credentialConfigured: Boolean(aiConfig.apiKey),
      maxTokens: options.maxTokens,
    });

    try {
      const response = await requestProviderEndpoint({
        url: endpoint,
        method: "POST",
        headers: buildProviderHeaders(aiConfig),
        body: JSON.stringify({
          model: aiConfig.model,
          messages,
          temperature: options.temperature,
          max_tokens: options.maxTokens,
        }),
        timeoutMs: options.timeoutMs,
      });

      if (!response.ok) {
        const body = response.body.toString("utf8");
        const suffix = body ? `: ${truncateErrorBody(body)}` : "";
        log.error("External AI error", { status: response.status });
        return buildFailure(
          "http_error",
          `AI endpoint returned status ${response.status}${suffix}`,
          response.status,
        );
      }

      let data: unknown;
      try {
        data = parseProviderJson(response.body);
      } catch {
        log.error("Invalid JSON response from external AI");
        return buildFailure(
          "invalid_response",
          "Invalid JSON response from AI endpoint",
        );
      }

      const content = extractResponseContent(
        data,
        options.allowReasoningContent,
      );
      if (!content) {
        log.error("No message content in response");
        return buildFailure(
          "invalid_response",
          "AI endpoint response did not include message content",
        );
      }

      return { ok: true, content };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        log.error("Request timeout", { timeoutMs: options.timeoutMs });
        return buildFailure(
          "timeout",
          `AI endpoint request timed out after ${options.timeoutMs}ms`,
        );
      }

      if (isResponseTooLargeError(error)) {
        log.error("AI endpoint response exceeded the response size limit");
        return buildFailure(
          "invalid_response",
          "AI endpoint response exceeded the response size limit",
        );
      }

      const message = extractErrorMessage(error);
      log.error("Request failed", { error: message });
      return buildFailure(
        "request_failed",
        `AI endpoint request failed: ${message}`,
      );
    }
  });
};

/**
 * Call external AI endpoint.
 */
export async function callExternalAI(
  aiConfig: AiConfig,
  prompt: string,
  timeout = AI_REQUEST_TIMEOUT_MS,
): Promise<string | null> {
  const result = await callChatCompletions(
    aiConfig,
    [{ role: "user", content: prompt }],
    normalizeRequestOptions(timeout, {
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      temperature: 0.7,
      maxTokens: 500,
      allowReasoningContent: false,
    }),
    "Calling external AI",
  );
  return result.ok ? result.content : null;
}

/**
 * Call external AI with multi-message support for analysis and chat.
 */
export async function callExternalAIWithMessagesResult(
  aiConfig: AiConfig,
  messages: ChatMessage[],
  options?: number | AiRequestOptions,
): Promise<AiRequestResult> {
  return callChatCompletions(
    aiConfig,
    messages,
    normalizeRequestOptions(options, {
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      temperature: 0.7,
      maxTokens: 2000,
      allowReasoningContent: false,
    }),
    "Calling external AI (multi-message)",
  );
}

export async function callExternalAIWithMessages(
  aiConfig: AiConfig,
  messages: ChatMessage[],
  options?: number | AiRequestOptions,
): Promise<string | null> {
  const result = await callExternalAIWithMessagesResult(
    aiConfig,
    messages,
    options,
  );
  return result.ok ? result.content : null;
}

/**
 * Copy `text`, passing double-quoted strings through untouched and letting
 * `skipAt` decide what to drop outside them:
 * - `undefined`: keep `text[index]`
 * - `number`: drop `text[index..next)` and resume at `next`
 * - `null`: stop and keep the rest verbatim
 */
function stripOutsideStrings(
  text: string,
  skipAt: (index: number) => number | null | undefined,
): string {
  const parts: string[] = [];
  let chunkStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === "\\" ? 2 : 1;
      }
      i = end + 1;
      continue;
    }
    const next = skipAt(i);
    if (next === null) {
      parts.push(text.slice(chunkStart));
      return parts.join("");
    }
    if (next !== undefined) {
      if (i > chunkStart) parts.push(text.slice(chunkStart, i));
      chunkStart = next;
      i = next;
      continue;
    }
    i += 1;
  }
  if (chunkStart === 0) return text;
  if (chunkStart < text.length) parts.push(text.slice(chunkStart));
  return parts.join("");
}

function stripComments(text: string): string {
  return stripOutsideStrings(text, (i) => {
    if (text.startsWith("//", i)) {
      const newline = text.indexOf("\n", i);
      return newline === -1 ? text.length : newline;
    }
    if (text.startsWith("/*", i)) {
      // An unterminated block comment stays in place so parsing fails.
      const close = text.indexOf("*/", i + 2);
      return close === -1 ? null : close + 2;
    }
    return undefined;
  });
}

const CLOSER_AFTER_COMMA = /\s*[}\]]/y;

function stripTrailingCommas(text: string): string {
  return stripOutsideStrings(text, (i) => {
    if (text[i] !== ",") return undefined;
    CLOSER_AFTER_COMMA.lastIndex = i + 1;
    return CLOSER_AFTER_COMMA.test(text) ? i + 1 : undefined;
  });
}

/**
 * Remove JS-style comments, then trailing commas, outside double-quoted
 * strings. Comments go first so `, // note\n}` still loses its comma.
 */
function stripJsonExtras(text: string): string {
  return stripTrailingCommas(stripComments(text));
}

/**
 * Parse structured JSON from AI response, including markdown code blocks.
 * Strict parsing comes first; lenient cleanup only runs when it fails.
 */
export function parseStructuredResponse(
  raw: string,
): Record<string, unknown> | null {
  let jsonStr = raw;
  const codeBlockMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeBlockMatch) {
    jsonStr = codeBlockMatch[1].trim();
  }
  const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  try {
    return JSON.parse(jsonMatch[0]);
  } catch (error) {
    log.debug("Structured response candidate failed to parse", {
      error: extractErrorMessage(error),
    });
  }

  try {
    return JSON.parse(stripJsonExtras(jsonMatch[0]));
  } catch (error) {
    log.debug("Structured response candidate failed to parse", {
      error: extractErrorMessage(error),
    });
    return null;
  }
}
