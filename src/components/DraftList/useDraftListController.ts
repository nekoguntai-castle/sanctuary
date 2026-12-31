import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { deleteDraft, DraftTransaction, getDrafts, updateDraft } from '../../api/drafts';
import { usePriceFreeFormatter } from '../../contexts/CurrencyContext';
import { useLoadingState } from '../../hooks/useLoadingState';
import { createLogger } from '../../utils/logger';
import { downloadBlob } from '../../utils/download';
import { DraftListProps } from './types';
import {
  createPsbtBlob,
  getDownloadablePsbt,
  getDraftPsbtFilename,
  ParsedPsbtFile,
  readSignedPsbtFile,
  sortDraftsByExpiration,
} from './draftListHelpers';

const log = createLogger('DraftList');

export interface DraftListController {
  deleteConfirm: string | null;
  displayError: string | null;
  drafts: DraftTransaction[];
  expandedDraft: string | null;
  format: (sats: number) => string;
  getAddressLabel: (address: string) => string | undefined;
  handleDelete: (draftId: string) => Promise<void>;
  handleDownloadPsbt: (draft: DraftTransaction) => void;
  handleResume: (draft: DraftTransaction) => void;
  handleUploadPsbt: (draftId: string, file: File) => Promise<void>;
  loading: boolean;
  loadDrafts: () => Promise<DraftTransaction[] | null>;
  setDeleteConfirm: (draftId: string | null) => void;
  sortedDrafts: DraftTransaction[];
  toggleExpandedDraft: (draftId: string) => void;
}

