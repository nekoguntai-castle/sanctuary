import React, { useState, useEffect, useCallback, useRef } from 'react';
import * as adminApi from '../../api/admin';
import type { WebSocketStats } from '../../api/admin';
import { useLoadingState } from '../../hooks/useLoadingState';
import { WebSocketCardHeader } from './WebSocketStatsCard/WebSocketCardHeader';
import { WebSocketStatsContent } from './WebSocketStatsCard/WebSocketStatsContent';
import { WebSocketErrorCard, WebSocketLoadingCard } from './WebSocketStatsCard/WebSocketStateCards';

export const WebSocketStatsCard: React.FC = () => {
  const [stats, setStats] = useState<WebSocketStats | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);

  // Loading state using hook
  const { loading, error, execute: runLoad } = useLoadingState({ initialLoading: true });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, []);

  const loadStats = useCallback(async (showRefreshing = false) => {
    const requestId = ++requestIdRef.current;
    if (showRefreshing) setIsRefreshing(true);
    await runLoad(async () => {
      const data = await adminApi.getWebSocketStats();
      if (mountedRef.current && requestId === requestIdRef.current) {
        setStats(data);
      }
    });
    if (mountedRef.current && requestId === requestIdRef.current) {
      setIsRefreshing(false);
    }
  }, [runLoad]);

  useEffect(() => {
    if (!document.hidden) {
      void loadStats();
    }

    const pollStats = () => {
      if (document.hidden) return;
      void loadStats();
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        void loadStats();
      }
    };

    // Auto-refresh every 10 seconds while visible
    const interval = setInterval(pollStats, 10000);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [loadStats]);

  if (loading && !stats) {
    return <WebSocketLoadingCard />;
  }

  if (error) {
    return <WebSocketErrorCard error={error} />;
  }

  if (!stats) return null;

  return (
    <div className="space-y-6">
      <div className="surface-elevated rounded-xl border border-sanctuary-200 dark:border-sanctuary-800 overflow-hidden">
        <WebSocketCardHeader isRefreshing={isRefreshing} onRefresh={() => loadStats(true)} />
        <WebSocketStatsContent stats={stats} />
      </div>
    </div>
  );
};
