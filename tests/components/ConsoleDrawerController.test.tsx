import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useConsoleDrawerController } from "../../src/components/ConsoleDrawer/useConsoleDrawerController";
import * as consoleApi from "../../src/api/console";
import { createDeferred } from "./ConsoleDrawer.testUtils";

vi.mock("../../src/api/console", () => ({
  listConsoleTools: vi.fn(),
  listConsoleSessions: vi.fn(),
  listConsoleTurns: vi.fn(),
  deleteConsoleSession: vi.fn(),
  runConsoleTurn: vi.fn(),
  listPromptHistory: vi.fn(),
  clearPromptHistory: vi.fn(),
  updatePromptHistory: vi.fn(),
  deletePromptHistory: vi.fn(),
  replayPromptHistory: vi.fn(),
  getConsoleSetupReason: vi.fn(() => null),
}));

const wallets = [
  { id: "wallet-1", name: "Main Vault", type: "single_sig" },
] as any;

const session = {
  id: "session-1",
  userId: "user-1",
  maxSensitivity: "high",
  createdAt: "2026-04-26T01:00:00.000Z",
  updatedAt: "2026-04-26T01:00:00.000Z",
};

const promptHistory = {
  id: "prompt-1",
  userId: "user-1",
  prompt: "high sensitivity prompt",
  maxSensitivity: "high",
  saved: false,
  replayCount: 1,
  createdAt: "2026-04-26T01:00:00.000Z",
  updatedAt: "2026-04-26T01:00:00.000Z",
};

const turn = {
  id: "turn-1",
  sessionId: "session-1",
  promptHistoryId: "prompt-1",
  state: "completed",
  prompt: "high sensitivity prompt",
  response: "retried",
  maxSensitivity: "high",
  createdAt: "2026-04-26T01:00:00.000Z",
  completedAt: "2026-04-26T01:00:01.000Z",
};

function mockReplayResult() {
  vi.mocked(consoleApi.replayPromptHistory).mockResolvedValue({
    session,
    promptHistory,
    turn,
    toolTraces: [],
  } as any);
}

function makeTurn(sessionId: string) {
  return {
    id: `turn-${sessionId}`,
    sessionId,
    promptHistoryId: `prompt-${sessionId}`,
    state: "completed",
    prompt: `prompt for ${sessionId}`,
    response: `response for ${sessionId}`,
    maxSensitivity: "high",
    createdAt: "2026-04-26T01:00:00.000Z",
    completedAt: "2026-04-26T01:00:01.000Z",
  };
}

function installBaseConsoleMocks() {
  vi.clearAllMocks();
  vi.mocked(consoleApi.listConsoleSessions).mockResolvedValue({
    sessions: [],
  } as any);
  vi.mocked(consoleApi.listPromptHistory).mockResolvedValue({
    prompts: [],
  } as any);
  vi.mocked(consoleApi.listConsoleTools).mockResolvedValue({
    tools: [],
  } as any);
  vi.mocked(consoleApi.listConsoleTurns).mockResolvedValue({
    turns: [],
  } as any);
}

