import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { WalletType, type Device, type DeviceShareInfo, type HardwareDeviceModel } from '../../../types';
import { parseWalletType } from '@sanctuary/shared/constants/walletIdentity';
import {
  getDevice,
  getDeviceModels,
  getDeviceShareInfo,
  removeUserFromDevice,
  shareDeviceWithGroup,
  shareDeviceWithUser,
  updateDevice,
} from '../../../api/devices';
import * as authApi from '../../../api/auth';
import * as adminApi from '../../../api/admin';
import { ApiError } from '../../../api/client';
import { useUser } from '../../../contexts/UserContext';
import { useActiveNetwork } from '../../../contexts/ActiveNetworkContext';
import { toTabNetwork } from '../../../app/networks';
import { createRequestOwnership, type RouteToken } from '../../../hooks/requestOwnership';
import { deviceKeys } from '../../../hooks/queries/deviceKeys';
import { refreshEntityCaches } from '../../../hooks/queries/entityCaches';
import { extractErrorMessage, isAbortError, isNotFoundOrForbiddenError } from '../../../utils/errorHandler';
import { createLogger } from '../../../utils/logger';
import type { TransferCompletionCallback } from '../../PendingTransfersPanel';

const log = createLogger('DeviceDetail');

export interface WalletInfo {
  id: string;
  name: string;
  type: WalletType | string;
  network?: string;
}

export interface GroupDisplay {
  id: string;
  name: string;
}

function createOwnershipKey(
  id: string | undefined,
  userId: string | null,
  network: string,
): string {
  return JSON.stringify([id ?? null, userId, network]);
}

function toWalletInfos(device: Device, network: string): WalletInfo[] {
  return device.wallets
    ?.filter(wallet => toTabNetwork(wallet.wallet.network) === network)
    .map(wallet => ({
      id: wallet.wallet.id,
      name: wallet.wallet.name,
      type: parseWalletType(wallet.wallet.type) ?? WalletType.SINGLE_SIG,
      network: wallet.wallet.network,
    })) ?? [];
}

