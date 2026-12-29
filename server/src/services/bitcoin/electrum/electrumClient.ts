/**
 * Electrum Client
 *
 * Public API and connection lifecycle orchestrator for communicating with
 * Electrum servers. Coordinates the connection, protocol, and method modules
 * to provide a complete Electrum client interface.
 */

import net from 'net';
import tls from 'tls';
import { EventEmitter } from 'events';
import { createLogger } from '../../../utils/logger';
import { getErrorMessage } from '../../../utils/errors';
import { createConnection, wrapSocketInTls, applySocketOptimizations } from './connection';
import {
  createRequestMessage,
  createBatchMessage,
  ElectrumFrameDecoder,
  ELECTRUM_MAX_BATCH_RESPONSE_BYTES,
  ELECTRUM_MAX_HISTORY_BATCH_RESPONSE_BYTES,
  ELECTRUM_MAX_HISTORY_FRAME_BYTES,
  ElectrumBatchResponseTooLargeError,
  readElectrumResponseId,
  rejectAllPendingRequests,
} from './protocol';
import { getDefaultTimeouts } from './clientConfig';
import { handleIncomingData } from './dataHandler';
import * as publicApi from './publicApi';
import * as methods from './methods';
import type {
  ElectrumConfig,
  ElectrumServerFeatures,
  TransactionDetails,
  BitcoinNetwork,
  PendingRequest,
} from './types';
import {
  resolveElectrumConnectionConfig,
  type ResolvedConnectionConfig,
} from './connectionConfigResolver';
import type { NodeRequestOptions } from '../nodeClient';

const log = createLogger('ELECTRUM:SVC_CLIENT');
const HISTORY_METHOD = 'blockchain.scripthash.get_history';

function isHistoryMethod(method: string | undefined): boolean {
  return method === HISTORY_METHOD;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(String(signal.reason ?? 'Electrum request cancelled'));
}

async function awaitForCaller<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

interface ConnectionState {
  cleanup: () => void;
  handleSuccess: (socket: net.Socket | tls.TLSSocket) => void;
  handleError: (error: Error) => void;
  isSettled: () => boolean;
}

class ElectrumClient extends EventEmitter {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private connectionPromise: Promise<void> | null = null;
  // Set while a connect() attempt is in flight (from the moment connect() is
  // called until it settles); disconnect() invokes it to cancel that attempt.
  private pendingConnectAbort: ((error: Error) => void) | null = null;
  private requestId = 0;
  private pendingRequests = new Map<number, PendingRequest>();
  private pendingHistoryCount = 0;
  private readonly frameDecoder = new ElectrumFrameDecoder();
  private connected = false;
  private serverVersion: { server: string; protocol: string } | null = null;
  private explicitConfig: ElectrumConfig | null = null;
  private scriptHashToAddress = new Map<string, string>();  // Map scripthash to address
  private subscribedHeaders = false;
  private network: BitcoinNetwork; // Bitcoin network

  // Timeouts (adjusted for Tor when proxy is enabled)
  private requestTimeoutMs = 0;
  private batchRequestTimeoutMs = 0;
  private readonly maxBatchResponseBytes = ELECTRUM_MAX_BATCH_RESPONSE_BYTES;

  /**
   * Create an ElectrumClient
   * @param explicitConfig Optional config to use instead of database/env config
   */
  constructor(explicitConfig?: ElectrumConfig) {
    super();
    this.explicitConfig = explicitConfig || null;
    this.network = explicitConfig?.network ?? 'mainnet'; // Default to mainnet

    // Get timeout defaults from config
    const defaults = getDefaultTimeouts();

    // Calculate timeouts - increase for Tor connections
    this.applyTimeouts(explicitConfig?.proxy?.enabled ?? false, defaults);
  }

