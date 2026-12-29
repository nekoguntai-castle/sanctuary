import { isSubmittedDraft } from '@sanctuary/shared/constants/drafts';
import { useEffect, useMemo, useRef } from 'react';
import {
  type CreateNotificationInput,
  type NotificationType,
} from '../../contexts/AppNotificationContext';
import * as bitcoinApi from '../../api/bitcoin';
import { getDrafts } from '../../api/drafts';
import type { Wallet } from '../../api/wallets';
import type { TabNetwork } from '../../app/networks';
import { logError } from '../../utils/errorHandler';
import { createLogger } from '../../utils/logger';

const log = createLogger('Layout');

interface LayoutNotificationUser {
  id: string;
  isAdmin?: boolean;
}

interface NotificationActions {
  addNotification: (input: CreateNotificationInput) => string;
  removeNotificationsByType: (type: NotificationType, scopeId?: string) => void;
}

const getAdminConnectionAction = (isAdmin: boolean) =>
  isAdmin
    ? {
        actionUrl: '/admin/node-config',
        actionLabel: 'Configure Node',
      }
    : {};

const addConnectionErrorNotification = (
  { addNotification }: Pick<NotificationActions, 'addNotification'>,
  isAdmin: boolean,
  title: string,
  message: string,
) => {
  addNotification({
    type: 'connection_error',
    scope: 'global',
    severity: 'critical',
    title,
    message,
    ...getAdminConnectionAction(isAdmin),
    dismissible: false,
    persistent: false,
  });
};

const syncWalletDraftNotification = async (
  wallet: Wallet,
  { addNotification, removeNotificationsByType }: NotificationActions,
  isCurrent: () => boolean,
) => {
  try {
    const drafts = (await getDrafts(wallet.id)).filter(draft => !isSubmittedDraft(draft));
    if (!isCurrent()) return;

    if (drafts.length > 0) {
      addNotification({
        type: 'pending_drafts',
        scope: 'wallet',
        scopeId: wallet.id,
        severity: 'warning',
        title: `${drafts.length} pending draft${drafts.length > 1 ? 's' : ''}`,
        message: `${wallet.name}: Review pending drafts`,
        count: drafts.length,
        actionUrl: `/wallets/${wallet.id}`,
        actionLabel: 'View Drafts',
        dismissible: true,
        persistent: false,
      });
      return;
    }

    removeNotificationsByType('pending_drafts', wallet.id);
  } catch (error) {
    if (!isCurrent()) return;
    logError(log, error, 'Failed to fetch drafts for wallet', {
      context: { walletId: wallet.id },
    });
  }
};

export const syncDraftNotifications = async (
  wallets: Wallet[],
  notificationActions: NotificationActions,
  isCurrent: () => boolean = () => true,
) => {
  if (!isCurrent()) return;
  await Promise.allSettled(
    wallets.map(wallet =>
      syncWalletDraftNotification(wallet, notificationActions, isCurrent),
    ),
  );
};

export const checkBitcoinConnection = async (
  isAdmin: boolean,
  network: TabNetwork,
  notificationActions: NotificationActions,
  isCurrent: () => boolean = () => true,
) => {
  try {
    const status = await bitcoinApi.getStatus(network);
    if (!isCurrent()) return;

    if (status.connected) {
      notificationActions.removeNotificationsByType('connection_error');
      return;
    }

    addConnectionErrorNotification(
      notificationActions,
      isAdmin,
      'Electrum server unreachable',
      status.error || 'Unable to connect to blockchain. Wallet data may be outdated.',
    );
  } catch {
    if (!isCurrent()) return;

    addConnectionErrorNotification(
      notificationActions,
      isAdmin,
      'Connection error',
      'Unable to check blockchain status. Server may be unavailable.',
    );
  }
};

export function useLayoutNotifications({
  user,
  wallets,
  selectedNetwork,
  notificationActions,
}: {
  user: LayoutNotificationUser | null;
  wallets: Wallet[];
  selectedNetwork: TabNetwork;
  notificationActions: NotificationActions;
}) {
  // Keyed on stable primitives: preference writes give `user` a new identity
  // and must not re-sync drafts or restart the connection poll.
  const userId = user?.id ?? null;
  const isAdmin = !!user?.isAdmin;
  const walletsRef = useRef(wallets);
  walletsRef.current = wallets;
  const walletIdsSignature = useMemo(
    () => wallets.map(wallet => wallet.id).sort().join(','),
    [wallets],
  );

  useEffect(() => {
    if (!userId || !walletIdsSignature) return;

    let active = true;
    void syncDraftNotifications(walletsRef.current, notificationActions, () => active);

    return () => {
      active = false;
    };
  }, [userId, walletIdsSignature, notificationActions]);

  useEffect(() => {
    if (!userId) return;

    let active = true;
    let requestGeneration = 0;

    const runConnectionCheck = () => {
      const generation = ++requestGeneration;
      void checkBitcoinConnection(
        isAdmin,
        selectedNetwork,
        notificationActions,
        () => active && generation === requestGeneration,
      );
    };

    const pollConnection = () => {
      if (document.hidden) return;
      runConnectionCheck();
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        runConnectionCheck();
      }
    };

    if (!document.hidden) {
      runConnectionCheck();
    }
    const interval = setInterval(pollConnection, 60000);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      active = false;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [userId, isAdmin, selectedNetwork, notificationActions]);
}