export function useDeviceData(id: string | undefined) {
  const { user } = useUser();
  const { selectedNetwork } = useActiveNetwork();
  const currentUserIsAdmin = user ? user.isAdmin : false;
  const userId = user?.id ?? null;
  const ownershipKey = createOwnershipKey(id, userId, selectedNetwork);
  const ownershipRef = useRef<ReturnType<typeof createRequestOwnership> | null>(null);
  if (!ownershipRef.current) ownershipRef.current = createRequestOwnership(ownershipKey);
  const ownership = ownershipRef.current;

  const [deviceState, setDeviceState] = useState<Device | null>(null);
  const [loadedOwnershipKey, setLoadedOwnershipKey] = useState<string | null>(null);
  const [wallets, setWallets] = useState<WalletInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErrorState, setLoadErrorState] = useState<string | null>(null);
  const [reloadCount, setReloadCount] = useState(0);
  const appliedReloadRef = useRef(0);
  const [isEditing, setIsEditing] = useState(false);
  const [editLabel, setEditLabel] = useState('');
  const [editModelSlug, setEditModelSlug] = useState<string>('');
  const [deviceModels, setDeviceModels] = useState<HardwareDeviceModel[]>([]);
  const [showTransferModal, setShowTransferModalState] = useState(false);
  const [deviceShareInfo, setDeviceShareInfo] = useState<DeviceShareInfo | null>(null);
  const [groups, setGroups] = useState<GroupDisplay[]>([]);
  const [selectedGroupToAdd, setSelectedGroupToAdd] = useState('');
  const [userSearchQuery, setUserSearchQuery] = useState('');
  const [userSearchResults, setUserSearchResults] = useState<authApi.SearchUser[]>([]);
  const [searchingUsers, setSearchingUsers] = useState(false);
  const [sharingLoading, setSharingLoading] = useState(false);
  const searchGenerationRef = useRef(0);
  const shareGenerationRef = useRef(0);

  const device = loadedOwnershipKey === ownershipKey ? deviceState : null;
  const loadedDeviceOwnershipKey = deviceState?.id === id ? loadedOwnershipKey : null;
  const routeLoading = loadedOwnershipKey === ownershipKey ? loading : true;
  // Only a failed load carries a message; not-found stays a null device.
  const loadError = loadedOwnershipKey === ownershipKey ? loadErrorState : null;
  const isOwner = device?.isOwner ?? false;
  const userRole = device?.userRole ?? 'viewer';

  const ownsRoute = useCallback((token: RouteToken): boolean => (
    ownership.isRouteOwner(token)
  ), [ownership]);
  const ownsCurrentRoute = useCallback((): boolean => (
    ownsRoute(ownership.captureRoute(ownershipKey))
  ), [ownership, ownershipKey, ownsRoute]);

  useLayoutEffect(() => {
    ownership.setRoute(ownershipKey);
    searchGenerationRef.current += 1;
    shareGenerationRef.current += 1;
    setDeviceState(null);
    setLoadedOwnershipKey(null);
    setWallets([]);
    setLoading(true);
    setLoadErrorState(null);
    setIsEditing(false);
    setEditLabel('');
    setEditModelSlug('');
    setDeviceModels([]);
    setShowTransferModalState(false);
    setDeviceShareInfo(null);
    setGroups([]);
    setSelectedGroupToAdd('');
    setUserSearchQuery('');
    setUserSearchResults([]);
    setSearchingUsers(false);
    setSharingLoading(false);
  }, [ownership, ownershipKey]);

  useEffect(() => () => {
    shareGenerationRef.current += 1;
    ownership.invalidate();
  }, [ownership]);

  // Gated on the user id, not the `user` object: a preference write must not
  // refetch the device or overwrite an in-progress label edit.
  useEffect(() => {
    if (!id || !userId) return;
    const controller = new AbortController();
    const request = ownership.beginFetch(ownershipKey);
    const ownsRequest = () => ownership.isFetchOwner(request);
    // A retry (not a user-identity refetch) shows the loading state again.
    if (reloadCount !== appliedReloadRef.current) {
      appliedReloadRef.current = reloadCount;
      setLoadErrorState(null);
      setLoadedOwnershipKey(null);
      setLoading(true);
    }

    // 403 (unshared, via requireDeviceAccess) and 404 on the device mean it is
    // not reachable for this user; any other failure is a retryable load error.
    const fetchData = async () => {
      try {
        const [deviceData, models] = await Promise.all([
          getDevice(id, controller.signal).catch(error => (
            isNotFoundOrForbiddenError(error) ? null : Promise.reject(error)
          )),
          getDeviceModels(undefined, controller.signal),
        ]);
        if (!ownsRequest()) return;
        setLoadErrorState(null);
        if (!deviceData) {
          setDeviceState(null);
          setLoadedOwnershipKey(ownershipKey);
          return;
        }
        setDeviceState(deviceData);
        setDeviceModels(models);
        setLoadedOwnershipKey(ownershipKey);
        if (deviceData.isOwner === undefined || deviceData.userRole === undefined) {
          log.warn('Device ownership fields missing from API response', {
            deviceId: id,
            hasIsOwner: deviceData.isOwner !== undefined,
            hasUserRole: deviceData.userRole !== undefined,
          });
        }
        setWallets(toWalletInfos(deviceData, selectedNetwork));
        setEditLabel(deviceData.label);
        setEditModelSlug(deviceData.model?.slug ?? '');
      } catch (error) {
        if (!ownsRequest() || isAbortError(error)) return;
        log.error('Failed to fetch device', { error });
        setDeviceState(null);
        setLoadErrorState(extractErrorMessage(error, 'Failed to load device'));
        setLoadedOwnershipKey(ownershipKey);
      } finally {
        if (ownsRequest()) setLoading(false);
      }
    };

    void fetchData();
    return () => controller.abort();
  }, [id, ownership, ownershipKey, reloadCount, selectedNetwork, userId]);

  const retryLoad = useCallback(() => {
    if (!ownsCurrentRoute()) return;
    setReloadCount(count => count + 1);
  }, [ownsCurrentRoute]);

  const setDevice = useCallback((nextDevice: Device) => {
    if (!id || nextDevice.id !== id || !ownsCurrentRoute()) return;
    setDeviceState(nextDevice);
    setLoadedOwnershipKey(ownershipKey);
  }, [id, ownershipKey, ownsCurrentRoute]);

  const handleSave = async () => {
    if (!id || !device || device.id !== id) return;
    const token = ownership.captureRoute(ownershipKey);
    if (!ownsRoute(token)) return;
    try {
      const updateData: { label?: string; modelSlug?: string } = {};
      if (editLabel !== device.label) updateData.label = editLabel;
      if (editModelSlug !== (device.model?.slug ?? '')) updateData.modelSlug = editModelSlug;
      const updatedDevice = await updateDevice(id, updateData);
      refreshEntityCaches(deviceKeys, id);
      if (!ownsRoute(token)) return;
      setDeviceState({ ...device, ...updatedDevice, label: editLabel });
      setIsEditing(false);
    } catch (error) {
      if (ownsRoute(token)) log.error('Failed to update device', { error });
    }
  };

  const cancelEdit = () => {
    if (!ownsCurrentRoute()) return;
    setIsEditing(false);
    setEditLabel(device?.label ?? '');
    setEditModelSlug(device?.model?.slug ?? '');
  };

  const fetchShareInfo = useCallback(async (signal?: AbortSignal): Promise<
    | { status: 'committed'; shareInfo: DeviceShareInfo }
    | { status: 'superseded' }
    | { status: 'failed'; error: unknown }
  > => {
    if (!id) return { status: 'superseded' };
    const token = ownership.captureRoute(ownershipKey);
    if (!ownsRoute(token)) return { status: 'superseded' };
    const generation = shareGenerationRef.current + 1;
    shareGenerationRef.current = generation;
    const ownsShareRequest = () => (
      ownsRoute(token) && shareGenerationRef.current === generation
    );
    try {
      const info = await getDeviceShareInfo(id, signal);
      if (!ownsShareRequest()) return { status: 'superseded' };
      setDeviceShareInfo(info);
      return { status: 'committed', shareInfo: info };
    } catch (error) {
      if (!ownsShareRequest() || isAbortError(error)) return { status: 'superseded' };
      log.error('Failed to fetch share info', { err: error });
      return { status: 'failed', error };
    }
  }, [id, ownership, ownershipKey, ownsRoute]);

  const fetchGroups = useCallback(async () => {
    const token = ownership.captureRoute(ownershipKey);
    try {
      const userGroups = currentUserIsAdmin
        ? await adminApi.getGroups()
        : await authApi.getUserGroups();
      if (!ownsRoute(token)) return;
      setGroups(userGroups);
    } catch (error) {
      if (ownsRoute(token)) log.error('Failed to fetch groups', { err: error });
    }
  }, [currentUserIsAdmin, ownership, ownershipKey, ownsRoute]);

  useEffect(() => {
    if (!id || loadedDeviceOwnershipKey !== ownershipKey) return;
    const controller = new AbortController();
    void fetchShareInfo(controller.signal);
    void fetchGroups();
    return () => controller.abort();
  }, [fetchGroups, fetchShareInfo, id, loadedDeviceOwnershipKey, ownershipKey]);

  const handleSearchUsers = useCallback(async (query: string) => {
    const token = ownership.captureRoute(ownershipKey);
    const generation = searchGenerationRef.current + 1;
    searchGenerationRef.current = generation;
    const ownsSearch = () => ownsRoute(token) && searchGenerationRef.current === generation;
    if (!ownsSearch()) return;
    setUserSearchQuery(query);
    // Clear before every branch so a superseded recipient cannot stay shareable.
    setUserSearchResults([]);
    if (query.length < 2) {
      setSearchingUsers(false);
      return;
    }
    setSearchingUsers(true);
    try {
      const results = await authApi.searchUsers(query);
      if (!ownsSearch()) return;
      const existingUserIds = new Set(deviceShareInfo?.users.map(existing => existing.id) ?? []);
      setUserSearchResults(results.filter(result => !existingUserIds.has(result.id)));
    } catch (error) {
      if (ownsSearch()) log.error('Failed to search users', { err: error });
    } finally {
      if (ownsSearch()) setSearchingUsers(false);
    }
  }, [deviceShareInfo, ownership, ownershipKey, ownsRoute]);

  const handleShareWithUser = async (targetUserId: string) => {
    if (!id) return;
    const token = ownership.captureRoute(ownershipKey);
    if (!ownsRoute(token)) return;
    setSharingLoading(true);
    try {
      await shareDeviceWithUser(id, { targetUserId });
      if (!ownsRoute(token)) return;
      const refresh = await fetchShareInfo();
      if (refresh.status === 'failed') throw refresh.error;
      if (refresh.status !== 'committed') return;
      setUserSearchQuery('');
      setUserSearchResults([]);
    } catch (error) {
      if (ownsRoute(token)) log.error('Failed to share with user', { err: error });
    } finally {
      if (ownsRoute(token)) setSharingLoading(false);
    }
  };

  const handleRemoveUserAccess = async (targetUserId: string) => {
    if (!id) return;
    const token = ownership.captureRoute(ownershipKey);
    if (!ownsRoute(token)) return;
    setSharingLoading(true);
    try {
      await removeUserFromDevice(id, targetUserId);
      if (ownsRoute(token)) {
        const refresh = await fetchShareInfo();
        if (refresh.status === 'failed') throw refresh.error;
      }
    } catch (error) {
      if (ownsRoute(token)) log.error('Failed to remove user access', { err: error });
    } finally {
      if (ownsRoute(token)) setSharingLoading(false);
    }
  };

  const updateGroup = async (groupId: string | null) => {
    if (!id) return;
    const token = ownership.captureRoute(ownershipKey);
    if (!ownsRoute(token)) return;
    setSharingLoading(true);
    try {
      await shareDeviceWithGroup(id, { groupId });
      if (!ownsRoute(token)) return;
      const refresh = await fetchShareInfo();
      if (refresh.status === 'failed') throw refresh.error;
      if (refresh.status === 'committed' && groupId !== null && ownsRoute(token)) {
        setSelectedGroupToAdd('');
      }
    } catch (error) {
      if (ownsRoute(token)) {
        log.error(groupId === null ? 'Failed to remove group access' : 'Failed to share with group', {
          err: error,
        });
      }
    } finally {
      if (ownsRoute(token)) setSharingLoading(false);
    }
  };

  const addGroup = async () => {
    if (!selectedGroupToAdd) return;
    await updateGroup(selectedGroupToAdd);
  };
  const removeGroup = async () => updateGroup(null);

  const handleTransferComplete: TransferCompletionCallback = async () => {
    if (!id || !user) return { status: 'superseded' } as const;
    const token = ownership.captureRoute(ownershipKey);
    if (!ownsRoute(token)) return { status: 'superseded' } as const;
    try {
      const deviceData = await getDevice(id);
      if (!ownsRoute(token)) return { status: 'superseded' } as const;
      setDeviceState(deviceData);
      return await fetchShareInfo();
    } catch (error) {
      if (!ownsRoute(token)) return { status: 'superseded' } as const;
      // This callback runs only after confirmation; a canonical 403 means the
      // former owner's membership was removed by the committed transfer.
      if (error instanceof ApiError && error.status === 403) {
        return { status: 'access-removed' } as const;
      }
      log.error('Failed to reload device after transfer', { error });
      return { status: 'failed', error } as const;
    }
  };

  const setShowTransferModal = (show: boolean) => {
    if (ownsCurrentRoute()) setShowTransferModalState(show);
  };
  const getDeviceDisplayName = (type: string): string => {
    const model = deviceModels.find(candidate => candidate.slug === type);
    return model ? model.name : type || 'Unknown Device';
  };

  return {
    ownershipKey,
    ownsCurrentRoute,
    device,
    setDevice,
    wallets,
    loading: routeLoading,
    loadError,
    retryLoad,
    user,
    isEditing,
    setIsEditing,
    editLabel,
    setEditLabel,
    editModelSlug,
    setEditModelSlug,
    deviceModels,
    showTransferModal,
    setShowTransferModal,
    deviceShareInfo,
    groups,
    selectedGroupToAdd,
    setSelectedGroupToAdd,
    userSearchQuery,
    userSearchResults,
    searchingUsers,
    sharingLoading,
    isOwner,
    userRole,
    handleSave,
    cancelEdit,
    handleSearchUsers,
    handleShareWithUser,
    handleRemoveUserAccess,
    addGroup,
    removeGroup,
    handleTransferComplete,
    getDeviceDisplayName,
    fetchShareInfo,
  };
}