describe("useConsoleDrawerController", () => {
  beforeEach(() => {
    installBaseConsoleMocks();
  });

  it("clears display state without deleting when no Console session is selected", async () => {
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.clearSelectedSession();
    });

    expect(consoleApi.deleteConsoleSession).not.toHaveBeenCalled();
    expect(result.current.selectedSessionId).toBeNull();
    expect(result.current.messages).toEqual([]);
  });

  it("raises access and replays a prompt with the raised sensitivity", async () => {
    mockReplayResult();
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    act(() => {
      result.current.setMaxSensitivity("public");
    });
    expect(result.current.maxSensitivity).toBe("public");

    await act(async () => {
      await result.current.raiseAccessAndReplay("prompt-1");
    });

    expect(result.current.maxSensitivity).toBe("high");
    expect(consoleApi.replayPromptHistory).toHaveBeenCalledWith("prompt-1", {
      clientContext: { mode: "auto", selectedNetwork: "mainnet" },
      maxSensitivity: "high",
      sessionId: undefined,
    });
  });

  it("clamps admin sensitivity for non-admin users", async () => {
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    act(() => {
      result.current.setMaxSensitivity("admin");
    });

    expect(result.current.maxSensitivity).toBe("high");
  });

  it("ignores raise-and-replay when no prompt id is available", async () => {
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.raiseAccessAndReplay(null);
    });

    expect(consoleApi.replayPromptHistory).not.toHaveBeenCalled();
  });

  it("replays high access without escalation for non-admin users", async () => {
    mockReplayResult();
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    act(() => {
      result.current.setMaxSensitivity("high");
    });

    await act(async () => {
      await result.current.raiseAccessAndReplay("prompt-1");
    });

    expect(result.current.maxSensitivity).toBe("high");
    expect(consoleApi.replayPromptHistory).toHaveBeenCalledWith("prompt-1", {
      clientContext: { mode: "auto", selectedNetwork: "mainnet" },
      maxSensitivity: "high",
      sessionId: undefined,
    });
  });

  it("raises high access to admin for admin users", async () => {
    mockReplayResult();
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
        isAdmin: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    act(() => {
      result.current.setMaxSensitivity("high");
    });

    await act(async () => {
      await result.current.raiseAccessAndReplay("prompt-1");
    });

    expect(result.current.maxSensitivity).toBe("admin");
    expect(consoleApi.replayPromptHistory).toHaveBeenCalledWith("prompt-1", {
      clientContext: { mode: "auto", selectedNetwork: "mainnet" },
      maxSensitivity: "admin",
      sessionId: undefined,
    });
  });

  describe("session switch races", () => {
    // Nested function declaration: lizard only splits the describe callback
    // into per-test functions when one is present; keep it.
    function turnFor(sessionId: string) {
      return makeTurn(sessionId);
    }

    it("keeps B's messages when A's load resolves after B was selected", async () => {
      const deferredA = createDeferred<{ turns: unknown[] }>();
      const deferredB = createDeferred<{ turns: unknown[] }>();
      vi.mocked(consoleApi.listConsoleTurns).mockImplementation(
        (sessionId: string) => {
          if (sessionId === "session-a") return deferredA.promise as any;
          if (sessionId === "session-b") return deferredB.promise as any;
          return Promise.resolve({ turns: [] }) as any;
        },
      );

      const { result } = renderHook(() =>
        useConsoleDrawerController({
          isOpen: true,
          wallets,
          selectedNetwork: "mainnet",
        }),
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      let selectA: Promise<void> = Promise.resolve();
      await act(async () => {
        selectA = result.current.selectSession("session-a");
      });

      let selectB: Promise<void> = Promise.resolve();
      await act(async () => {
        selectB = result.current.selectSession("session-b");
      });

      expect(result.current.selectedSessionId).toBe("session-b");

      await act(async () => {
        deferredB.resolve({ turns: [turnFor("session-b")] });
        await selectB;
      });

      expect(
        result.current.messages.map((message) => message.content),
      ).toEqual(["prompt for session-b", "response for session-b"]);

      await act(async () => {
        deferredA.resolve({ turns: [turnFor("session-a")] });
        await selectA;
      });

      expect(result.current.selectedSessionId).toBe("session-b");
      expect(
        result.current.messages.map((message) => message.content),
      ).toEqual(["prompt for session-b", "response for session-b"]);
    });

    it("targets B for sendPrompt after selecting A then B while A is pending", async () => {
      const deferredA = createDeferred<{ turns: unknown[] }>();
      vi.mocked(consoleApi.listConsoleTurns).mockImplementation(
        (sessionId: string) => {
          if (sessionId === "session-a") return deferredA.promise as any;
          return Promise.resolve({ turns: [] }) as any;
        },
      );
      vi.mocked(consoleApi.runConsoleTurn).mockResolvedValue({
        session,
        promptHistory,
        turn,
        toolTraces: [],
      } as any);

      const { result } = renderHook(() =>
        useConsoleDrawerController({
          isOpen: true,
          wallets,
          selectedNetwork: "mainnet",
        }),
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      await act(async () => {
        void result.current.selectSession("session-a");
      });
      await act(async () => {
        void result.current.selectSession("session-b");
      });

      expect(result.current.selectedSessionId).toBe("session-b");

      act(() => {
        result.current.setInput("hello");
      });

      await act(async () => {
        await result.current.sendPrompt();
      });

      expect(consoleApi.runConsoleTurn).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "session-b" }),
      );
    });

    it("ignores an error from a superseded session load", async () => {
      const deferredA = createDeferred<{ turns: unknown[] }>();
      const deferredB = createDeferred<{ turns: unknown[] }>();
      vi.mocked(consoleApi.listConsoleTurns).mockImplementation(
        (sessionId: string) => {
          if (sessionId === "session-a") return deferredA.promise as any;
          if (sessionId === "session-b") return deferredB.promise as any;
          return Promise.resolve({ turns: [] }) as any;
        },
      );

      const { result } = renderHook(() =>
        useConsoleDrawerController({
          isOpen: true,
          wallets,
          selectedNetwork: "mainnet",
        }),
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      let selectA: Promise<void> = Promise.resolve();
      await act(async () => {
        selectA = result.current.selectSession("session-a");
      });

      let selectB: Promise<void> = Promise.resolve();
      await act(async () => {
        selectB = result.current.selectSession("session-b");
      });

      await act(async () => {
        deferredB.resolve({ turns: [turnFor("session-b")] });
        await selectB;
      });

      await act(async () => {
        deferredA.reject(new Error("stale session load failed"));
        await selectA;
      });

      expect(result.current.error).toBeNull();
      expect(result.current.selectedSessionId).toBe("session-b");
      expect(
        result.current.messages.map((message) => message.content),
      ).toEqual(["prompt for session-b", "response for session-b"]);
    });
  });
});

