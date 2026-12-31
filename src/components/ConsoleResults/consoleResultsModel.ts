import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { useWallets } from "../../hooks/queries/useWallets";
import { usePriceFreeFormatter } from "../../contexts/CurrencyContext";
import { getTransactions } from "../../api/transactions";
import {
  parseConsoleTransactionQueryState,
  type AppliedConsoleTransactionFilter,
  type AppliedConsoleTransactionQuery,
} from "../../app/consoleTransactionNavigation";
import { formatApiTransaction } from "../WalletDetail/mappers";
import type { Transaction, Wallet } from "../../types";
import { safeJsonParse } from "../../utils/safeJson";
import {
  dedupeConsoleTransactions,
  getConsoleTransactionParams,
  selectConsoleWalletTransactions,
  sortConsoleTransactions,
  summarizeConsoleTransactionFilters,
} from "./transactionResults";

export interface ConsoleResultsRouteState {
  consoleTransactionQuery?: unknown;
}

export interface LoadedConsoleTransactions {
  transactions: Transaction[];
  failedWalletIds: string[];
  /** Wallets that may hold more matching transactions than are shown. */
  truncatedWalletIds: string[];
}

export interface ConsoleResultsViewModel {
  rawConsoleQuery: unknown;
  parsedQuery: AppliedConsoleTransactionQuery | null;
  walletsLoading: boolean;
  loadingResults: boolean;
  isError: boolean;
  result?: LoadedConsoleTransactions;
  transactions: Transaction[];
  summary: string[];
  wallets: Wallet[];
  onWalletClick: (walletId: string) => void;
  onTransactionClick: (transaction: Transaction) => void;
}

const EMPTY_TRANSACTIONS: Transaction[] = [];

function parseConsoleQueryFromSearch(search: string): unknown {
  const encoded = new URLSearchParams(search).get("query");
  if (!encoded) return undefined;
  const parsed = safeJsonParse(encoded);
  return parsed.success ? parsed.data : undefined;
}

export function useConsoleResultsViewModel(): ConsoleResultsViewModel {
  const location = useLocation();
  const navigate = useNavigate();
  const { format } = usePriceFreeFormatter();
  const { data: wallets = [], isLoading: walletsLoading } = useWallets();
  const routeState = location.state as ConsoleResultsRouteState | null;
  const rawConsoleQuery =
    routeState?.consoleTransactionQuery ?? parseConsoleQueryFromSearch(location.search);

  const walletIds = useMemo(
    () => new Set(wallets.map((wallet) => wallet.id)),
    [wallets],
  );
  const parsedQuery = useMemo(
    () =>
      walletsLoading
        ? parseConsoleTransactionQueryState(rawConsoleQuery)
        : parseConsoleTransactionQueryState(rawConsoleQuery, walletIds),
    [rawConsoleQuery, walletIds, walletsLoading],
  );

  const transactionQuery = useQuery({
    queryKey: ["console-results", "transactions", parsedQuery?.walletFilters],
    queryFn: () => loadConsoleTransactions(parsedQuery!),
    enabled: Boolean(parsedQuery && !walletsLoading),
  });
  const result = transactionQuery.data;
  const transactions = result?.transactions ?? EMPTY_TRANSACTIONS;
  const loadingResults = walletsLoading || transactionQuery.isLoading;
  const summary = parsedQuery
    ? summarizeConsoleTransactionFilters(parsedQuery.walletFilters, format)
    : [];
  const onWalletClick = useCallback(
    (walletId: string) => navigate(`/wallets/${walletId}`),
    [navigate],
  );
  const onTransactionClick = useCallback(
    (transaction: Transaction) =>
      navigate(`/wallets/${transaction.walletId}?tx=${encodeURIComponent(transaction.txid)}`, {
        state: { activeTab: "tx" },
      }),
    [navigate],
  );

  return {
    rawConsoleQuery,
    parsedQuery,
    walletsLoading,
    loadingResults,
    isError: transactionQuery.isError,
    result,
    transactions,
    summary,
    wallets,
    onWalletClick,
    onTransactionClick,
  };
}

async function loadConsoleTransactions(
  query: AppliedConsoleTransactionQuery,
): Promise<LoadedConsoleTransactions> {
  const settled = await Promise.allSettled(
    query.walletFilters.map(loadWalletTransactions),
  );
  const transactions = settled.flatMap((result) =>
    result.status === "fulfilled" ? result.value.transactions : [],
  );
  const truncatedWalletIds = settled.flatMap((result) =>
    result.status === "fulfilled" && result.value.truncated
      ? [result.value.walletId]
      : [],
  );
  const failedWalletIds = settled.flatMap((result, index) =>
    result.status === "rejected" ? [query.walletFilters[index]!.walletId] : [],
  );

  if (transactions.length === 0 && failedWalletIds.length === settled.length) {
    throw new Error("Failed to load transaction results");
  }

  return {
    transactions: sortConsoleTransactions(
      dedupeConsoleTransactions(transactions),
    ),
    failedWalletIds,
    truncatedWalletIds,
  };
}

async function loadWalletTransactions(
  filter: AppliedConsoleTransactionFilter,
): Promise<{ walletId: string; transactions: Transaction[]; truncated: boolean }> {
  const fetched = await getTransactions(
    filter.walletId,
    getConsoleTransactionParams(filter),
  );

  return {
    walletId: filter.walletId,
    ...selectConsoleWalletTransactions(
      filter,
      fetched.map((transaction) =>
        formatApiTransaction(transaction, filter.walletId),
      ),
    ),
  };
}
