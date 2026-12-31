import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as consoleApi from "../../api/console";
import type { Wallet } from "../../api/wallets";
import type { TabNetwork } from "../../app/networks";
import {
  ALL_WALLETS_SCOPE_ID,
  AUTO_CONTEXT_ID,
  appendFailedAssistantMessage,
  appendPendingPrompt,
  appendTurnResult,
  buildConsoleClientContext,
  buildConsoleScope,
  buildWalletSetScopeIds,
  GENERAL_SCOPE_ID,
  getConsoleSetupErrorReason,
  getErrorDetails,
  getErrorMessage,
  mergePromptHistory,
  mergeSession,
  replacePendingPromptWithTurnResult,
  sortSessionsByUpdatedAt,
  turnsToMessages,
} from "./consoleDrawerUtils";
import type { ConsoleDrawerController, ConsoleMessage } from "./types";

interface UseConsoleDrawerControllerOptions {
  isOpen: boolean;
  wallets: Wallet[];
  selectedNetwork: TabNetwork;
  defaultWalletId?: string | null;
  isAdmin?: boolean;
  onTurnComplete?: (result: consoleApi.ConsoleTurnResult) => void;
}

const PROMPT_LIMIT = 24;

function clampConsoleSensitivity(
  value: consoleApi.ConsoleSensitivity,
  isAdmin: boolean,
): consoleApi.ConsoleSensitivity {
  return value === "admin" && !isAdmin ? "high" : value;
}

function getRaisedConsoleSensitivity(
  value: consoleApi.ConsoleSensitivity,
  isAdmin: boolean,
): consoleApi.ConsoleSensitivity {
  if (value === "public" || value === "wallet") return "high";
  if (value === "high" && isAdmin) return "admin";
  return value;
}

