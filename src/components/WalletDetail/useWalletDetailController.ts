import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAppNotifications } from '../../contexts/AppNotificationContext';
import { useActiveNetwork } from '../../contexts/ActiveNetworkContext';
import { useUser } from '../../contexts/UserContext';
import { useBitcoinStatus } from '../../hooks/queries/useBitcoin';
import { useInvalidateWalletLabels, useWalletLabels } from '../../hooks/queries/useWalletLabels';
import { useWalletSyncLifecycleClock } from '../../hooks/useWalletSyncLifecycleClock';
import { useAIStatus } from '../../hooks/useAIStatus';
import { useErrorHandler } from '../../hooks/useErrorHandler';
import { useWalletLogs } from '../../hooks/websocket';
import {
  consoleFilterAsAiQuery,
  parseConsoleTransactionFilterState,
} from '../../app/consoleTransactionNavigation';
import { toTabNetwork } from '../../app/networks';
import { useAddressLabels } from './hooks/useAddressLabels';
import { useAITransactionFilter } from './hooks/useAITransactionFilter';
import { useTransactionFilters } from './hooks/useTransactionFilters';
import { useUtxoActions } from './hooks/useUtxoActions';
import { useWalletAgentLinks } from './hooks/useWalletAgentLinks';
import { useWalletData } from './hooks/useWalletData';
import { useWalletDetailAddressActions } from './hooks/useWalletDetailAddressActions';
import { useWalletDetailModalState } from './hooks/useWalletDetailModalState';
import { useWalletDetailTabs } from './hooks/useWalletDetailTabs';
import { useWalletDraftNotifications } from './hooks/useWalletDraftNotifications';
import { useWalletMutations } from './hooks/useWalletMutations';
import { useWalletSharing } from './hooks/useWalletSharing';
import { useWalletTransferCompletion } from './hooks/useWalletTransferCompletion';
import { useWalletSync } from './hooks/useWalletSync';
import { useWalletWebSocket } from './hooks/useWalletWebSocket';
import {
  classifyWalletSyncLifecycle,
  deriveWalletSyncControls,
  projectAcceptedWalletSyncIntent,
} from '../../utils/walletSyncLifecycle';
import type { AccessSubTab, AddressSubTab, SettingsSubTab } from './types';

interface WalletDetailLocationState {
  activeTab?: unknown;
  highlightTxId?: string;
  consoleTransactionFilter?: unknown;
}

