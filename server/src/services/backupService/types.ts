/**
 * Backup Service Types
 *
 * Shared interfaces and type definitions for the backup service module.
 */

/** Generic record shape for backup serialization (Prisma rows, JSON objects) */
export type BackupRecord = Record<string, unknown>;

export interface BackupTablePolicyRef {
  version: string;
  hash: string;
}

/**
 * Backup metadata
 */
export interface BackupMeta {
  version: string;           // Backup format version
  appVersion: string;        // Sanctuary app version
  schemaVersion: number;     // Database schema version
  createdAt: string;         // ISO timestamp
  createdBy: string;         // Admin username
  description?: string;      // Optional description
  includesCache: boolean;    // Whether cache tables are included
  recordCounts: Record<string, number>; // Per-table record counts
  tablePolicy?: BackupTablePolicyRef; // Required for complete-format backups
  /**
   * Key check value of the instance that wrote the backup (non-secret; see
   * utils/encryption). Lets restore report a different ENCRYPTION_KEY up front.
   * Absent on backups written before it existed.
   */
  encryptionKeyCheck?: string;
}

/**
 * Complete backup structure
 */
export interface SanctuaryBackup {
  meta: BackupMeta;
  data: Record<string, BackupRecord[]>;
}

/**
 * Backup creation options
 */
export interface BackupOptions {
  includeCache?: boolean;
  description?: string;
  /** Cooperative cancellation checked between completed table exports. */
  signal?: AbortSignal;
}

/**
 * Validation result
 */
export interface ValidationResult {
  valid: boolean;
  issues: string[];      // Critical issues (prevent restore)
  warnings: string[];    // Non-critical warnings
  info: {
    createdAt: string;
    appVersion: string;
    schemaVersion: number;
    totalRecords: number;
    tables: string[];
  };
}

/**
 * Restore result
 */
export interface RestoreResult {
  success: boolean;
  tablesRestored: number;
  recordsRestored: number;
  warnings: string[];
  /** Required on every return path; true only after the destructive restore transaction has committed. */
  committed: boolean;
  /** Legacy API response field: false before commit, true after commit; retained for backup clients. */
  cacheInvalidated: boolean;
  /** Legacy API response field: false before commit, true after commit, independent of feature runtime recovery. */
  accessCacheReconciled: boolean;
  /** Feature snapshot installation, publication, and live-participant acknowledgement outcome. */
  featureRuntimeReconciled: boolean;
  error?: string;
}

/**
 * Backup migration function
 */
export interface BackupMigration {
  fromVersion: number;
  toVersion: number;
  migrate: (backup: SanctuaryBackup) => SanctuaryBackup;
}