function getExpirationDate(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

// Guards against a Console turn (send/replay) landing after the user has
// switched to a different session or started a fresh unsaved session while
// the request was in flight.
function isSessionRequestStale(
  requestSessionId: string | null,
  currentSessionId: string | null,
  requestEpoch: number,
  currentEpoch: number,
): boolean {
  return currentEpoch !== requestEpoch || currentSessionId !== requestSessionId;
}

export function useConsoleDrawerController({
  isOpen,
  wallets,
  selectedNetwork,
  defaultWalletId,
  isAdmin = false,
  onTurnComplete,
}: UseConsoleDrawerControllerOptions): ConsoleDrawerController {
  const [sessions, setSessions] = useState<consoleApi.ConsoleSession[]>([]);
  const [tools, setTools] = useState<consoleApi.ConsoleTool[]>([]);
  const [prompts, setPrompts] = useState<consoleApi.ConsolePromptHistory[]>([]);
  const [messages, setMessages] = useState<ConsoleMessage[]>([]);
  const [selectedSessionId, setSelectedSessionIdState] = useState<
    string | null
  >(null);
  const [selectedWalletId, setSelectedWalletId] = useState(AUTO_CONTEXT_ID);
  const [maxSensitivity, setMaxSensitivityState] =
    useState<consoleApi.ConsoleSensitivity>("wallet");
  const [input, setInput] = useState("");
  const [promptSearch, setPromptSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [replayingPromptId, setReplayingPromptId] = useState<string | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [setupReason, setSetupReason] =
    useState<consoleApi.ConsoleSetupReason | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const loadGenerationRef = useRef(0);
  const promptRefreshGenerationRef = useRef(0);
  const turnsGenerationRef = useRef(0);
  const sessionEpochRef = useRef(0);
  const turnInFlightRef = useRef(false);
  const pendingMessageCounterRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const scope = useMemo(
    () => buildConsoleScope(selectedWalletId, wallets),
    [selectedWalletId, wallets],
  );
  const clientContext = useMemo(
    () =>
      buildConsoleClientContext(
        selectedWalletId,
        selectedNetwork,
        defaultWalletId,
      ),
    [defaultWalletId, selectedNetwork, selectedWalletId],
  );

  const setMaxSensitivity = useCallback(
    (value: consoleApi.ConsoleSensitivity) => {
      setMaxSensitivityState(clampConsoleSensitivity(value, isAdmin));
    },
    [isAdmin],
  );

  const setSelectedSessionId = useCallback((sessionId: string | null) => {
    selectedSessionIdRef.current = sessionId;
    setSelectedSessionIdState(sessionId);
  }, []);

  const handleConsoleError = useCallback(
    (caught: unknown, fallback: string) => {
      const reason = getConsoleSetupErrorReason(caught);
      if (reason) {
        setSetupReason(reason);
        setError(null);
        return;
      }
      setError(getErrorMessage(caught, fallback));
    },
    [],
  );

  const refreshPrompts = useCallback(async () => {
    const generation = ++promptRefreshGenerationRef.current;
    try {
      const result = await consoleApi.listPromptHistory({
        limit: PROMPT_LIMIT,
        search: promptSearch.trim() || undefined,
      });
      if (promptRefreshGenerationRef.current !== generation) return;
      setPrompts(result.prompts);
      setSetupReason(null);
    } catch (caught) {
      if (promptRefreshGenerationRef.current !== generation) return;
      handleConsoleError(caught, "Failed to load prompt history");
    }
  }, [handleConsoleError, promptSearch]);

  const loadSessionTurns = useCallback(
    async (sessionId: string) => {
      const generation = ++turnsGenerationRef.current;
      try {
        const result = await consoleApi.listConsoleTurns(sessionId);
        if (
          turnsGenerationRef.current !== generation ||
          selectedSessionIdRef.current !== sessionId
        ) {
          return;
        }
        setMessages(turnsToMessages(result.turns));
        setSetupReason(null);
      } catch (caught) {
        if (
          turnsGenerationRef.current !== generation ||
          selectedSessionIdRef.current !== sessionId
        ) {
          return;
        }
        handleConsoleError(caught, "Failed to load Console session");
      }
    },
    [handleConsoleError],
  );

  const loadConsoleState = useCallback(async () => {
    const loadGeneration = ++loadGenerationRef.current;
    const isCurrentLoad = () => loadGenerationRef.current === loadGeneration;

    setLoading(true);
    setError(null);
    try {
      const [sessionResult, promptResult, toolResult] = await Promise.all([
        consoleApi.listConsoleSessions(),
        consoleApi.listPromptHistory({ limit: PROMPT_LIMIT }),
        consoleApi.listConsoleTools(),
      ]);
      if (!isCurrentLoad()) return;

      const orderedSessions = sortSessionsByUpdatedAt(sessionResult.sessions);
      const preferredSessionId = selectedSessionIdRef.current;
      const nextSessionId = orderedSessions.some(
        (session) => session.id === preferredSessionId,
      )
        ? preferredSessionId
        : (orderedSessions[0]?.id ?? null);

      setSessions(orderedSessions);
      setPrompts(promptResult.prompts);
      setTools(toolResult.tools);
      setSelectedSessionId(nextSessionId);
      setSetupReason(null);

      if (nextSessionId) {
        await loadSessionTurns(nextSessionId);
      } else {
        setMessages([]);
      }
    } catch (caught) {
      if (!isCurrentLoad()) return;
      handleConsoleError(caught, "Failed to load Sanctuary Console");
    } finally {
      if (isCurrentLoad()) {
        setLoading(false);
      }
    }
  }, [handleConsoleError, loadSessionTurns, setSelectedSessionId]);

  useEffect(() => {
    if (!isOpen) return;
    void loadConsoleState();
    return () => {
      loadGenerationRef.current += 1;
      promptRefreshGenerationRef.current += 1;
      turnsGenerationRef.current += 1;
    };
  }, [isOpen, loadConsoleState]);

  useEffect(() => {
    setMaxSensitivityState((current) =>
      clampConsoleSensitivity(current, isAdmin),
    );
  }, [isAdmin]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({
      behavior: "smooth",
      block: "end",
    });
  }, [messages, sending]);

  useEffect(() => {
    if (
      selectedWalletId === AUTO_CONTEXT_ID ||
      selectedWalletId === GENERAL_SCOPE_ID
    ) {
      return;
    }
    if (
      selectedWalletId === ALL_WALLETS_SCOPE_ID &&
      buildWalletSetScopeIds(wallets).length > 0
    ) {
      return;
    }
    if (wallets.some((wallet) => wallet.id === selectedWalletId)) return;
    setSelectedWalletId(AUTO_CONTEXT_ID);
  }, [selectedWalletId, wallets]);

  const startNewSession = useCallback(() => {
    sessionEpochRef.current += 1;
    setSelectedSessionId(null);
    setMessages([]);
    setError(null);
    inputRef.current?.focus();
  }, [setSelectedSessionId]);

  const clearDisplay = useCallback(() => {
    setMessages([]);
    setError(null);
    inputRef.current?.focus();
  }, []);

  const clearSelectedSession = useCallback(async () => {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) {
      sessionEpochRef.current += 1;
      clearDisplay();
      return;
    }

    setError(null);
    try {
      await consoleApi.deleteConsoleSession(sessionId);
      setSessions((current) =>
        current.filter((session) => session.id !== sessionId),
      );
      if (selectedSessionIdRef.current !== sessionId) return;
      sessionEpochRef.current += 1;
      setSelectedSessionId(null);
      setMessages([]);
      setSetupReason(null);
      inputRef.current?.focus();
    } catch (caught) {
      if (selectedSessionIdRef.current !== sessionId) return;
      handleConsoleError(caught, "Console session clear failed");
    }
  }, [clearDisplay, handleConsoleError, setSelectedSessionId]);

  const clearPromptHistory = useCallback(async () => {
    setError(null);
    try {
      await consoleApi.clearPromptHistory();
      setPrompts([]);
      setSetupReason(null);
    } catch (caught) {
      handleConsoleError(caught, "Prompt history clear failed");
    }
  }, [handleConsoleError]);

  const selectSession = useCallback(
    async (sessionId: string | null) => {
      if (!sessionId) {
        startNewSession();
        return;
      }

      sessionEpochRef.current += 1;
      setSelectedSessionId(sessionId);
      setMessages([]);
      await loadSessionTurns(sessionId);
    },
    [loadSessionTurns, setSelectedSessionId, startNewSession],
  );

  const sendPrompt = useCallback(async () => {
    const prompt = input.trim();
    if (!prompt || turnInFlightRef.current) return;

    turnInFlightRef.current = true;
    pendingMessageCounterRef.current += 1;
    const pendingPromptId = `pending:${pendingMessageCounterRef.current}`;
    const requestSessionId = selectedSessionId ?? null;
    const requestEpoch = sessionEpochRef.current;

    setInput("");
    setSending(true);
    setError(null);
    setMessages((current) =>
      appendPendingPrompt(current, {
        id: pendingPromptId,
        prompt,
        createdAt: new Date().toISOString(),
      }),
    );

    try {
      const result = await consoleApi.runConsoleTurn({
        sessionId: selectedSessionId ?? undefined,
        prompt,
        maxSensitivity,
        ...(clientContext ? { clientContext } : { scope }),
      });
      setSessions((current) => mergeSession(current, result.session));
      setPrompts((current) =>
        mergePromptHistory(current, result.promptHistory),
      );
      if (
        !isSessionRequestStale(
          requestSessionId,
          selectedSessionIdRef.current,
          requestEpoch,
          sessionEpochRef.current,
        )
      ) {
        setSelectedSessionId(result.session.id);
        setMessages((current) =>
          replacePendingPromptWithTurnResult(current, pendingPromptId, result),
        );
        setSetupReason(null);
        if (isOpenRef.current) {
          onTurnComplete?.(result);
        }
      }
    } catch (caught) {
      const stale = isSessionRequestStale(
        requestSessionId,
        selectedSessionIdRef.current,
        requestEpoch,
        sessionEpochRef.current,
      );
      const setupErrorReason = getConsoleSetupErrorReason(caught);
      if (setupErrorReason) {
        if (!stale) {
          setInput(prompt);
        }
        handleConsoleError(caught, "Console turn failed");
      } else if (!stale) {
        setMessages((current) =>
          appendFailedAssistantMessage(current, {
            id: `${pendingPromptId}:failed`,
            content: getErrorMessage(caught, "Console turn failed"),
            createdAt: new Date().toISOString(),
            details: getErrorDetails(caught),
          }),
        );
      }
    } finally {
      turnInFlightRef.current = false;
      setSending(false);
    }
  }, [
    handleConsoleError,
    input,
    clientContext,
    maxSensitivity,
    onTurnComplete,
    scope,
    selectedSessionId,
    setSelectedSessionId,
  ]);

  const replayPromptWithSensitivity = useCallback(
    async (
      promptId: string,
      replaySensitivity: consoleApi.ConsoleSensitivity,
    ) => {
      if (turnInFlightRef.current) return;
      turnInFlightRef.current = true;
      const requestSessionId = selectedSessionId ?? null;
      const requestEpoch = sessionEpochRef.current;
      setReplayingPromptId(promptId);
      setError(null);
      try {
        const result = await consoleApi.replayPromptHistory(promptId, {
          sessionId: selectedSessionId ?? undefined,
          maxSensitivity: replaySensitivity,
          ...(clientContext ? { clientContext } : { scope }),
        });
        setSessions((current) => mergeSession(current, result.session));
        setPrompts((current) =>
          mergePromptHistory(current, result.promptHistory),
        );
        if (
          !isSessionRequestStale(
            requestSessionId,
            selectedSessionIdRef.current,
            requestEpoch,
            sessionEpochRef.current,
          )
        ) {
          setSelectedSessionId(result.session.id);
          setMessages((current) => appendTurnResult(current, result));
          setSetupReason(null);
          if (isOpenRef.current) {
            onTurnComplete?.(result);
          }
        }
      } catch (caught) {
        handleConsoleError(caught, "Prompt replay failed");
      } finally {
        turnInFlightRef.current = false;
        setReplayingPromptId(null);
      }
    },
    [
      handleConsoleError,
      clientContext,
      onTurnComplete,
      scope,
      selectedSessionId,
      setSelectedSessionId,
    ],
  );

  const replayPrompt = useCallback(
    async (promptId: string) => {
      await replayPromptWithSensitivity(promptId, maxSensitivity);
    },
    [maxSensitivity, replayPromptWithSensitivity],
  );

  const raiseAccessAndReplay = useCallback(
    async (promptId?: string | null) => {
      if (!promptId) return;
      const nextSensitivity = getRaisedConsoleSensitivity(
        maxSensitivity,
        isAdmin,
      );
      setMaxSensitivityState(nextSensitivity);
      await replayPromptWithSensitivity(promptId, nextSensitivity);
    },
    [isAdmin, maxSensitivity, replayPromptWithSensitivity],
  );

  const deletePrompt = useCallback(
    async (promptId: string) => {
      setError(null);
      try {
        await consoleApi.deletePromptHistory(promptId);
        setPrompts((current) =>
          current.filter((prompt) => prompt.id !== promptId),
        );
        setSetupReason(null);
      } catch (caught) {
        handleConsoleError(caught, "Prompt delete failed");
      }
    },
    [handleConsoleError],
  );

  const togglePromptSaved = useCallback(
    async (prompt: consoleApi.ConsolePromptHistory) => {
      setError(null);
      try {
        const result = await consoleApi.updatePromptHistory(prompt.id, {
          saved: !prompt.saved,
        });
        setPrompts((current) => mergePromptHistory(current, result.prompt));
        setSetupReason(null);
      } catch (caught) {
        handleConsoleError(caught, "Prompt update failed");
      }
    },
    [handleConsoleError],
  );

  const setPromptExpiration = useCallback(
    async (prompt: consoleApi.ConsolePromptHistory, days: number | null) => {
      setError(null);
      try {
        const result = await consoleApi.updatePromptHistory(prompt.id, {
          expiresAt: days === null ? null : getExpirationDate(days),
        });
        setPrompts((current) => mergePromptHistory(current, result.prompt));
        setSetupReason(null);
      } catch (caught) {
        handleConsoleError(caught, "Prompt expiration update failed");
      }
    },
    [handleConsoleError],
  );

  return {
    sessions,
    tools,
    prompts,
    messages,
    selectedSessionId,
    selectedWalletId,
    maxSensitivity,
    input,
    promptSearch,
    loading,
    sending,
    replayingPromptId,
    error,
    setupNeeded: setupReason !== null,
    setupReason,
    inputRef,
    messagesEndRef,
    scope,
    setInput,
    setPromptSearch,
    setSelectedWalletId,
    setSelectedSessionId,
    setMaxSensitivity,
    selectSession,
    startNewSession,
    clearDisplay,
    clearSelectedSession,
    clearPromptHistory,
    sendPrompt,
    replayPrompt,
    raiseAccessAndReplay,
    deletePrompt,
    togglePromptSaved,
    setPromptExpiration,
    refreshPrompts,
  };
}