  private applyTimeouts(
    isProxyEnabled: boolean,
    defaults: ReturnType<typeof getDefaultTimeouts>,
  ): void {
    const multiplier = isProxyEnabled ? defaults.torTimeoutMultiplier : 1;

    this.requestTimeoutMs = (this.explicitConfig?.requestTimeoutMs ?? defaults.requestTimeoutMs) * multiplier;
    this.batchRequestTimeoutMs = (this.explicitConfig?.batchRequestTimeoutMs ?? defaults.batchRequestTimeoutMs) * multiplier;

    if (isProxyEnabled) {
      log.debug(`ElectrumClient configured with Tor timeouts: request=${this.requestTimeoutMs}ms, batch=${this.batchRequestTimeoutMs}ms`);
    }
  }

  /**
   * Set the network for this client (used when created without explicitConfig)
   */
  setNetwork(network: BitcoinNetwork): void {
    this.network = network;
  }

  /**
   * Get the network for this client
   */
  getNetwork(): BitcoinNetwork {
    return this.network;
  }

  /**
   * Connect to Electrum server
   */
  async connect(): Promise<void> {
    if (this.connected && this.socket) return;
    if (this.connectionPromise) return this.connectionPromise;
    const attempt = this.establishConnection();
    this.connectionPromise = attempt;
    try {
      await attempt;
    } finally {
      this.connectionPromise = null;
    }
  }

