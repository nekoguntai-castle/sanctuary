import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Brain,
  Eraser,
  Pin,
  PinOff,
  Plus,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { networkConfigs } from "../../app/networks";
import {
  extractConsoleTransactionFilter,
  extractConsoleTransactionQuery,
  walletIdFromWalletRoute,
} from "../../app/consoleTransactionNavigation";
import type {
  ConsoleSensitivity,
  ConsoleTurnResult,
} from "../../api/console";
import { ConsoleComposer } from "./ConsoleComposer";
import { ConsoleMessageList } from "./ConsoleMessageList";
import { ConsolePromptHistory } from "./ConsolePromptHistory";
import { ConsoleScopeSelector } from "./ConsoleScopeSelector";
import { ConsoleSetupState } from "./ConsoleSetupState";
import { useConsoleDrawerController } from "./useConsoleDrawerController";
import type { ConsoleDrawerProps } from "./types";

const NEW_SESSION_VALUE = "new-session";
const ACCESS_OPTIONS: ConsoleSensitivity[] = ["public", "wallet", "high"];
const ADMIN_ACCESS_OPTIONS: ConsoleSensitivity[] = [
  "public",
  "wallet",
  "high",
  "admin",
];
const ACCESS_LABELS: Record<ConsoleSensitivity, string> = {
  public: "Public",
  wallet: "Wallet",
  high: "High",
  admin: "Admin",
};

const DrawerHeader: React.FC<{
  toolCount: number;
  isPinned: boolean;
  canClearDisplay: boolean;
  onClearDisplay: () => void;
  onNewSession: () => void;
  onTogglePinned: () => void;
  onClose: () => void;
}> = ({
  toolCount,
  isPinned,
  canClearDisplay,
  onClearDisplay,
  onNewSession,
  onTogglePinned,
  onClose,
}) => (
  <header className="flex items-center justify-between border-b border-sanctuary-200 px-4 py-3 dark:border-sanctuary-800">
    <div className="flex min-w-0 items-center gap-3">
      <span className="inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg surface-secondary text-primary-600 dark:text-primary-400">
        <Brain className="h-5 w-5" />
      </span>
      <div className="min-w-0">
        <h2 className="truncate text-sm font-semibold text-sanctuary-900 dark:text-sanctuary-100">
          Sanctuary Console
        </h2>
        <p className="mt-0.5 flex items-center gap-1 text-[11px] text-sanctuary-500 dark:text-sanctuary-400">
          <Wrench className="h-3 w-3" />
          {toolCount} tools
        </p>
      </div>
    </div>
    <div className="flex items-center gap-1">
      <button
        type="button"
        title="Clear Console display"
        aria-label="Clear Console display"
        disabled={!canClearDisplay}
        onClick={onClearDisplay}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-sanctuary-500 hover:bg-sanctuary-100 hover:text-sanctuary-800 dark:text-sanctuary-400 dark:hover:bg-sanctuary-800 dark:hover:text-sanctuary-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary-500"
      >
        <Eraser className="h-4 w-4" />
      </button>
      <button
        type="button"
        title={isPinned ? "Unpin Console" : "Pin Console open"}
        aria-label={isPinned ? "Unpin Console" : "Pin Console open"}
        aria-pressed={isPinned}
        onClick={onTogglePinned}
        className={`inline-flex h-8 w-8 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:ring-primary-500 ${
          isPinned
            ? "bg-primary-50 text-primary-700 hover:bg-primary-100 dark:bg-primary-950 dark:text-primary-200 dark:hover:bg-primary-900"
            : "text-sanctuary-500 hover:bg-sanctuary-100 hover:text-sanctuary-800 dark:text-sanctuary-400 dark:hover:bg-sanctuary-800 dark:hover:text-sanctuary-100"
        }`}
      >
        {isPinned ? (
          <PinOff className="h-4 w-4" />
        ) : (
          <Pin className="h-4 w-4" />
        )}
      </button>
      <button
        type="button"
        title="New Console session"
        aria-label="New Console session"
        onClick={onNewSession}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-sanctuary-500 hover:bg-sanctuary-100 hover:text-sanctuary-800 dark:text-sanctuary-400 dark:hover:bg-sanctuary-800 dark:hover:text-sanctuary-100 focus-visible:ring-2 focus-visible:ring-primary-500"
      >
        <Plus className="h-4 w-4" />
      </button>
      <button
        type="button"
        title="Close Console"
        aria-label="Close Console"
        onClick={onClose}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-sanctuary-500 hover:bg-sanctuary-100 hover:text-sanctuary-800 dark:text-sanctuary-400 dark:hover:bg-sanctuary-800 dark:hover:text-sanctuary-100 focus-visible:ring-2 focus-visible:ring-primary-500"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  </header>
);