export const useWalletDetailController = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useUser();
  const { handleError } = useErrorHandler();
  const { addNotification: addAppNotification, removeNotificationsByType } = useAppNotifications();
  const { selectedNetwork, setSelectedNetwork } = useActiveNetwork();
  const ownershipKey = `${id ?? ''}:${user?.id ?? ''}:${selectedNetwork}`;
  const locationState = location.state as WalletDetailLocationState | null;
  const highlightTxId = locationState?.highlightTxId;
  const alignedWalletIdRef = useRef<string | null>(null);
  const appliedConsoleFilterRef = useRef<string | null>(null);
  const consoleTransactionFilter = useMemo(
    () =>
      parseConsoleTransactionFilterState(
        locationState?.consoleTransactionFilter
      ),
    [locationState?.consoleTransactionFilter]
  );
  const { data: bitcoinStatusRaw, isPlaceholderData: statusIsPlaceholder } =
    useBitcoinStatus(selectedNetwork);
  // keepPreviousData can hand back the previous network's status while the new
  // one loads. Confirmation thresholds differ per network, so using them would
  // mark transactions confirmed against another chain's rules.
  const bitcoinStatus =
    statusIsPlaceholder || (bitcoinStatusRaw && bitcoinStatusRaw.network !== selectedNetwork)
      ? undefined
      : bitcoinStatusRaw;
  const { enabled: aiEnabled } = useAIStatus();

  const {
    wallet, setWallet,
    devices,
    loading, error, setError,
    transactions, setTransactions,
    transactionStats,
    hasMoreTx, loadingMoreTx, loadMoreTransactions,
    utxos, setUTXOs,
    utxoSummary,
    hasMoreUtxos, loadingMoreUtxos, loadMoreUtxos,
    utxoStats, setUtxoStats, loadingUtxoStats, utxoStatsLoadedFor, loadUtxosForStats,
    privacyData, privacySummary, showPrivacy,
    addresses, setAddresses, walletAddressStrings,
    addressSummary, hasMoreAddresses, loadingAddresses,
    loadAddresses, addressOffset, ADDRESS_PAGE_SIZE,
    draftsCount, setDraftsCount,
    explorerUrl,
    groups,
    walletShareInfo, refreshWalletShareInfo,
    fetchData, refreshData,
  } = useWalletData({ id, user });
  const walletUserRole = wallet?.userRole || 'viewer';
  const refreshSyncStatus = async () => {
    const result = await refreshData();
    // A superseded refresh (a newer request took ownership) is not a
    // failure — only a genuine failure should surface a warning.
    if (result === 'failed') throw new Error('Wallet status refresh did not complete');
  };

  useEffect(() => {
    if (!wallet) return;
    if (alignedWalletIdRef.current === wallet.id) return;

    alignedWalletIdRef.current = wallet.id;
    const walletNetwork = toTabNetwork(wallet.network);
    if (walletNetwork !== selectedNetwork) {
      setSelectedNetwork(walletNetwork);
    }
  }, [selectedNetwork, setSelectedNetwork, wallet]);

  const {
    requestSubmitting,
    acceptedIntent,
    syncRetryInfo, setSyncRetryInfo,
    handleSync, handleFullResync,
  } = useWalletSync({
    walletId: id,
    ownershipKey,
    onDataRefresh: refreshSyncStatus,
    syncState: wallet,
  });
  const syncSubjects = useMemo(() => wallet ? [wallet] : [], [wallet]);
  const syncNow = useWalletSyncLifecycleClock(syncSubjects, ownershipKey);
  const authoritativeSyncLifecycle = classifyWalletSyncLifecycle(wallet ?? {}, syncNow);
  const syncPresentationWallet = wallet
    ? projectAcceptedWalletSyncIntent(
      wallet,
      acceptedIntent ?? undefined,
      authoritativeSyncLifecycle.state === 'running',
    )
    : null;
  const syncLifecycle = classifyWalletSyncLifecycle(syncPresentationWallet ?? {}, syncNow);
  const syncControls = deriveWalletSyncControls(wallet ?? {}, authoritativeSyncLifecycle, {
    requestSubmitting,
    acceptedIntent: acceptedIntent ?? undefined,
  });
  const syncing = syncControls.requestSubmitting || syncControls.executionRunning;

  const {
    filters: txFilters,
    setTypeFilter, setConfirmationFilter, setDatePreset,
    setCustomDateRange, setLabelFilter, clearAllFilters,
    hasActiveFilters,
    filteredTransactions: manuallyFiltered,
  } = useTransactionFilters({
    transactions,
    walletAddresses: walletAddressStrings,
    ownershipKey,
    confirmationThreshold: bitcoinStatus?.confirmationThreshold,
    deepConfirmationThreshold: bitcoinStatus?.deepConfirmationThreshold,
  });

  const {
    aiQueryFilter, setAiQueryFilter,
    filteredTransactions,
    aiAggregationResult,
  } = useAITransactionFilter({
    transactions: manuallyFiltered,
    ownershipKey,
  });

  useEffect(() => {
    if (!id || !consoleTransactionFilter) return;
    if (consoleTransactionFilter.walletId !== id) return;

    const filterNavigationKey = location.key ?? JSON.stringify(consoleTransactionFilter);
    if (appliedConsoleFilterRef.current === filterNavigationKey) return;
    appliedConsoleFilterRef.current = filterNavigationKey;

    clearAllFilters();
    setAiQueryFilter(consoleFilterAsAiQuery(consoleTransactionFilter));
    if (consoleTransactionFilter.type) {
      setTypeFilter(consoleTransactionFilter.type);
    }
    if (
      consoleTransactionFilter.dateFrom !== null ||
      consoleTransactionFilter.dateTo !== null
    ) {
      setCustomDateRange(
        consoleTransactionFilter.dateFrom,
        consoleTransactionFilter.dateTo
      );
    }
  }, [
    clearAllFilters,
    consoleTransactionFilter,
    id,
    location.key,
    setAiQueryFilter,
    setCustomDateRange,
    setTypeFilter,
  ]);

  const {
    userSearchQuery, userSearchResults, searchingUsers, handleSearchUsers,
    selectedGroupToAdd, setSelectedGroupToAdd,
    addGroup, updateGroupRole, removeGroup,
    sharingLoading, handleShareWithUser, handleRemoveUserAccess,
    deviceSharePrompt, handleShareDevicesWithUser, dismissDeviceSharePrompt,
    handleTransferComplete: refreshAfterTransfer,
    handleConfirmedTransferComplete: refreshAfterConfirmedTransfer,
  } = useWalletSharing({
    walletId: id,
    ownershipKey,
    wallet,
    devices,
    walletShareInfo,
    groups,
    refreshWalletShareInfo,
    setWallet,
  });

  const handleTransferComplete = useWalletTransferCompletion({
    walletId: id,
    ownershipKey,
    navigate,
    refreshAfterConfirmedTransfer,
  });

  const { data: walletLabels = [] } = useWalletLabels(id);
  const invalidateWalletLabels = useInvalidateWalletLabels();

  const {
    editingAddressId,
    availableLabels,
    selectedLabelIds,
    savingAddressLabels,
    handleEditAddressLabels,
    handleSaveAddressLabels,
    handleToggleAddressLabel,
    handleCancelEditLabels,
  } = useAddressLabels({
    walletId: id,
    walletLabels,
    setAddresses,
    handleError,
  });

  const {
    selectedUtxos,
    pendingFreezeIds,
    handleToggleFreeze,
    handleToggleSelect,
    handleSendSelected,
  } = useUtxoActions({
    walletId: id,
    utxos,
    setUTXOs,
    setUtxoStats,
    handleError,
    navigate,
  });

  const {
    isEditingName,
    setIsEditingName,
    editedName,
    setEditedName,
    handleUpdateWallet,
  } = useWalletMutations({
    wallet,
    walletId: id,
    ownershipKey,
    setWallet,
    handleError,
  });

  const { setActiveTab, visibleActiveTab } = useWalletDetailTabs({
    locationState,
    hasWallet: Boolean(wallet),
    walletUserRole,
  });
  const [addressSubTab, setAddressSubTab] = useState<AddressSubTab>('receive');
  const [accessSubTab, setAccessSubTab] = useState<AccessSubTab>('ownership');
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>('general');
  const [showDangerZone, setShowDangerZone] = useState(false);
  const walletAgentLinks = useWalletAgentLinks(id, user?.isAdmin);

  useEffect(() => {
    setAddressSubTab('receive');
    setAccessSubTab('ownership');
    setSettingsSubTab('general');
    setShowDangerZone(false);
  }, [id]);

  const { logs, isPaused, isLoading: logsLoading, clearLogs, togglePause } = useWalletLogs(id, {
    enabled: visibleActiveTab === 'log',
    maxEntries: 500,
  });

  useWalletWebSocket({
    walletId: id,
    ownershipKey,
    wallet,
    setWallet,
    setTransactions,
    setSyncRetryInfo,
    fetchData,
  });

  useEffect(() => {
    if (!id || visibleActiveTab !== 'stats') return;
    if (utxoStatsLoadedFor === id || loadingUtxoStats) return;
    loadUtxosForStats(id);
  }, [visibleActiveTab, id, utxoStatsLoadedFor, loadingUtxoStats]);

  const {
    handleLoadMoreAddressPage,
    handleGenerateMoreAddresses,
    handleFetchUnusedAddresses,
  } = useWalletDetailAddressActions({
    walletId: id,
    loadingAddresses,
    hasMoreAddresses,
    loadAddresses,
    addressOffset,
    addressPageSize: ADDRESS_PAGE_SIZE,
    handleError,
  });

  const handleLabelsChange = () => {
    if (id) {
      // A label created outside the label-mutation hooks (AI suggestions) must
      // reach every wallet-labels observer, or editors keep offering a stale list.
      invalidateWalletLabels();
      fetchData(true);
    }
  };

  const handleDraftsChange = useWalletDraftNotifications({
    walletId: id,
    setDraftsCount,
    addAppNotification,
    removeNotificationsByType,
  });

  const modalState = useWalletDetailModalState({
    walletId: id,
    ownershipKey,
    navigate,
    handleError,
    handleTransferComplete: refreshAfterTransfer,
    setActiveTab,
  });

  return {
    id,
    navigate,
    user,
    ownershipKey,
    highlightTxId,
    bitcoinStatus,
    aiEnabled,
    wallet,
    devices,
    loading,
    error,
    setError,
    transactions,
    transactionStats,
    hasMoreTx,
    loadingMoreTx,
    loadMoreTransactions,
    utxos,
    utxoSummary,
    hasMoreUtxos,
    loadingMoreUtxos,
    loadMoreUtxos,
    utxoStats,
    privacyData,
    privacySummary,
    showPrivacy,
    addresses,
    walletAddressStrings,
    addressSummary,
    loadingAddresses,
    hasMoreAddresses,
    draftsCount,
    explorerUrl,
    walletShareInfo,
    groups,
    fetchData,
    walletUserRole,
    syncing,
    syncNow,
    syncLifecycle,
    syncControls,
    syncPresentationWallet,
    syncRetryInfo,
    handleSync,
    handleFullResync,
    txFilters,
    setTypeFilter,
    setConfirmationFilter,
    setDatePreset,
    setCustomDateRange,
    setLabelFilter,
    clearAllFilters,
    hasActiveFilters,
    aiQueryFilter,
    setAiQueryFilter,
    filteredTransactions,
    aiAggregationResult,
    userSearchQuery,
    userSearchResults,
    searchingUsers,
    handleSearchUsers,
    selectedGroupToAdd,
    setSelectedGroupToAdd,
    addGroup,
    updateGroupRole,
    removeGroup,
    sharingLoading,
    handleShareWithUser,
    handleRemoveUserAccess,
    deviceSharePrompt,
    handleShareDevicesWithUser,
    dismissDeviceSharePrompt,
    handleTransferComplete,
    editingAddressId,
    availableLabels,
    selectedLabelIds,
    savingAddressLabels,
    handleEditAddressLabels,
    handleSaveAddressLabels,
    handleToggleAddressLabel,
    handleCancelEditLabels,
    selectedUtxos,
    pendingFreezeIds,
    handleToggleFreeze,
    handleToggleSelect,
    handleSendSelected,
    isEditingName,
    setIsEditingName,
    editedName,
    setEditedName,
    handleUpdateWallet,
    setActiveTab,
    visibleActiveTab,
    addressSubTab,
    setAddressSubTab,
    accessSubTab,
    setAccessSubTab,
    settingsSubTab,
    setSettingsSubTab,
    showDangerZone,
    setShowDangerZone,
    walletAgentLinks,
    logs,
    isPaused,
    logsLoading,
    clearLogs,
    togglePause,
    handleLoadMoreAddressPage,
    handleGenerateMoreAddresses,
    handleFetchUnusedAddresses,
    handleLabelsChange,
    handleDraftsChange,
    modalState,
    handleError,
  };
};

export type WalletDetailController = ReturnType<typeof useWalletDetailController>;