  private establishConnection(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;

      // Cancels the attempt before openConnection has taken ownership of
      // this.pendingConnectAbort (i.e. while still resolving connection
      // config). Once openConnection starts, it replaces this with its own
      // abort (state.handleError), which also tears down any socket.
      const abortBeforeSocket = (error: Error): void => {
        if (settled) return;
        settled = true;
        this.pendingConnectAbort = null;
        reject(error);
      };
      this.pendingConnectAbort = abortBeforeSocket;

      void this.resolveConnectionConfig()
        .then((connectionConfig) => {
          if (settled) return; // disconnect() already cancelled this attempt
          const defaults = getDefaultTimeouts();
          this.applyTimeouts(Boolean(connectionConfig.proxy?.enabled), defaults);
          const connectionTimeoutMs = this.explicitConfig?.connectionTimeoutMs ?? defaults.connectionTimeoutMs;
          // Only mark this phase settled once openConnection has actually
          // taken over (it reassigns this.pendingConnectAbort synchronously
          // inside its Promise executor). If getDefaultTimeouts() or the
          // openConnection() call itself threw above, settled stays false so
          // the catch below still rejects via abortBeforeSocket instead of
          // silently no-opping and hanging connect() forever.
          const attempt = this.openConnection(connectionConfig, connectionTimeoutMs);
          settled = true;
          void attempt.then(resolve, reject);
        })
        .catch((error) => abortBeforeSocket(error as Error));
    });
  }

  private async resolveConnectionConfig(): Promise<ResolvedConnectionConfig> {
    return resolveElectrumConnectionConfig(this.explicitConfig, this.network);
  }

  private openConnection(
    connectionConfig: ResolvedConnectionConfig,
    connectionTimeoutMs: number
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const { host, port, protocol, allowSelfSignedCert, proxy } = connectionConfig;
      let connectionTimeout: NodeJS.Timeout | null = null;
      let settled = false;

      const cleanup = () => {
        if (connectionTimeout) {
          clearTimeout(connectionTimeout);
          connectionTimeout = null;
        }
      };

      const handleSuccess = (socket: net.Socket | tls.TLSSocket) => {
        if (settled) {
          // The connect attempt already settled (timeout or error). This socket
          // arrived late (a connect/secureConnect after we gave up) and must
          // never be left referenced as this.socket or leaked open.
          log.debug('Discarding late-arriving Electrum socket after connect attempt already settled', {
            host, port, protocol,
          });
          if (this.socket === socket) {
            this.socket = null;
          }
          socket.destroy();
          return;
        }
        settled = true;
        this.pendingConnectAbort = null;
        cleanup();
        this.connected = true;
        resolve();
      };

      const handleError = (error: Error) => {
        if (settled) return;
        settled = true;
        this.pendingConnectAbort = null;
        cleanup();
        this.connected = false;
        if (this.socket) {
          this.socket.destroy();
        }
        reject(error);
      };

      const state = { cleanup, handleSuccess, handleError, isSettled: () => settled };
      // disconnect() cancels this attempt via the same path used for a
      // connection timeout/error: it destroys any socket already assigned
      // and rejects the pending connect() call.
      this.pendingConnectAbort = handleError;

      try {
        connectionTimeout = setTimeout(() => {
          const timeoutError = new Error(`Connection timeout after ${connectionTimeoutMs}ms to ${host}:${port} (${protocol})${proxy?.enabled ? ' via proxy' : ''}`);
          log.warn(`Connection timeout`, { host, port, protocol, proxy: proxy?.enabled, timeoutMs: connectionTimeoutMs });
          handleError(timeoutError);
        }, connectionTimeoutMs);

        createConnection(host, port, proxy, connectionTimeoutMs)
          .then((baseSocket) => this.finishSocketConnection(baseSocket, connectionConfig, state))
          .catch((error) => {
            log.error('Connection error', { error: getErrorMessage(error) });
            handleError(error as Error);
          });
      } catch (error) {
        log.error('Connection setup error', { error: getErrorMessage(error) });
        handleError(error as Error);
      }
    });
  }

  private finishSocketConnection(
    baseSocket: net.Socket,
    connectionConfig: ResolvedConnectionConfig,
    state: ConnectionState
  ): void {
    if (state.isSettled()) {
      // This attempt already settled (timeout or error) before the base socket
      // finished connecting. A newer connect() may already own this.socket by
      // now, so this late socket must be discarded without ever touching
      // this.socket - assigning it first (even transiently) could null out a
      // different, currently-live connection once handleSuccess runs its
      // late-arrival check.
      log.debug('Discarding late-arriving Electrum base socket after connect attempt already settled', {
        host: connectionConfig.host, port: connectionConfig.port, protocol: connectionConfig.protocol,
      });
      baseSocket.destroy();
      return;
    }
    let socket: net.Socket | tls.TLSSocket;
    if (connectionConfig.protocol === 'ssl') {
      socket = this.finishTlsConnection(baseSocket, connectionConfig, state);
    } else {
      socket = this.finishTcpConnection(baseSocket, connectionConfig, state);
    }
    this.attachSocketHandlers(socket);
  }

  private finishTlsConnection(
    baseSocket: net.Socket,
    connectionConfig: ResolvedConnectionConfig,
    state: ConnectionState
  ): tls.TLSSocket {
    const { host, port, allowSelfSignedCert, proxy } = connectionConfig;
    const { tlsSocket, handshakePromise } = wrapSocketInTls(
      baseSocket, host, port, allowSelfSignedCert, !!proxy?.enabled
    );
    this.frameDecoder.reset();
    this.socket = tlsSocket;
    handshakePromise
      .then(() => state.handleSuccess(tlsSocket))
      .catch((err) => state.handleError(err));
    return tlsSocket;
  }

  private finishTcpConnection(
    baseSocket: net.Socket,
    connectionConfig: ResolvedConnectionConfig,
    state: ConnectionState
  ): net.Socket {
    const { host, port, protocol, proxy } = connectionConfig;
    this.frameDecoder.reset();
    this.socket = baseSocket;
    log.info(`Connected to ${host}:${port} (${protocol})${proxy?.enabled ? ' via proxy' : ''}`);
    applySocketOptimizations(baseSocket);
    state.handleSuccess(baseSocket);
    return baseSocket;
  }

  private attachSocketHandlers(socket: net.Socket | tls.TLSSocket): void {
    // Overlapping connect attempts can leave an older socket emitting late.
    // Only the currently installed socket may mutate framing or request state.
    socket.on('data', (data) => {
      if (socket === this.socket) this.handleData(data);
    });
    socket.on('error', (error) => this.handleSocketError(socket, error));
    socket.on('close', () => this.handleSocketClose(socket));
    socket.on('end', () => this.handleSocketEnd(socket));
  }

  private handleSocketError(socket: net.Socket | tls.TLSSocket, error: Error): void {
    if (socket !== this.socket) return;
    log.error('Socket error', { error: getErrorMessage(error) });
    rejectAllPendingRequests(this.pendingRequests, new Error(`Socket error: ${error.message}`));
  }

  private handleSocketClose(socket: net.Socket | tls.TLSSocket): void {
    if (socket !== this.socket) return;
    log.debug('Connection closed');
    const notifyClose = this.connected;
    this.connected = false;
    this.subscribedHeaders = false;
    this.socket = null;
    this.frameDecoder.reset();
    this.serverVersion = null;
    this.scriptHashToAddress.clear();
    rejectAllPendingRequests(this.pendingRequests, new Error('Connection closed unexpectedly'));
    if (notifyClose) this.emit('close');
  }

  private handleSocketEnd(socket: net.Socket | tls.TLSSocket): void {
    if (socket !== this.socket) return;
    log.debug('Connection ended');
    const notifyClose = this.connected;
    this.connected = false;
    this.subscribedHeaders = false;
    this.socket = null;
    this.frameDecoder.reset();
    this.serverVersion = null;
    this.scriptHashToAddress.clear();
    rejectAllPendingRequests(this.pendingRequests, new Error('Connection ended'));
    if (notifyClose) this.emit('close');
  }

  /**
   * Disconnect from Electrum server
   */
  disconnect(): void {
    const abortInFlightConnect = this.pendingConnectAbort;
    if (abortInFlightConnect) {
      this.pendingConnectAbort = null;
      abortInFlightConnect(new Error('Connection closed'));
    }

    rejectAllPendingRequests(this.pendingRequests, new Error('Connection closed'));
    this.subscribedHeaders = false;
    this.scriptHashToAddress.clear();

    if (this.socket) {
      const socket = this.socket;
      this.connected = false;
      this.serverVersion = null;
      this.socket = null;
      this.frameDecoder.reset();
      socket.destroy();
    }
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.connected;
  }

  // ===========================================================================
  // INTERNAL HELPERS (delegated to methods module)
  // ===========================================================================

  /**
   * Decode raw transaction hex to structured format
   */
  private decodeRawTransaction(rawTx: string): TransactionDetails {
    return methods.decodeRawTransaction(rawTx, this.network);
  }

  // ===========================================================================
  // DATA HANDLING
  // ===========================================================================

  /**
   * Handle incoming socket data - delegates to standalone handleIncomingData
   */
  private handleData(data: Buffer): void {
    try {
      handleIncomingData(
        this.frameDecoder,
        data,
        this.pendingRequests,
        this,
        this.scriptHashToAddress,
        frame => this.responseFrameLimit(frame),
      );
    } catch (error) {
      const protocolError = error instanceof Error
        ? error
        : new Error('Electrum protocol framing failed');
      log.error('Electrum protocol framing failed; closing connection', {
        error: getErrorMessage(protocolError),
      });
      this.failClosedConnection(protocolError);
      return;
    }
  }

  private responseFrameLimit(frame: Buffer): number | undefined {
    if (frame.length <= ELECTRUM_MAX_HISTORY_FRAME_BYTES || this.pendingHistoryCount === 0) {
      return undefined;
    }
    const responseId = readElectrumResponseId(frame);
    if (typeof responseId === 'number') {
      return isHistoryMethod(this.pendingRequests.get(responseId)?.method)
        ? ELECTRUM_MAX_HISTORY_FRAME_BYTES
        : undefined;
    }
    return responseId === null ? undefined : ELECTRUM_MAX_HISTORY_FRAME_BYTES;
  }

  private failClosedConnection(error: Error): void {
    const socket = this.socket;
    const notifyClose = this.connected;
    this.connected = false;
    this.subscribedHeaders = false;
    this.socket = null;
    this.serverVersion = null;
    this.scriptHashToAddress.clear();
    this.frameDecoder.reset();
    rejectAllPendingRequests(this.pendingRequests, error);
    socket?.destroy();
    if (notifyClose) this.emit('close');
  }

  // REQUEST/RESPONSE PRIMITIVES
  // ===========================================================================

  /**
   * Send request to Electrum server
   */
  private async request(
    method: string,
    params: unknown[] = [],
    options?: NodeRequestOptions,
  ): Promise<unknown> {
    options?.signal?.throwIfAborted();
    if (!this.connected || !this.socket) {
      await awaitForCaller(this.connect(), options?.signal);
    }
    options?.signal?.throwIfAborted();

    return new Promise((resolve, reject) => {
      const id = ++this.requestId;
      const isHistory = isHistoryMethod(method);
      if (isHistory) this.pendingHistoryCount++;

      const cleanup = (): void => {
        if (isHistory) this.pendingHistoryCount--;
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        const reason = abortError(options!.signal!);
        if (isHistoryMethod(method)) {
          this.failClosedConnection(reason);
          return;
        }
        const pending = this.pendingRequests.get(id)!;
        this.pendingRequests.delete(id);
        clearTimeout(pending.timeoutId);
        cleanup();
        reject(reason);
      };

      const timeoutId = setTimeout(() => {
        const error = new Error(`Request timeout after ${this.requestTimeoutMs}ms`);
        if (isHistoryMethod(method)) {
          this.failClosedConnection(error);
          return;
        }
        this.pendingRequests.delete(id);
        cleanup();
        log.warn(`Request timeout: method=${method} id=${id} pendingCount=${this.pendingRequests.size}`);
        reject(error);
      }, this.requestTimeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timeoutId, method, params, cleanup });
      options?.signal?.addEventListener('abort', onAbort, { once: true });

      const message = createRequestMessage(method, params, id);
      log.debug(`Sending request: method=${method} id=${id} pendingCount=${this.pendingRequests.size}`);
      try {
        this.socket!.write(message);
      } catch (error) {
        this.pendingRequests.delete(id);
        clearTimeout(timeoutId);
        cleanup();
        return reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Send multiple requests to Electrum server in a single batch.
   * Each request is sent on its own line but in quick succession.
   * Returns results in the same order as requests.
   */
  private async batchRequest(
    requests: Array<{ method: string; params: unknown[] }>,
    options?: NodeRequestOptions,
  ): Promise<unknown[]> {
    if (requests.length === 0) return [];
    options?.signal?.throwIfAborted();

    if (!this.connected || !this.socket) {
      await awaitForCaller(this.connect(), options?.signal);
    }
    options?.signal?.throwIfAborted();

    const startId = this.requestId + 1;
    const requestPromises: Promise<unknown>[] = [];
    const activeIds = new Set<number>();
    let responseBytes = 0;
    const isHistoryBatch = requests.some(request => isHistoryMethod(request.method));
    const maxResponseBytes = isHistoryBatch
      ? ELECTRUM_MAX_HISTORY_BATCH_RESPONSE_BYTES
      : this.maxBatchResponseBytes;

    const { message, ids } = createBatchMessage(requests, startId);
    this.requestId += requests.length;

    const cleanupBatchEntry = (id: number, entryIsHistory: boolean): void => {
      if (entryIsHistory) this.pendingHistoryCount--;
      activeIds.delete(id);
      if (activeIds.size === 0) {
        options?.signal?.removeEventListener('abort', onAbort);
      }
    };
    const rejectPendingBatch = (reason: unknown): void => {
      const error = reason instanceof Error ? reason : new Error(String(reason));
      if (isHistoryBatch) {
        this.failClosedConnection(error);
        return;
      }
      for (const id of [...activeIds]) {
        const pending = this.pendingRequests.get(id)!;
        this.pendingRequests.delete(id);
        clearTimeout(pending.timeoutId);
        pending.cleanup?.();
        pending.reject(error);
      }
    };
    const onAbort = (): void => rejectPendingBatch(abortError(options!.signal!));
    const accountResponseBytes = (frameBytes: number): void => {
      responseBytes += frameBytes;
      if (responseBytes > maxResponseBytes) {
        throw new ElectrumBatchResponseTooLargeError(
          responseBytes,
          maxResponseBytes,
        );
      }
    };

    for (let i = 0; i < requests.length; i++) {
      const id = ids[i];
      const entryIsHistory = isHistoryMethod(requests[i].method);
      if (entryIsHistory) this.pendingHistoryCount++;
      const promise = new Promise<unknown>((resolve, reject) => {
        const cleanup = (): void => cleanupBatchEntry(id, entryIsHistory);
        const timeoutId = setTimeout(() => {
          const error = new Error(
            `Batch request timeout after ${this.batchRequestTimeoutMs}ms for id ${id}`,
          );
          if (isHistoryBatch) {
            this.failClosedConnection(error);
            return;
          }
          this.pendingRequests.delete(id);
          cleanup();
          log.warn(`Batch request timeout: method=${requests[i].method} id=${id} pendingCount=${this.pendingRequests.size}`);
          reject(error);
        }, this.batchRequestTimeoutMs);

        this.pendingRequests.set(id, {
          resolve,
          reject,
          timeoutId,
          method: requests[i].method,
          params: requests[i].params,
          cleanup,
          accountResponseBytes,
        });
        activeIds.add(id);
      });
      requestPromises.push(promise);
    }

    options?.signal?.addEventListener('abort', onAbort, { once: true });

    log.debug(`Sending batch: count=${requests.length} firstId=${startId} lastId=${this.requestId} pendingCount=${this.pendingRequests.size}`);
    try {
      this.socket!.write(message);
    } catch (error) {
      rejectPendingBatch(error);
      return Promise.all(requestPromises);
    }

    return Promise.all(requestPromises);
  }

  // ===========================================================================
  // PUBLIC API - delegates to publicApi module
  // ===========================================================================

  async getServerVersion(): Promise<{ server: string; protocol: string }> {
    if (this.serverVersion) {
      return this.serverVersion;
    }
    this.serverVersion = await publicApi.getServerVersion(
      (method, params) => this.request(method, params)
    );
    return this.serverVersion;
  }

  async getServerFeatures(): Promise<ElectrumServerFeatures> {
    return publicApi.getServerFeatures(
      (method, params) => this.request(method, params)
    );
  }

  async ping(): Promise<null> {
    return publicApi.ping((method, params) => this.request(method, params));
  }

  async getAddressBalance(address: string): Promise<{ confirmed: number; unconfirmed: number }> {
    return publicApi.getAddressBalance(
      (method, params) => this.request(method, params), address, this.network
    );
  }

  async getAddressHistory(address: string, options?: NodeRequestOptions): Promise<Array<{ tx_hash: string; height: number }>> {
    return publicApi.getAddressHistory(
      (method, params) => this.request(method, params, options), address, this.network
    );
  }

  async getAddressUTXOs(address: string, options?: NodeRequestOptions): Promise<Array<{
    tx_hash: string; tx_pos: number; height: number; value: number;
  }>> {
    return publicApi.getAddressUTXOs(
      (method, params) => this.request(method, params, options), address, this.network
    );
  }

  async getTransaction(txid: string, _verbose: boolean = false, options?: NodeRequestOptions): Promise<TransactionDetails> {
    return publicApi.getTransaction(
      (method, params) => this.request(method, params, options), txid, this.network
    );
  }

  async getRawTransactionEvidence(
    txid: string,
    options?: NodeRequestOptions,
  ): Promise<publicApi.RawTransactionEvidenceDetails> {
    return publicApi.getRawTransactionEvidence(
      (method, params) => this.request(method, params, options),
      txid,
    );
  }

  async broadcastTransaction(rawTx: string): Promise<string> {
    return publicApi.broadcastTransaction(
      (method, params) => this.request(method, params), rawTx
    );
  }

  async estimateFee(blocks: number = 6): Promise<number> {
    return publicApi.estimateFee(
      (method, params) => this.request(method, params), blocks
    );
  }

  async subscribeAddress(address: string): Promise<string | null> {
    return publicApi.subscribeAddress(
      (method, params) => this.request(method, params),
      address, this.network, this.scriptHashToAddress
    );
  }

  unsubscribeAddress(address: string): void {
    publicApi.unsubscribeAddress(address, this.network, this.scriptHashToAddress);
  }

  async subscribeAddressBatch(addresses: string[]): Promise<Map<string, string | null>> {
    return publicApi.subscribeAddressBatch(
      (reqs) => this.batchRequest(reqs),
      addresses, this.network, this.scriptHashToAddress
    );
  }

  async subscribeHeaders(): Promise<{ height: number; hex: string }> {
    const result = await publicApi.subscribeHeaders(
      (method, params) => this.request(method, params)
    );
    this.subscribedHeaders = true;
    return result;
  }

  isSubscribedToHeaders(): boolean {
    return this.subscribedHeaders;
  }

  getSubscribedAddresses(): string[] {
    return Array.from(this.scriptHashToAddress.values());
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Electrum returns varying formats per server implementation
  async getBlockHeader(height: number, options?: NodeRequestOptions): Promise<any> {
    return publicApi.getBlockHeader(
      (method, params) => this.request(method, params, options), height
    );
  }

  async getBlockHeaders(startHeight: number, count: number): Promise<string[]> {
    return publicApi.getBlockHeaders(
      (method, params) => this.request(method, params),
      startHeight,
      count,
    );
  }

  async getBlockHeight(options?: NodeRequestOptions): Promise<number> {
    return publicApi.getBlockHeight(
      (method, params) => this.request(method, params, options)
    );
  }

  async testVerboseSupport(testTxid?: string): Promise<boolean> {
    return publicApi.testVerboseSupport(
      (method, params) => this.request(method, params), testTxid
    );
  }

  async getAddressHistoryBatch(addresses: string[], options?: NodeRequestOptions): Promise<Map<string, Array<{ tx_hash: string; height: number }>>> {
    return publicApi.getAddressHistoryBatch(
      (reqs) => this.batchRequest(reqs, options), addresses, this.network
    );
  }

  async getAddressUTXOsBatch(addresses: string[], options?: NodeRequestOptions): Promise<Map<string, Array<{ tx_hash: string; tx_pos: number; height: number; value: number }>>> {
    return publicApi.getAddressUTXOsBatch(
      (reqs) => this.batchRequest(reqs, options), addresses, this.network
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches NodeClientInterface signature
  async getTransactionsBatch(txids: string[], _verbose: boolean = true, options?: NodeRequestOptions): Promise<Map<string, any>> {
    return publicApi.getTransactionsBatch(
      (reqs) => this.batchRequest(reqs, options),
      (rawTx) => this.decodeRawTransaction(rawTx),
      txids,
      options,
    );
  }


  async getRawTransactionEvidenceBatch(
    txids: string[],
    options?: NodeRequestOptions,
  ): Promise<Map<string, publicApi.RawTransactionEvidenceDetails>> {
    return publicApi.getRawTransactionEvidenceBatch(
      reqs => this.batchRequest(reqs, options),
      txids,
      options,
    );
  }
}

export { ElectrumClient };
export default ElectrumClient;