const ConsoleAccessSelector: React.FC<{
  value: ConsoleSensitivity;
  isAdmin: boolean;
  onChange: (value: ConsoleSensitivity) => void;
}> = ({ value, isAdmin, onChange }) => {
  const options = isAdmin ? ADMIN_ACCESS_OPTIONS : ACCESS_OPTIONS;

  return (
    <select
      aria-label="Console access level"
      value={value}
      onChange={(event) => onChange(event.target.value as ConsoleSensitivity)}
      className="w-24 flex-shrink-0 rounded-md border border-sanctuary-200 bg-transparent px-2 py-1 text-xs text-sanctuary-800 focus:outline-none focus:ring-2 focus:ring-primary-500 dark:border-sanctuary-700 dark:text-sanctuary-100"
    >
      {options.map((option) => (
        <option key={option} value={option}>
          {ACCESS_LABELS[option]}
        </option>
      ))}
    </select>
  );
};

export const ConsoleDrawer: React.FC<ConsoleDrawerProps> = ({
  isOpen,
  onClose,
  wallets,
  selectedNetwork,
  isAdmin = false,
}) => {
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const [isPinned, setIsPinned] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const walletIds = useMemo(
    () => new Set(wallets.map((wallet) => wallet.id)),
    [wallets],
  );

  const closeDrawer = useCallback(() => {
    onClose();
    const schedule =
      window.requestAnimationFrame?.bind(window) ??
      ((callback: FrameRequestCallback) =>
        window.setTimeout(() => callback(performance.now()), 0));
    schedule(() => restoreFocusRef.current?.focus?.());
  }, [onClose]);

  const defaultWalletId = useMemo(
    () => walletIdFromWalletRoute(location.pathname, walletIds),
    [location.pathname, walletIds],
  );

  const handleTurnComplete = useCallback(
    (result: ConsoleTurnResult) => {
      const query = extractConsoleTransactionQuery(result, walletIds);
      if (!query) return;

      const filter = extractConsoleTransactionFilter(result, walletIds);
      if (filter) {
        navigate(`/wallets/${encodeURIComponent(filter.walletId)}`, {
          state: {
            activeTab: "tx",
            consoleTransactionFilter: filter,
          },
        });
      } else {
        const search = new URLSearchParams({ query: JSON.stringify(query) }).toString();
        navigate(`/console/results?${search}`, {
          state: {
            consoleTransactionQuery: query,
          },
        });
      }

      if (!isPinned) {
        closeDrawer();
      }
    },
    [closeDrawer, isPinned, navigate, walletIds],
  );

  const controller = useConsoleDrawerController({
    isOpen,
    wallets,
    selectedNetwork,
    defaultWalletId,
    isAdmin,
    onTurnComplete: handleTurnComplete,
  });

  const clearSelectedSession = useCallback(() => {
    if (
      window.confirm(
        "Clear the selected Console session? Prompt history is not removed.",
      )
    ) {
      void controller.clearSelectedSession();
    }
  }, [controller.clearSelectedSession]);

  useEffect(() => {
    if (!isOpen) return;

    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isPinned) return;
      event.preventDefault();
      closeDrawer();
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [closeDrawer, isOpen, isPinned]);

  if (!isOpen) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-end ${
        isPinned ? "pointer-events-none" : ""
      }`}
      role="presentation"
    >
      {isPinned ? null : (
        <button
          type="button"
          aria-label="Close Console backdrop"
          className="absolute inset-0 bg-transparent"
          onClick={closeDrawer}
        />
      )}
      <aside
        role="dialog"
        aria-modal={!isPinned}
        aria-label="Sanctuary Console"
        className="surface-flyout pointer-events-auto relative flex h-full w-full flex-col border-l border-sanctuary-200 shadow-2xl dark:border-sanctuary-800 sm:max-w-[500px]"
      >
        <DrawerHeader
          toolCount={controller.tools.length}
          isPinned={isPinned}
          canClearDisplay={
            controller.messages.length > 0 && !controller.sending
          }
          onClearDisplay={controller.clearDisplay}
          onNewSession={controller.startNewSession}
          onTogglePinned={() => setIsPinned((current) => !current)}
          onClose={closeDrawer}
        />

        <div className="flex items-center gap-2 border-b border-sanctuary-200 px-4 py-3 dark:border-sanctuary-800">
          <span
            className="inline-flex items-center gap-1.5 rounded-md border border-sanctuary-200 px-2 py-1 text-xs font-medium text-sanctuary-600 dark:border-sanctuary-700 dark:text-sanctuary-300"
            title={`Console network: ${networkConfigs[selectedNetwork].label}`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${networkConfigs[selectedNetwork].dotColor}`}
            />
            {networkConfigs[selectedNetwork].label}
          </span>
          <ConsoleScopeSelector
            wallets={wallets}
            selectedWalletId={controller.selectedWalletId}
            onChange={controller.setSelectedWalletId}
          />
          <ConsoleAccessSelector
            value={controller.maxSensitivity}
            isAdmin={isAdmin}
            onChange={controller.setMaxSensitivity}
          />
          <select
            aria-label="Console session"
            value={controller.selectedSessionId ?? NEW_SESSION_VALUE}
            onChange={(event) => {
              const sessionId =
                event.target.value === NEW_SESSION_VALUE
                  ? null
                  : event.target.value;
              void controller.selectSession(sessionId);
            }}
            className="min-w-0 flex-1 rounded-md border border-sanctuary-200 bg-transparent px-2 py-1 text-xs text-sanctuary-800 focus:outline-none focus:ring-2 focus:ring-primary-500 dark:border-sanctuary-700 dark:text-sanctuary-100"
          >
            <option value={NEW_SESSION_VALUE}>New session</option>
            {controller.sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || `Session ${session.id.slice(0, 8)}`}
              </option>
            ))}
          </select>
          <button
            type="button"
            title="Clear selected Console session"
            aria-label="Clear selected Console session"
            disabled={!controller.selectedSessionId || controller.sending}
            onClick={clearSelectedSession}
            className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md text-sanctuary-500 hover:bg-red-50 hover:text-red-600 dark:text-sanctuary-400 dark:hover:bg-red-900/20 dark:hover:text-red-400 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary-500"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>

        {controller.error ? (
          <div className="border-b border-warning-200 bg-warning-50 px-4 py-2 text-xs text-warning-800 dark:border-warning-900 dark:bg-warning-950 dark:text-warning-200">
            {controller.error}
          </div>
        ) : null}

        {controller.setupNeeded ? (
          <ConsoleSetupState
            isAdmin={isAdmin}
            reason={controller.setupReason}
            onClose={closeDrawer}
          />
        ) : (
          <>
            <ConsoleMessageList
              messages={controller.messages}
              loading={controller.loading}
              sending={controller.sending}
              messagesEndRef={controller.messagesEndRef}
              onRaiseAccess={controller.raiseAccessAndReplay}
            />
            <ConsolePromptHistory
              prompts={controller.prompts}
              search={controller.promptSearch}
              replayingPromptId={controller.replayingPromptId}
              onSearchChange={controller.setPromptSearch}
              onRefresh={controller.refreshPrompts}
              onClearHistory={controller.clearPromptHistory}
              onReplay={controller.replayPrompt}
              onDelete={controller.deletePrompt}
              onToggleSaved={controller.togglePromptSaved}
              onSetExpiration={controller.setPromptExpiration}
            />
            <ConsoleComposer
              input={controller.input}
              sending={controller.sending}
              inputRef={controller.inputRef}
              onInputChange={controller.setInput}
              onSend={controller.sendPrompt}
            />
          </>
        )}
      </aside>
    </div>
  );
};
