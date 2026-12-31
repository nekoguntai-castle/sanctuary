/**
 * Price Feed Service
 *
 * Aggregates Bitcoin price data from multiple sources using the
 * ProviderRegistry pattern with caching and fallback mechanisms.
 *
 * Uses the System 2 priceCache (ICacheService) for all caching.
 * Stale fallback is implemented via a separate long-TTL cache entry
 * that persists even after the primary entry expires.
 */

import { ProviderRegistry } from "../../providers";
import { getDistributedEventBus } from "../../infrastructure";
import { SystemSettingKeys } from "../../repositories/systemSettingRepository";
import { createLogger } from "../../utils/logger";
import { getErrorMessage } from "../../utils/errors";
import { singleFlight } from "../../utils/async";
import { priceCache, CacheTTL } from "../cache";
import {
  createPriceProviderRegistry,
  initializePriceProviders,
  getAllSupportedCurrencies,
  getProvidersForCurrency,
  createKnownPriceProvider,
  DEFAULT_ENABLED_PRICE_PROVIDER_NAMES,
  getKnownPriceProviderInfosForEnabled,
  type PriceProviderName,
} from "./providers";
import {
  readPersistedPriceProviderConfig,
  readPriceCacheDurationMs,
  readPriceProviderConfig,
  setPriceProviderEnabled as persistPriceProviderEnabled,
  writePriceCacheDurationMs,
} from "./providerSettings";
import type {
  IPriceProvider,
  IPriceProviderWithHistory,
  PriceData,
  AggregatedPrice,
  PriceProviderInfo,
  PriceProviderTestResult,
  PriceHistoryPoint,
} from "./types";
import { hasHistoricalSupport } from "./types";
import {
  HISTORICAL_UNAVAILABLE_TTL_SEC,
  HistoricalPriceMapUnsupportedError,
  HistoricalPriceUnavailableError,
  assertNonEmptyPriceMap,
  isHistoricalPassThroughError,
  normalizeCurrencyCode,
  resolveHistoricalCurrencyPrice,
  resolveSupportedCurrency,
  toHistoricalUtcDay,
  utcDayLabel,
} from "./historicalLookup";

const log = createLogger("PRICE:SVC");

/**
 * Stale TTL multiplier: stale fallback entries live 10x longer than fresh entries.
 * For btcPrice (60s), stale lives 600s (10 min).
 * For priceHistory (3600s), stale lives 36000s (~10 hr).
 */
const STALE_TTL_MULTIPLIER = 10;

/** Cache key prefix for stale fallback entries */
const STALE_PREFIX = "stale:";

/** Wrapper for data stored in the price history / historical caches */
interface CachedHistorical {
  price: number;
  prices?: PriceHistoryPoint[];
  provider: string;
  currency: string;
}

/** How often a process re-checks the persisted provider config. */
const PROVIDER_CONFIG_REFRESH_MS = 30_000;

function sameProviderSet(
  a: readonly PriceProviderName[],
  b: readonly PriceProviderName[],
): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((name) => set.has(name));
}

class PriceService {
  private cacheDurationSec: number = CacheTTL.btcPrice; // 60 seconds default
  private registry: ProviderRegistry<IPriceProvider>;
  private initialized = false;
  private initializationRequests = new Map<string, Promise<void>>();
  /** Bumped by reload and shutdown so a slower in-flight initialization yields. */
  private lifecycleGeneration = 0;
  private enabledProviderNames: PriceProviderName[] = [
    ...DEFAULT_ENABLED_PRICE_PROVIDER_NAMES,
  ];
  private registryReload: Promise<void> = Promise.resolve();
  /** When this process last compared its providers with the persisted config. */
  private providerConfigCheckedAt = 0;
  private providerConfigRefreshes = new Map<string, Promise<void>>();
  private providerPriceRequests = new Map<string, Promise<PriceData>>();
  private aggregatedPriceRequests = new Map<string, Promise<AggregatedPrice>>();
  private historicalPriceRequests = new Map<
    string,
    Promise<Record<string, number>>
  >();
  private priceHistoryRequests = new Map<string, Promise<PriceHistoryPoint[]>>();
  private unsubscribeConfigChange: (() => void) | null = null;