export function useDraftListController({
  onDraftsChange,
  onResume,
  walletAddresses = [],
  walletId,
  walletName,
}: Omit<DraftListProps, 'walletType'>): DraftListController {
  const navigate = useNavigate();
  const { format } = usePriceFreeFormatter();
  const [drafts, setDrafts] = useState<DraftTransaction[]>([]);
  const draftsRef = React.useRef<DraftTransaction[]>(drafts);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [expandedDraft, setExpandedDraft] = useState<string | null>(null);
  const { loading, error, execute: runLoad } = useLoadingState<DraftTransaction[]>({ initialLoading: true });
  const { error: operationError, execute: runOperation, clearError: clearOperationError } = useLoadingState();

  // Tracks the walletId this hook instance is currently scoped to. DraftList
  // is mounted without a `key` (see DraftsTab), so the same hook instance
  // survives a wallet switch — a load started for the previous wallet must
  // not be allowed to apply its result (or its error) once the wallet has
  // moved on.
  const currentWalletIdRef = React.useRef(walletId);
  currentWalletIdRef.current = walletId;
  const isCurrentWallet = (requestWalletId: string): boolean => (
    currentWalletIdRef.current === requestWalletId
  );

  // Reset draft-list state synchronously (during render, not in an effect)
  // the moment walletId changes, so stale drafts from the previous wallet
  // are never visible even for a single paint.
  const [trackedWalletId, setTrackedWalletId] = useState(walletId);
  if (walletId !== trackedWalletId) {
    setTrackedWalletId(walletId);
    draftsRef.current = [];
    setDrafts([]);
    setDeleteConfirm(null);
    setExpandedDraft(null);
  }

  const knownAddresses = React.useMemo(() => {
    return new Set(walletAddresses.map(wa => wa.address));
  }, [walletAddresses]);

  const getAddressLabel = React.useCallback((address: string): string | undefined => {
    return getKnownAddressLabel(knownAddresses, walletName, address);
  }, [knownAddresses, walletName]);

  const sortedDrafts = React.useMemo(() => sortDraftsByExpiration(drafts), [drafts]);
  const displayError = error || operationError;

  // Keeps a synchronous, always-current view of the draft list alongside
  // the render-driving state, so handlers resolving after an `await` (e.g.
  // handleDelete) never act on a closure captured before an earlier,
  // still-pending operation applied its own update.
  const applyDrafts = React.useCallback((next: DraftTransaction[]) => {
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  const loadDrafts = React.useCallback(() => {
    const requestWalletId = walletId;
    return runLoad(async () => {
      clearOperationError();
      log.debug('Loading drafts for wallet', { walletId: requestWalletId });
      try {
        const data = await getDrafts(requestWalletId);
        log.debug('Loaded drafts', { count: data.length });
        if (isCurrentWallet(requestWalletId)) {
          applyDrafts(data);
          onDraftsChange?.(data.length);
        }
        return data;
      } catch (err) {
        if (!isCurrentWallet(requestWalletId)) {
          // A load for a wallet the user has since switched away from
          // resolved late (or failed late) — swallow it so it can't
          // surface an error for the wallet that is now mounted.
          return draftsRef.current;
        }
        throw err;
      }
    });
  }, [applyDrafts, clearOperationError, onDraftsChange, runLoad, walletId]);

  useEffect(() => {
    void loadDrafts();
  }, [walletId]);

  // A second tab can submit or sign while this list is idle. Refresh quietly
  // so returning from a file picker never unmounts the upload control.
  useEffect(() => {
    if (loading || displayError) return;
    let active = true;
    let fetching = false;
    const refresh = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const next = await getDrafts(walletId);
        if (active && draftsRef.current === drafts) {
          applyDrafts(next);
          onDraftsChange?.(next.length);
        }
      } catch {
        // Resume independently verifies the current draft before showing it.
        log.warn('Could not refresh draft payment status');
      } finally {
        fetching = false;
      }
    };
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [applyDrafts, displayError, drafts, loading, onDraftsChange, walletId]);

  const handleResume = React.useCallback((draft: DraftTransaction) => {
    if (onResume) {
      onResume(draft);
    } else {
      navigate(`/wallets/${walletId}/send`, { state: { draft: { id: draft.id } } });
    }
  }, [navigate, onResume, walletId]);

  const handleDelete = React.useCallback(async (draftId: string) => {
    const requestWalletId = walletId;
    const result = await runOperation(async () => {
      try {
        await deleteDraft(requestWalletId, draftId);
      } catch (err) {
        if (!isCurrentWallet(requestWalletId)) return;
        throw err;
      }
    });

    if (result !== null && isCurrentWallet(requestWalletId)) {
      // Read from the ref, not the `drafts` closure: another delete may
      // have resolved while this one was in flight, and the closure here
      // was captured before that update landed.
      const newDrafts = draftsRef.current.filter(d => d.id !== draftId);
      applyDrafts(newDrafts);
      setDeleteConfirm(null);
      onDraftsChange?.(newDrafts.length);
    }
  }, [applyDrafts, onDraftsChange, runOperation, walletId]);

  const handleDownloadPsbt = React.useCallback((draft: DraftTransaction) => {
    downloadBlob(createPsbtBlob(getDownloadablePsbt(draft)), getDraftPsbtFilename(draft.id));
  }, []);

  const handleUploadPsbt = React.useCallback(async (draftId: string, file: File) => {
    const requestWalletId = walletId;
    const result = await runOperation(async () => {
      try {
        const signedPsbt = await readSignedPsbtFile(file);
        logParsedPsbtFile(signedPsbt);

        if (!isCurrentWallet(requestWalletId)) return;
        const draft = draftsRef.current.find(d => d.id === draftId);
        if (!draft) return;

        // The server derives the status from the uploaded signatures.
        await updateDraft(requestWalletId, draftId, { signedPsbtBase64: signedPsbt.base64 });
      } catch (err) {
        if (!isCurrentWallet(requestWalletId)) return;
        throw err;
      }
    });

    if (result !== null && isCurrentWallet(requestWalletId)) {
      await loadDrafts();
    }
  }, [loadDrafts, runOperation, walletId]);

  const toggleExpandedDraft = React.useCallback((draftId: string) => {
    setExpandedDraft(current => (current === draftId ? null : draftId));
  }, []);

  return {
    deleteConfirm,
    displayError,
    drafts,
    expandedDraft,
    format,
    getAddressLabel,
    handleDelete,
    handleDownloadPsbt,
    handleResume,
    handleUploadPsbt,
    loading,
    loadDrafts,
    setDeleteConfirm,
    sortedDrafts,
    toggleExpandedDraft,
  };
}

function getKnownAddressLabel(
  knownAddresses: Set<string>,
  walletName: string | undefined,
  address: string,
): string | undefined {
  if (!knownAddresses.has(address)) return undefined;

  return walletName || 'Own wallet';
}

function logParsedPsbtFile(signedPsbt: ParsedPsbtFile) {
  if (signedPsbt.format === 'binary') {
    log.info('Loaded binary PSBT from file', { size: signedPsbt.byteLength });
  } else if (signedPsbt.format === 'base64') {
    log.info('Loaded base64 PSBT from file');
  } else {
    log.info('Converted hex PSBT to base64');
  }
}
