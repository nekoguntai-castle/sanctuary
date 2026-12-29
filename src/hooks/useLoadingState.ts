/**
 * Loading State Hook
 *
 * Encapsulates the common async loading pattern with loading state,
 * error handling, and optional success callback.
 */

import { useState, useCallback } from 'react';
import { extractErrorMessage } from '@sanctuary/shared/utils/errors';
import { useLatestRequest } from './useLatestRequest';

interface LoadingState<T = void> {
  /** Whether an async operation is in progress */
  loading: boolean;
  /** Error message from the last failed operation, or null */
  error: string | null;
  /** Result from the last successful operation, or null */
  data: T | null;
  /** Execute an async operation with automatic loading/error handling */
  execute: (operation: () => Promise<T>) => Promise<T | null>;
  /** Clear the error state */
  clearError: () => void;
  /** Reset all state (loading, error, data) */
  reset: () => void;
}

interface UseLoadingStateOptions {
  /** Initial loading state (default: false) */
  initialLoading?: boolean;
  /** Callback when operation succeeds */
  onSuccess?: () => void;
  /** Callback when operation fails */
  onError?: (error: string) => void;
}

/**
 * Hook for managing async operation state
 *
 * @example
 * // Basic usage
 * const { loading, error, execute } = useLoadingState();
 *
 * const handleSubmit = async () => {
 *   await execute(async () => {
 *     await api.submitForm(data);
 *   });
 * };
 *
 * @example
 * // With data return
 * const { loading, error, data, execute } = useLoadingState<User[]>();
 *
 * useEffect(() => {
 *   execute(async () => {
 *     return await api.getUsers();
 *   });
 * }, []);
 *
 * @example
 * // With callbacks
 * const { loading, error, execute } = useLoadingState({
 *   onSuccess: () => showToast('Saved!'),
 *   onError: (err) => showToast(err, 'error'),
 * });
 */
export function useLoadingState<T = void>(
  options: UseLoadingStateOptions = {}
): LoadingState<T> {
  const { initialLoading = false, onSuccess, onError } = options;

  const [loading, setLoading] = useState(initialLoading);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<T | null>(null);
  const request = useLatestRequest();

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const reset = useCallback(() => {
    request.invalidate();
    setLoading(false);
    setError(null);
    setData(null);
  }, [request]);

  const execute = useCallback(
    async (operation: () => Promise<T>): Promise<T | null> => {
      const token = request.begin();
      setLoading(true);
      setError(null);

      try {
        const result = await operation();
        if (request.isCurrent(token)) {
          setData(result);
          onSuccess?.();
        }
        return result;
      } catch (err) {
        if (!request.isCurrent(token)) {
          return null;
        }
        const errorMessage = extractErrorMessage(err);
        setError(errorMessage);
        onError?.(errorMessage);
        return null;
      } finally {
        if (request.isCurrent(token)) {
          setLoading(false);
        }
      }
    },
    [onSuccess, onError, request]
  );

  return {
    loading,
    error,
    data,
    execute,
    clearError,
    reset,
  };
}