  constructor() {
    this.registry = createPriceProviderRegistry();
  }

  private applyCacheDurationMs(durationMs: number | null): void {
    if (durationMs !== null && Number.isFinite(durationMs) && durationMs > 0) {
      this.cacheDurationSec = Math.max(1, Math.round(durationMs / 1000));
    } else if (durationMs === null) {
      this.cacheDurationSec = CacheTTL.btcPrice;
    }
  }

  private registerConfigChangeListener(): void {
    if (this.unsubscribeConfigChange) return;
    const bus = getDistributedEventBus();
    if (typeof bus.onRemote !== "function") return;
    this.unsubscribeConfigChange = bus.onRemote("system:config.changed", (event) => {
      if (event.key !== SystemSettingKeys.PRICE_CACHE_DURATION_MS) return;
      const parsed = Number(event.newValue);
      this.applyCacheDurationMs(Number.isFinite(parsed) ? parsed : null);
    });
  }

  /**
   * Initialize the price service and register all providers
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    // Every concurrent first caller would otherwise create and health-check its
    // own provider instances, each with its own rate-limit cooldown.
    await singleFlight(this.initializationRequests, "initialize", () =>
      this.initializeProviders(),
    );
  }

  private async initializeProviders(): Promise<void> {
    const generation = this.lifecycleGeneration;
    const registry = this.registry;
    const [config, persistedDurationMs] = await Promise.all([
      readPriceProviderConfig(),
      readPriceCacheDurationMs(),
    ]);
    await initializePriceProviders(registry, config.enabled);
    if (generation !== this.lifecycleGeneration) {
      // A reload replaced this registry, or shutdown closed it, while it was
      // being filled. Drop what was registered and keep the newer state.
      await registry.shutdown();
      return;
    }
    this.applyCacheDurationMs(persistedDurationMs);
    this.enabledProviderNames = config.enabled;
    this.initialized = true;
    this.providerConfigCheckedAt = Date.now();
    this.registerConfigChangeListener();
    log.info("Price service initialized with provider registry");
  }

  /**
   * Ensure service is initialized
   */
  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
      return;
    }
    await this.refreshProvidersIfStale();
  }

  /**
   * Admin toggles reload only the process that served them. Every other
   * process (worker, other API replicas) converges here by re-reading the
   * persisted config at most once per interval.
   */
  private async refreshProvidersIfStale(): Promise<void> {
    if (Date.now() - this.providerConfigCheckedAt < PROVIDER_CONFIG_REFRESH_MS) return;
    await singleFlight(this.providerConfigRefreshes, "refresh", () =>
      this.refreshProvidersFromPersistedConfig(),
    );
  }

  private async refreshProvidersFromPersistedConfig(): Promise<void> {
    const generation = this.lifecycleGeneration;
    const [config, persistedDurationMs] = await Promise.all([
      readPersistedPriceProviderConfig(),
      readPriceCacheDurationMs(),
    ]);
    this.providerConfigCheckedAt = Date.now();
    // A reload in this process (e.g. an admin toggle) landed during the read:
    // its config is newer than what was just read, so keep it.
    if (generation !== this.lifecycleGeneration) return;
    this.applyCacheDurationMs(persistedDurationMs);
    if (!config || sameProviderSet(config.enabled, this.enabledProviderNames)) return;
    log.info("Price provider config changed in another process; reloading", {
      providers: config.enabled,
    });
    try {
      await this.reloadProviders(config.enabled);
    } catch (error) {
      log.warn("Price provider refresh failed; keeping current providers", {
        error: getErrorMessage(error),
      });
    }
  }

  async reloadProviders(enabledProviderNames?: PriceProviderName[]): Promise<void> {
    const [config, persistedDurationMs] = await Promise.all([
      enabledProviderNames
        ? Promise.resolve({ enabled: enabledProviderNames })
        : readPriceProviderConfig(),
      enabledProviderNames ? Promise.resolve(undefined) : readPriceCacheDurationMs(),
    ]);
    if (persistedDurationMs !== undefined) {
      this.applyCacheDurationMs(persistedDurationMs);
    }
    const reload = this.registryReload.then(
      () => this.replaceRegistry(config.enabled),
      () => this.replaceRegistry(config.enabled),
    );

    this.registryReload = reload.catch(() => undefined);
    await reload;
  }

  private async replaceRegistry(
    enabledProviderNames: readonly PriceProviderName[],
  ): Promise<void> {
    const nextRegistry = createPriceProviderRegistry();
    await initializePriceProviders(nextRegistry, enabledProviderNames);

    const previousRegistry = this.registry;
    this.lifecycleGeneration += 1;
    this.registry = nextRegistry;
    this.enabledProviderNames = [...enabledProviderNames];
    this.initialized = true;
    this.providerConfigCheckedAt = Date.now();
    this.clearInFlightRequests();
    try {
      await this.clearCache();
    } finally {
      await previousRegistry.shutdown();
    }

    log.info("Price providers reloaded", {
      providers: this.enabledProviderNames,
    });
  }

  async setProviderEnabled(
    providerName: string,
    enabled: boolean,
    updatedBy: string | null = null,
  ): Promise<PriceProviderInfo[]> {
    const config = await persistPriceProviderEnabled(
      providerName,
      enabled,
      updatedBy,
    );
    await this.reloadProviders(config.enabled);
    return this.getProviderDiagnostics();
  }

  /**
   * Get current Bitcoin price with fallback and caching
   */
  async getPrice(
    currency: string = "USD",
    useCache: boolean = true,
  ): Promise<AggregatedPrice> {
    await this.ensureInitialized();

    const cacheKey = `current:${currency.toUpperCase()}`;

    // Check cache first
    if (useCache) {
      const cached = await priceCache.get<PriceData>(cacheKey);
      if (cached) {
        return {
          price: cached.price,
          currency: cached.currency,
          sources: [cached],
          median: cached.price,
          average: cached.price,
          timestamp: cached.timestamp,
          cached: true,
          change24h: cached.change24h,
        };
      }
    }

    // Concurrent reads of one currency share a single provider fan-out
    return singleFlight(this.aggregatedPriceRequests, cacheKey, () =>
      this.fetchAggregatedPrice(currency, cacheKey),
    );
  }

  /**
   * Fetch and aggregate a price from the providers (cache already checked)
   */
  private async fetchAggregatedPrice(
    currency: string,
    cacheKey: string,
  ): Promise<AggregatedPrice> {
    // Get providers that support this currency
    const healthyProviders = await getProvidersForCurrency(
      this.registry,
      currency,
    );

    // Check if ANY provider supports this currency (even if unhealthy)
    const allProviders = this.registry
      .getAll()
      .filter((p) => p.supportsCurrency(currency));

    if (allProviders.length === 0) {
      throw new Error(`Currency ${currency} is not supported by any provider`);
    }

    // If no healthy providers, try all providers that support the currency
    // This gives circuit breakers a chance to recover
    const providersToTry =
      healthyProviders.length > 0 ? healthyProviders : allProviders;

    if (healthyProviders.length === 0) {
      log.warn("No healthy providers, attempting recovery", {
        currency,
        unhealthyProviders: allProviders.map((p) => p.name),
      });
    }

    // Fetch from available providers
    const results = await this.fetchFromProviders(providersToTry, currency);

    if (results.length === 0) {
      // Try stale cache as fallback (longer-lived entry)
      const stale = await priceCache.get<PriceData>(
        `${STALE_PREFIX}${cacheKey}`,
      );
      if (stale) {
        log.warn("Using stale cached price due to provider failures", {
          currency,
        });
        return {
          price: stale.price,
          currency: stale.currency,
          sources: [stale],
          median: stale.price,
          average: stale.price,
          timestamp: stale.timestamp,
          cached: true,
          stale: true,
          change24h: stale.change24h,
        };
      }
      log.error("All price providers failed", {
        currency,
        triedProviders: providersToTry.map((p) => p.name),
      });
      throw new Error(
        `All price providers are unavailable for ${currency}. Providers tried: ${providersToTry.map((p) => p.name).join(", ")}`,
      );
    }

    // Calculate aggregated price
    const prices = results.map((r) => r.price);
    const average = prices.reduce((sum, p) => sum + p, 0) / prices.length;
    const median = this.calculateMedian(prices);

    // Get 24h change from any provider that has it (prefer CoinGecko, then any other)
    const change24hSource =
      results.find(
        (r) => r.provider === "coingecko" && r.change24h !== undefined,
      ) || results.find((r) => r.change24h !== undefined);
    const change24h = change24hSource?.change24h;

    const aggregated: AggregatedPrice = {
      price: median,
      currency: currency.toUpperCase(),
      sources: results,
      median,
      average,
      timestamp: new Date(),
      cached: false,
      change24h,
    };

    // Cache the aggregated median (preserving change24h metadata from a provider that supplied it)
    const sourceToCache = change24hSource || results[0];
    const entryToCache: PriceData = {
      ...sourceToCache,
      price: median,
      change24h,
    };
    await this.setCacheEntry(cacheKey, entryToCache, this.cacheDurationSec);

    return aggregated;
  }

  /**
   * Get price from specific provider
   */
  async getPriceFrom(
    providerName: string,
    currency: string = "USD",
  ): Promise<PriceData> {
    await this.ensureInitialized();

    const normalizedCurrency = currency.toUpperCase();
    const normalizedProviderName = providerName.trim().toLowerCase();
    const cacheKey = `current:${normalizedProviderName}:${normalizedCurrency}`;
    const cached = await priceCache.get<PriceData>(cacheKey);
    if (cached) return cached;

    return singleFlight(this.providerPriceRequests, cacheKey, () =>
      this.fetchPriceFromProvider(
        normalizedProviderName,
        normalizedCurrency,
        cacheKey,
      ),
    );
  }

  private async fetchPriceFromProvider(
    providerName: string,
    currency: string,
    cacheKey: string,
  ): Promise<PriceData> {
    const provider = this.registry.get(providerName);

    if (!provider) {
      throw new Error(`Provider ${providerName} not found`);
    }

    if (!provider.supportsCurrency(currency)) {
      throw new Error(
        `Provider ${providerName} does not support currency ${currency}`,
      );
    }

    const price = await provider.getPrice(currency);
    await this.setCacheEntry(cacheKey, price, this.cacheDurationSec);
    return price;
  }

  /**
   * Fetch price from multiple providers in parallel
   */
  private async fetchFromProviders(
    providers: IPriceProvider[],
    currency: string,
  ): Promise<PriceData[]> {
    const promises = providers.map(async (provider) => {
      try {
        return await provider.getPrice(currency);
      } catch (error) {
        log.debug(`Failed to fetch from ${provider.name}`, {
          error: getErrorMessage(error),
        });
        return null;
      }
    });

    const results = await Promise.all(promises);
    return results.filter((r): r is PriceData => r !== null);
  }

  /**
   * Get prices for multiple currencies at once
   */
  async getPrices(
    currencies: string[],
  ): Promise<Record<string, AggregatedPrice>> {
    const promises = currencies.map(async (currency) => {
      try {
        const price = await this.getPrice(currency);
        return { currency, price };
      } catch (error) {
        log.error(`Failed to get price for ${currency}`, {
          error: getErrorMessage(error),
        });
        return null;
      }
    });

    const results = await Promise.all(promises);
    const priceMap: Record<string, AggregatedPrice> = {};

    for (const result of results) {
      if (result) {
        priceMap[result.currency] = result.price;
      }
    }

    return priceMap;
  }

  /**
   * Convert satoshis to fiat
   */
  async convertToFiat(sats: number, currency: string = "USD"): Promise<number> {
    const priceData = await this.getPrice(currency);
    const btc = sats / 100000000;
    return btc * priceData.price;
  }

  /**
   * Convert fiat to satoshis
   */
  async convertToSats(
    amount: number,
    currency: string = "USD",
  ): Promise<number> {
    const priceData = await this.getPrice(currency);
    const btc = amount / priceData.price;
    return Math.round(btc * 100000000);
  }

  /**
   * Get historical price for a specific date.
   *
   * One upstream call per UTC day serves every currency: the day's whole
   * price map is single-flighted and cached by date, and each caller resolves
   * its own currency from it.
   */
  async getHistoricalPrice(
    currency: string = "USD",
    date: Date,
  ): Promise<number> {
    await this.ensureInitialized();

    const code = normalizeCurrencyCode(currency);
    const day = toHistoricalUtcDay(date);

    try {
      const priceMap = await this.getHistoricalPriceMap(day);
      // Per caller, outside the date-keyed shared promise
      return resolveHistoricalCurrencyPrice(priceMap, code);
    } catch (error) {
      if (isHistoricalPassThroughError(error)) throw error;
      log.error("Failed to fetch historical price", {
        error: getErrorMessage(error),
      });
      throw new Error(
        `Failed to fetch historical price: ${getErrorMessage(error)}`,
      );
    }
  }

  private async getHistoricalPriceMap(
    day: Date,
  ): Promise<Record<string, number>> {
    const dayLabel = utcDayLabel(day);
    const cacheKey = `historical:${dayLabel}`;
    const cached = await priceCache.get<Record<string, number>>(cacheKey);
    if (cached) {
      log.debug(`Using cached historical prices for ${dayLabel}`);
      return cached;
    }
    if (await priceCache.get<boolean>(`${cacheKey}:unavailable`)) {
      throw new HistoricalPriceUnavailableError(dayLabel);
    }

    return singleFlight(this.historicalPriceRequests, cacheKey, () =>
      this.fetchHistoricalPriceMap(day, cacheKey),
    );
  }

  private async fetchHistoricalPriceMap(
    day: Date,
    cacheKey: string,
  ): Promise<Record<string, number>> {
    const provider = await this.getHistoricalProvider();
    if (!provider) {
      throw new Error("No provider available with historical price support");
    }
    if (!provider.getHistoricalPriceMap) {
      throw new HistoricalPriceMapUnsupportedError(provider.name);
    }

    const priceMap = await provider
      .getHistoricalPriceMap(day)
      .then((map) => assertNonEmptyPriceMap(map, utcDayLabel(day)))
      .catch(async (error: unknown) => {
        if (error instanceof HistoricalPriceUnavailableError) {
          await priceCache.set(
            `${cacheKey}:unavailable`,
            true,
            HISTORICAL_UNAVAILABLE_TTL_SEC,
          );
        }
        throw error;
      });

    await priceCache.set(cacheKey, priceMap, CacheTTL.priceHistory);
    log.debug(`Fetched historical prices from ${provider.name}`, {
      day: utcDayLabel(day),
    });
    return priceMap;
  }

  /**
   * Get price history over a date range
   */
  async getPriceHistory(
    currency: string = "USD",
    days: number = 30,
  ): Promise<PriceHistoryPoint[]> {
    await this.ensureInitialized();

    // A missing history provider is a server state, not a bad currency: report
    // it before the allowlist so it matches /price/historical (500, not 400).
    const historyProvider = this.registry.getAll().find(hasHistoricalSupport);
    if (!historyProvider) {
      throw new Error("No provider available with price history support");
    }

    // Static allowlist before any health check or upstream request
    const code = resolveSupportedCurrency(currency, historyProvider);
    const cacheKey = `history:${code}:${days}d`;

    try {
      const cached = await priceCache.get<CachedHistorical>(cacheKey);

      if (cached && cached.prices) {
        log.debug(`Using cached price history for ${code} (${days} days)`);
        return cached.prices;
      }

      return await singleFlight(this.priceHistoryRequests, cacheKey, () =>
        this.fetchPriceHistory(code, days, cacheKey),
      );
    } catch (error) {
      if (isHistoricalPassThroughError(error)) throw error;
      log.error("Failed to fetch price history", {
        error: getErrorMessage(error),
      });
      throw new Error(
        `Failed to fetch price history: ${getErrorMessage(error)}`,
      );
    }
  }

  private async fetchPriceHistory(
    currency: string,
    days: number,
    cacheKey: string,
  ): Promise<PriceHistoryPoint[]> {
    const provider = await this.getHistoricalProvider();

    if (!provider) {
      throw new Error("No provider available with price history support");
    }

    const priceHistory = await provider.getPriceHistory(days, currency);

    await priceCache.set<CachedHistorical>(
      cacheKey,
      {
        provider: "coingecko",
        price: priceHistory[priceHistory.length - 1]?.price || 0,
        currency,
        prices: priceHistory,
      },
      CacheTTL.priceHistory,
    );

    log.debug(`Fetched price history: ${priceHistory.length} data points`);

    return priceHistory;
  }

  /**
   * Get a provider that supports historical data
   */
  private async getHistoricalProvider(): Promise<IPriceProviderWithHistory | null> {
    const providers = this.registry.getAll();

    for (const provider of providers) {
      if (hasHistoricalSupport(provider)) {
        const healthy = await provider.healthCheck();
        if (healthy) {
          return provider;
        }
      }
    }

    return null;
  }

  /**
   * Get cache statistics
   *
   * Returns stats from the shared System 2 priceCache namespace.
   */
  getCacheStats(): { size: number; entries: string[] } {
    const stats = priceCache.getStats();
    return {
      size: stats.size,
      entries: [],
    };
  }

  /**
   * Clear cache locally and broadcast distributed invalidation so sibling
   * replicas and the worker drop their in-memory price entries too.
   */
  async clearCache(): Promise<void> {
    await priceCache.clear();
    getDistributedEventBus().emit("cache:invalidated", { scope: "price" });
  }

  /**
   * Set cache duration (in seconds for System 2 cache) and persist across replicas.
   *
   * Note: Duration is in milliseconds for API compatibility but stored in seconds.
   */
  async setCacheDuration(ms: number): Promise<void> {
    const previousMs = this.cacheDurationSec * 1000;
    const nextSec = Math.max(1, Math.round(ms / 1000));
    const normalizedMs = nextSec * 1000;
    this.cacheDurationSec = nextSec;
    try {
      await writePriceCacheDurationMs(normalizedMs);
    } catch (error) {
      log.warn("Failed to persist price cache duration setting", {
        error: getErrorMessage(error),
      });
    }
    getDistributedEventBus().emit("system:config.changed", {
      key: SystemSettingKeys.PRICE_CACHE_DURATION_MS,
      previousValue: String(previousMs),
      newValue: String(normalizedMs),
      changedBy: "price-service",
    });
  }

  /**
   * Get supported currencies across all providers
   */
  async getSupportedCurrencies(): Promise<string[]> {
    await this.ensureInitialized();
    return getAllSupportedCurrencies(this.registry);
  }

  /**
   * Get list of available providers
   */
  async getProviders(): Promise<string[]> {
    await this.ensureInitialized();
    return this.registry.getAll().map((p) => p.name);
  }

  /**
   * List known price providers with current enablement.
   */
  async getProviderDiagnostics(): Promise<PriceProviderInfo[]> {
    await this.ensureInitialized();
    return getKnownPriceProviderInfosForEnabled(this.enabledProviderNames);
  }

  /**
   * Run a one-off test against a known provider.
   */
  async testProvider(
    providerName: string,
    currency: string = "USD",
  ): Promise<PriceProviderTestResult> {
    await this.ensureInitialized();
    const provider = createKnownPriceProvider(providerName, {
      registerCircuitBreaker: false,
    });
    const normalizedCurrency = currency.toUpperCase();
    const startedAt = Date.now();

    if (!provider) {
      return {
        provider: providerName.trim().toLowerCase(),
        enabled: false,
        ok: false,
        currency: normalizedCurrency,
        latencyMs: 0,
        error: `Unknown price provider: ${providerName}`,
      };
    }

    try {
      const price = provider.testPrice
        ? await provider.testPrice(normalizedCurrency)
        : await provider.getPrice(normalizedCurrency);
      return {
        provider: provider.name,
        enabled: this.isProviderEnabled(provider.name),
        ok: true,
        currency: price.currency,
        latencyMs: Date.now() - startedAt,
        price: price.price,
        timestamp: price.timestamp,
      };
    } catch (error) {
      return {
        provider: provider.name,
        enabled: this.isProviderEnabled(provider.name),
        ok: false,
        currency: normalizedCurrency,
        latencyMs: Date.now() - startedAt,
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * Run one-off tests against every known price provider.
   */
  async testAllProviders(
    currency: string = "USD",
  ): Promise<PriceProviderTestResult[]> {
    await this.ensureInitialized();
    const diagnostics = await this.getProviderDiagnostics();

    return Promise.all(
      diagnostics.map((provider) => this.testProvider(provider.name, currency)),
    );
  }

  /**
   * Health check - provider connectivity from the registry's TTL health cache.
   * Backs the public /price/health route, so it must not probe providers per call.
   */
  async healthCheck(): Promise<{
    healthy: boolean;
    providers: Record<string, boolean>;
  }> {
    await this.ensureInitialized();

    const health = await this.registry.getCachedHealth();
    const results: Record<string, boolean> = {};

    for (const status of health.providers) {
      results[status.name] = status.healthy;
    }

    return {
      healthy: health.healthyProviders > 0,
      providers: results,
    };
  }

  /**
   * Shutdown the service
   */
  async shutdown(): Promise<void> {
    this.lifecycleGeneration += 1;
    if (this.unsubscribeConfigChange) {
      this.unsubscribeConfigChange();
      this.unsubscribeConfigChange = null;
    }
    await this.registry.shutdown();
    this.initialized = false;
    this.clearInFlightRequests();
    log.info("Price service shut down");
  }

  private clearInFlightRequests(): void {
    this.initializationRequests.clear();
    this.providerPriceRequests.clear();
    this.aggregatedPriceRequests.clear();
    this.historicalPriceRequests.clear();
    this.priceHistoryRequests.clear();
  }

  /**
   * Store a cache entry with both a fresh TTL and a longer-lived stale fallback.
   * The stale entry allows graceful degradation when all providers are down.
   */
  private async setCacheEntry<T>(
    key: string,
    data: T,
    ttlSeconds: number,
  ): Promise<void> {
    await Promise.all([
      priceCache.set(key, data, ttlSeconds),
      priceCache.set(
        `${STALE_PREFIX}${key}`,
        data,
        ttlSeconds * STALE_TTL_MULTIPLIER,
      ),
    ]);
  }

  private calculateMedian(values: number[]): number {
    if (values.length === 0) return 0;

    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);

    if (sorted.length % 2 === 0) {
      return (sorted[middle - 1] + sorted[middle]) / 2;
    }

    return sorted[middle];
  }

  private isProviderEnabled(providerName: string): boolean {
    return getKnownPriceProviderInfosForEnabled(this.enabledProviderNames).some(
      (provider) => provider.name === providerName && provider.enabled,
    );
  }
}

// Singleton instance
let priceService: PriceService | null = null;

/**
 * Get price service instance
 */
export function getPriceService(): PriceService {
  if (!priceService) {
    priceService = new PriceService();
  }
  return priceService;
}

export default PriceService;
export type {
  PriceData,
  AggregatedPrice,
  PriceProviderInfo,
  PriceProviderTestResult,
  PriceHistoryPoint,
  IPriceProvider,
};