describe("useConsoleDrawerController in-flight turn results after a session switch", () => {
  // See the note in "session switch races": the nested declaration keeps
  // lizard's per-function accounting intact.
  function turnFor(sessionId: string) {
    return makeTurn(sessionId);
  }

  const turnsBySession: Record<string, unknown[]> = {
    "session-1": [],
    "session-a": [],
    "session-b": [turnFor("session-b")],
  };
  const sessionBTranscript = ["prompt for session-b", "response for session-b"];
  const resultForSessionA = () => ({
    session: { ...session, id: "session-a" },
    promptHistory,
    turn: turnFor("session-a"),
    toolTraces: [],
  });

  const renderReadyController = async () => {
    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    return result;
  };

  const contentsOf = (
    result: { current: { messages: Array<{ content: string }> } },
  ) => result.current.messages.map((message) => message.content);

  beforeEach(() => {
    installBaseConsoleMocks();
    vi.mocked(consoleApi.listConsoleTurns).mockImplementation(
      (sessionId: string) =>
        Promise.resolve({ turns: turnsBySession[sessionId] }) as any,
    );
  });

  it("applies sendPrompt result to the same session when no switch occurs", async () => {
    vi.mocked(consoleApi.runConsoleTurn).mockResolvedValue({
      session,
      promptHistory,
      turn,
      toolTraces: [],
    } as any);
    const result = await renderReadyController();

    act(() => {
      result.current.setInput("hello");
    });
    await act(async () => {
      await result.current.sendPrompt();
    });

    expect(result.current.selectedSessionId).toBe("session-1");
    expect(contentsOf(result)).toEqual(["high sensitivity prompt", "retried"]);
  });

  it("keeps B's messages when A's sendPrompt resolves after B was selected", async () => {
    const deferredSend = createDeferred<any>();
    vi.mocked(consoleApi.runConsoleTurn).mockReturnValueOnce(deferredSend.promise);
    const result = await renderReadyController();

    await act(async () => {
      await result.current.selectSession("session-a");
    });
    act(() => {
      result.current.setInput("hello from a");
    });
    let sendA: Promise<void> = Promise.resolve();
    await act(async () => {
      sendA = result.current.sendPrompt();
    });
    await act(async () => {
      await result.current.selectSession("session-b");
    });

    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);

    await act(async () => {
      deferredSend.resolve(resultForSessionA());
      await sendA;
    });

    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);
  });

  it("does not append a failed message into B after A's sendPrompt rejects", async () => {
    const deferredSend = createDeferred<any>();
    vi.mocked(consoleApi.runConsoleTurn).mockReturnValueOnce(deferredSend.promise);
    const result = await renderReadyController();

    await act(async () => {
      await result.current.selectSession("session-a");
    });
    act(() => {
      result.current.setInput("hello from a");
    });
    let sendA: Promise<void> = Promise.resolve();
    await act(async () => {
      sendA = result.current.sendPrompt();
    });
    await act(async () => {
      await result.current.selectSession("session-b");
    });
    await act(async () => {
      deferredSend.reject(new Error("boom"));
      await sendA;
    });

    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);
  });

  it("keeps B's messages when A's replayPrompt resolves after B was selected", async () => {
    const deferredReplay = createDeferred<any>();
    vi.mocked(consoleApi.replayPromptHistory).mockReturnValueOnce(deferredReplay.promise);
    const result = await renderReadyController();

    await act(async () => {
      await result.current.selectSession("session-a");
    });
    let replayA: Promise<void> = Promise.resolve();
    await act(async () => {
      replayA = result.current.replayPrompt("prompt-1");
    });
    await act(async () => {
      await result.current.selectSession("session-b");
    });

    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);

    await act(async () => {
      deferredReplay.resolve(resultForSessionA());
      await replayA;
    });

    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);
  });

  it("ignores stale loadConsoleState results when drawer closes or reloads", async () => {
    const firstSessions = createDeferred<any>();
    const secondSessions = createDeferred<any>();
    vi.mocked(consoleApi.listConsoleSessions)
      .mockReturnValueOnce(firstSessions.promise)
      .mockReturnValueOnce(secondSessions.promise);

    const { result, rerender } = renderHook(
      ({ isOpen }) =>
        useConsoleDrawerController({
          isOpen,
          wallets,
          selectedNetwork: "mainnet",
        }),
      { initialProps: { isOpen: true } },
    );

    // Close and reopen before the first load resolves
    rerender({ isOpen: false });
    rerender({ isOpen: true });

    await act(async () => {
      secondSessions.resolve({ sessions: [{ ...session, id: "session-new" }] });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedSessionId).toBe("session-new");

    // Stale first load resolves later — must not clobber newer sessions
    await act(async () => {
      firstSessions.resolve({ sessions: [{ ...session, id: "session-old" }] });
      await Promise.resolve();
    });
    expect(result.current.selectedSessionId).toBe("session-new");

    // Stale rejected load after closing must not set an error
    const failingLoad = createDeferred<any>();
    vi.mocked(consoleApi.listConsoleSessions).mockReturnValueOnce(failingLoad.promise);
    rerender({ isOpen: false });
    rerender({ isOpen: true });
    rerender({ isOpen: false });
    await act(async () => {
      failingLoad.reject(new Error("stale load failure"));
      await Promise.resolve();
    });
    expect(result.current.error).toBeNull();
  });

  it("invalidates an in-flight unsaved-session turn when startNewSession is clicked and does not clobber input on setup error", async () => {
    const deferredSend = createDeferred<any>();
    vi.mocked(consoleApi.runConsoleTurn).mockReturnValueOnce(deferredSend.promise);
    vi.mocked(consoleApi.getConsoleSetupReason).mockReturnValueOnce("ai_disabled" as any);

    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedSessionId).toBeNull();

    act(() => {
      result.current.setInput("first prompt");
    });
    let sendPromise: Promise<void> = Promise.resolve();
    await act(async () => {
      sendPromise = result.current.sendPrompt();
    });

    // User clicks "New Session" (null -> null) and starts typing a new prompt
    act(() => {
      result.current.startNewSession();
      result.current.setInput("brand new draft");
    });

    await act(async () => {
      deferredSend.reject(new Error("AI disabled"));
      await sendPromise;
    });

    // Stale setup error must NOT overwrite the user's new draft input
    expect(result.current.input).toBe("brand new draft");
  });

  it("ignores overlapping replayPrompt calls while a replay or send is already in flight", async () => {
    const deferredReplay = createDeferred<any>();
    vi.mocked(consoleApi.replayPromptHistory).mockReturnValueOnce(deferredReplay.promise);

    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    let firstReplay: Promise<void> = Promise.resolve();
    await act(async () => {
      firstReplay = result.current.replayPrompt("prompt-1");
    });
    await act(async () => {
      await result.current.replayPrompt("prompt-2");
    });

    expect(consoleApi.replayPromptHistory).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferredReplay.resolve({
        session,
        promptHistory,
        turn,
        toolTraces: [],
      });
      await firstReplay;
    });
  });

  it("ignores stale refreshPrompts results and errors when a newer refresh supersedes it", async () => {
    const firstRefresh = createDeferred<{ prompts: unknown[] }>();
    const secondRefresh = createDeferred<{ prompts: unknown[] }>();
    const thirdRefresh = createDeferred<{ prompts: unknown[] }>();
    const fourthRefresh = createDeferred<{ prompts: unknown[] }>();

    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    vi.mocked(consoleApi.listPromptHistory)
      .mockReturnValueOnce(firstRefresh.promise as any)
      .mockReturnValueOnce(secondRefresh.promise as any)
      .mockReturnValueOnce(thirdRefresh.promise as any)
      .mockReturnValueOnce(fourthRefresh.promise as any);

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.refreshPrompts();
      p2 = result.current.refreshPrompts();
    });

    await act(async () => {
      secondRefresh.resolve({ prompts: [{ ...promptHistory, id: "prompt-fresh" }] });
      await p2;
    });
    expect(result.current.prompts.map((p) => p.id)).toEqual(["prompt-fresh"]);

    // Stale first resolve must not overwrite fresher prompt list
    await act(async () => {
      firstRefresh.resolve({ prompts: [{ ...promptHistory, id: "prompt-stale" }] });
      await p1;
    });
    expect(result.current.prompts.map((p) => p.id)).toEqual(["prompt-fresh"]);

    // Stale rejection after newer refresh must not set error
    let p3!: Promise<void>;
    let p4!: Promise<void>;
    act(() => {
      p3 = result.current.refreshPrompts();
      p4 = result.current.refreshPrompts();
    });
    await act(async () => {
      fourthRefresh.resolve({ prompts: [{ ...promptHistory, id: "prompt-newest" }] });
      await p4;
    });
    await act(async () => {
      thirdRefresh.reject(new Error("stale prompt error"));
      await p3;
    });
    expect(result.current.error).toBeNull();
    expect(result.current.prompts.map((p) => p.id)).toEqual(["prompt-newest"]);
  });

  it("ignores stale loadSessionTurns from an earlier visit to the same session (A -> B -> A)", async () => {
    const firstA = createDeferred<{ turns: unknown[] }>();
    const secondA = createDeferred<{ turns: unknown[] }>();
    const failingFirstA = createDeferred<{ turns: unknown[] }>();
    const freshSecondA = createDeferred<{ turns: unknown[] }>();

    const { result } = renderHook(() =>
      useConsoleDrawerController({
        isOpen: true,
        wallets,
        selectedNetwork: "mainnet",
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    vi.mocked(consoleApi.listConsoleTurns)
      .mockReturnValueOnce(firstA.promise as any)
      .mockResolvedValueOnce({ turns: [makeTurn("session-b")] } as any)
      .mockReturnValueOnce(secondA.promise as any)
      .mockReturnValueOnce(failingFirstA.promise as any)
      .mockResolvedValueOnce({ turns: [makeTurn("session-b")] } as any)
      .mockReturnValueOnce(freshSecondA.promise as any);

    let load1!: Promise<void>;
    let load2!: Promise<void>;
    await act(async () => {
      load1 = result.current.selectSession("session-a");
    });
    await act(async () => {
      await result.current.selectSession("session-b");
    });
    await act(async () => {
      load2 = result.current.selectSession("session-a");
    });

    await act(async () => {
      secondA.resolve({ turns: [{ ...makeTurn("session-a"), response: "fresh-a" }] });
      await load2;
    });
    expect(result.current.messages.map((m) => m.content)).toContain("fresh-a");

    await act(async () => {
      firstA.resolve({ turns: [{ ...makeTurn("session-a"), response: "stale-a" }] });
      await load1;
    });
    expect(result.current.messages.map((m) => m.content)).toContain("fresh-a");
    expect(result.current.messages.map((m) => m.content)).not.toContain("stale-a");

    // Also verify stale rejection from earlier visit to session-a does not surface an error
    let failLoad1!: Promise<void>;
    let okLoad2!: Promise<void>;
    await act(async () => {
      failLoad1 = result.current.selectSession("session-a");
    });
    await act(async () => {
      await result.current.selectSession("session-b");
    });
    await act(async () => {
      okLoad2 = result.current.selectSession("session-a");
    });
    await act(async () => {
      freshSecondA.resolve({ turns: [{ ...makeTurn("session-a"), response: "fresh-a-2" }] });
      await okLoad2;
    });
    await act(async () => {
      failingFirstA.reject(new Error("stale-a-error"));
      await failLoad1;
    });
    expect(result.current.error).toBeNull();
    expect(result.current.messages.map((m) => m.content)).toContain("fresh-a-2");
  });

  it("does not clear or overwrite error for session B when clearSelectedSession for session A settles after switching", async () => {
    const deleteDeferred = createDeferred<void>();
    const deleteFailDeferred = createDeferred<void>();
    vi.mocked(consoleApi.listConsoleSessions).mockResolvedValue({
      sessions: [
        { ...session, id: "session-a" },
        { ...session, id: "session-b" },
      ],
    } as any);
    vi.mocked(consoleApi.deleteConsoleSession)
      .mockReturnValueOnce(deleteDeferred.promise as any)
      .mockReturnValueOnce(deleteFailDeferred.promise as any);

    const result = await renderReadyController();
    await act(async () => {
      await result.current.selectSession("session-a");
    });

    let clearA!: Promise<void>;
    act(() => {
      clearA = result.current.clearSelectedSession();
    });

    // Switch to session B before delete of session A resolves
    await act(async () => {
      await result.current.selectSession("session-b");
    });
    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);

    await act(async () => {
      deleteDeferred.resolve();
      await clearA;
    });

    // Session A removed from list, but session B remains selected with intact transcript
    expect(result.current.sessions.map((s) => s.id)).toEqual(["session-b"]);
    expect(result.current.selectedSessionId).toBe("session-b");
    expect(contentsOf(result)).toEqual(sessionBTranscript);

    // Now start clearing session B, switch to new session before rejection -> error suppressed
    let clearB!: Promise<void>;
    act(() => {
      clearB = result.current.clearSelectedSession();
    });
    act(() => {
      result.current.startNewSession();
    });
    await act(async () => {
      deleteFailDeferred.reject(new Error("stale clear failure"));
      await clearB;
    });
    expect(result.current.error).toBeNull();
  });
});
