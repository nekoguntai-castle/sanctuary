import prisma from '../models/prisma';
import type { PrismaTxClient } from '../models/prisma';
import { Prisma, type WebhookDelivery, type WebhookEndpoint } from '../generated/prisma/client';
import {
  WEBHOOK_AUTH_TYPE_NONE,
  WEBHOOK_PAYLOAD_PROFILE_GENERIC,
} from '@sanctuary/shared/constants/webhooks';

export interface CreateWebhookEndpointInput {
  walletId: string;
  name: string;
  enabled?: boolean;
  url: string;
  eventTypes: string[];
  filters?: Prisma.InputJsonValue | null;
  payloadProfile?: string;
  authType?: string;
  secretEncrypted?: string | null;
  headerConfig?: Prisma.InputJsonValue | null;
  profileConfig?: Prisma.InputJsonValue | null;
  retryConfig?: Prisma.InputJsonValue | null;
  maxAttempts?: number;
  failureNotificationEnabled?: boolean;
  createdByUserId?: string | null;
}

export type UpdateWebhookEndpointInput = Partial<Omit<
  CreateWebhookEndpointInput,
  'walletId' | 'createdByUserId'
>>;

export type BuildWebhookEndpointUpdate = (
  currentEndpoint: WebhookEndpoint,
) => UpdateWebhookEndpointInput;

export interface CreateWebhookDeliveryInput {
  endpointId: string;
  walletId: string;
  expectedUrl: string;
  expectedSecretEncrypted: string | null;
  eventId: string;
  eventType: string;
  payloadProfile: string;
  targetUrl: string;
  eventPayload: Prisma.InputJsonValue;
  requestBody?: Prisma.InputJsonValue | null;
  requestBodyHash?: string | null;
}

/** Expected enqueue admission result; endpoint unavailability or rotation is a normal refusal. */
export type CreateWebhookDeliveryResult =
  | { accepted: true; delivery: WebhookDelivery }
  | { accepted: false; reason: 'endpoint_unavailable' | 'endpoint_identity_changed' };

export interface MarkDeliveryFailedInput {
  deliveryId: string;
  expectedAttempt: number;
  leaseToken: string;
  statusCode?: number | null;
  error: string;
  nextAttemptAt: Date;
  requestBody?: Prisma.InputJsonValue | null;
  requestBodyHash?: string | null;
  requestHeadersRedacted?: Prisma.InputJsonValue | null;
  responseBodyHash?: string | null;
}

export interface MarkDeliveryDeadInput {
  deliveryId: string;
  expectedAttempt: number;
  leaseToken: string;
  statusCode?: number | null;
  error: string;
  requestBody?: Prisma.InputJsonValue | null;
  requestBodyHash?: string | null;
  requestHeadersRedacted?: Prisma.InputJsonValue | null;
  responseBodyHash?: string | null;
}

export interface ClaimDeliveryAttemptInput {
  deliveryId: string;
  expectedAttempt: number;
  leaseToken: string;
  now: Date;
  leaseExpiresAt: Date;
}

export async function listEndpoints(walletId: string): Promise<WebhookEndpoint[]> {
  return prisma.webhookEndpoint.findMany({
    where: { walletId },
    orderBy: [{ enabled: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function findEndpointForWallet(
  walletId: string,
  endpointId: string,
): Promise<WebhookEndpoint | null> {
  return prisma.webhookEndpoint.findFirst({
    where: { id: endpointId, walletId },
  });
}

export async function findEndpointById(endpointId: string): Promise<WebhookEndpoint | null> {
  return prisma.webhookEndpoint.findUnique({ where: { id: endpointId } });
}

export async function findEnabledEndpointsForEvent(
  walletId: string,
  eventType: string,
): Promise<WebhookEndpoint[]> {
  return prisma.webhookEndpoint.findMany({
    where: {
      walletId,
      enabled: true,
      OR: [
        { eventTypes: { has: eventType } },
        { eventTypes: { has: '*' } },
        { eventTypes: { has: wildcardEventType(eventType) } },
      ],
    },
    orderBy: { createdAt: 'asc' },
  });
}

export async function createEndpoint(
  input: CreateWebhookEndpointInput,
): Promise<WebhookEndpoint> {
  return prisma.webhookEndpoint.create({
    data: {
      walletId: input.walletId,
      name: input.name,
      enabled: input.enabled ?? true,
      url: input.url,
      eventTypes: input.eventTypes,
      filters: toNullableJsonValue(input.filters),
      payloadProfile: input.payloadProfile ?? WEBHOOK_PAYLOAD_PROFILE_GENERIC,
      authType: input.authType ?? WEBHOOK_AUTH_TYPE_NONE,
      secretEncrypted: input.secretEncrypted ?? null,
      headerConfig: toNullableJsonValue(input.headerConfig),
      profileConfig: toNullableJsonValue(input.profileConfig),
      retryConfig: toNullableJsonValue(input.retryConfig),
      maxAttempts: input.maxAttempts ?? 5,
      failureNotificationEnabled: input.failureNotificationEnabled ?? true,
      createdByUserId: input.createdByUserId ?? null,
    },
  });
}

/**
 * Structured retirement reason stored on WebhookDelivery.retiredReason.
 */
export const WEBHOOK_DELIVERY_RETIRED_ENDPOINT_CHANGED = 'endpoint_identity_changed';
export const WEBHOOK_DELIVERY_RETIRED_BACKUP_RESTORE = 'backup_restore';

/**
 * Reason recorded on deliveries retired because their endpoint was repointed.
 */
export const DELIVERY_ENDPOINT_CHANGED_REASON =
  'Endpoint destination or signing secret changed before this delivery completed';

export async function updateEndpoint(
  walletId: string,
  endpointId: string,
  buildUpdate: BuildWebhookEndpointUpdate,
  shouldRetirePendingDeliveries?: (existing: WebhookEndpoint) => boolean,
): Promise<WebhookEndpoint | null> {
  // Lock before reading so concurrent hidden-header deltas merge from the latest
  // committed config instead of losing rotations or reviving deleted credentials.
  return prisma.$transaction(async tx => {
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id"
      FROM "webhook_endpoints"
      WHERE "id" = ${endpointId} AND "walletId" = ${walletId}
      FOR NO KEY UPDATE
    `);
    if (lockedRows.length === 0) return null;

    const existing = await tx.webhookEndpoint.findUniqueOrThrow({ where: { id: endpointId } });
    const retirePending = shouldRetirePendingDeliveries?.(existing) ?? false;
    const updated = await updateEndpointRow(tx, endpointId, buildUpdate(existing), retirePending);

    if (retirePending) {
      // A delivery records an event that already happened. Sending it to a
      // destination the operator has since repointed — or signing it with a
      // secret they have since rotated — delivers that event somewhere it was
      // never enqueued for. Incrementing identityVersion also invalidates
      // manual replay of historical delivered rows without mutating their
      // status, while retiring pending/failed/dead rows in the same transaction.
      await tx.webhookDelivery.updateMany({
        where: { endpointId, status: { in: ['pending', 'failed', 'dead'] } },
        data: {
          status: 'dead',
          retiredReason: WEBHOOK_DELIVERY_RETIRED_ENDPOINT_CHANGED,
          nextAttemptAt: null,
          attemptLeaseToken: null,
          attemptLeaseExpiresAt: null,
          lastError: DELIVERY_ENDPOINT_CHANGED_REASON,
        },
      });
    }

    return updated;
  });
}

function updateEndpointRow(
  tx: PrismaTxClient,
  endpointId: string,
  input: UpdateWebhookEndpointInput,
  incrementIdentityVersion: boolean,
): Promise<WebhookEndpoint> {
  return tx.webhookEndpoint.update({
    where: { id: endpointId },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(incrementIdentityVersion ? { identityVersion: { increment: 1 } } : {}),
      ...(input.eventTypes !== undefined ? { eventTypes: input.eventTypes } : {}),
      ...(input.filters !== undefined ? { filters: toNullableJsonValue(input.filters) } : {}),
      ...(input.payloadProfile !== undefined ? { payloadProfile: input.payloadProfile } : {}),
      ...(input.authType !== undefined ? { authType: input.authType } : {}),
      ...(input.secretEncrypted !== undefined ? { secretEncrypted: input.secretEncrypted } : {}),
      ...(input.headerConfig !== undefined ? { headerConfig: toNullableJsonValue(input.headerConfig) } : {}),
      ...(input.profileConfig !== undefined ? { profileConfig: toNullableJsonValue(input.profileConfig) } : {}),
      ...(input.retryConfig !== undefined ? { retryConfig: toNullableJsonValue(input.retryConfig) } : {}),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.failureNotificationEnabled !== undefined
        ? { failureNotificationEnabled: input.failureNotificationEnabled }
        : {}),
    },
  });
}

export async function deleteEndpoint(walletId: string, endpointId: string): Promise<boolean> {
  const result = await prisma.webhookEndpoint.deleteMany({
    where: { id: endpointId, walletId },
  });
  return result.count > 0;
}

export async function listDeliveries(
  walletId: string,
  endpointId: string,
  limit = 50,
): Promise<WebhookDelivery[]> {
  return prisma.webhookDelivery.findMany({
    where: { walletId, endpointId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

export async function listSupportPackageEndpoints() {
  return prisma.webhookEndpoint.findMany({
    select: {
      id: true,
      walletId: true,
      enabled: true,
      url: true,
      eventTypes: true,
      payloadProfile: true,
      authType: true,
      secretEncrypted: true,
      headerConfig: true,
      profileConfig: true,
      retryConfig: true,
      maxAttempts: true,
      failureNotificationEnabled: true,
      lastDeliveryStatus: true,
      lastDeliveredAt: true,
      deliveries: {
        select: {
          status: true,
          attemptCount: true,
          lastStatusCode: true,
          lastError: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      },
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function createDelivery(
  input: CreateWebhookDeliveryInput,
): Promise<CreateWebhookDeliveryResult> {
  return prisma.$transaction(async tx => {
    // Match endpoint-update locking to serialize rotation with enqueue, while allowing
    // the delivery foreign key's KEY SHARE lock to coexist.
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id"
      FROM "webhook_endpoints"
      WHERE "id" = ${input.endpointId} AND "walletId" = ${input.walletId}
      FOR NO KEY UPDATE
    `);
    if (lockedRows.length === 0) {
      return { accepted: false, reason: 'endpoint_unavailable' };
    }

    const endpoint = await tx.webhookEndpoint.findUniqueOrThrow({
      where: { id: input.endpointId },
    });
    // The event snapshot may predate rotation; refuse it instead of enqueueing
    // an event for the old identity at the endpoint's new URL or secret.
    if (
      endpoint.url !== input.expectedUrl ||
      endpoint.secretEncrypted !== input.expectedSecretEncrypted
    ) {
      return { accepted: false, reason: 'endpoint_identity_changed' };
    }

    const delivery = await tx.webhookDelivery.upsert({
      where: {
        endpointId_eventId_payloadProfile: {
          endpointId: input.endpointId,
          eventId: input.eventId,
          payloadProfile: input.payloadProfile,
        },
      },
      update: {},
      create: {
        endpointId: input.endpointId,
        walletId: input.walletId,
        eventId: input.eventId,
        eventType: input.eventType,
        payloadProfile: input.payloadProfile,
        targetUrl: input.targetUrl,
        endpointIdentityVersion: endpoint.identityVersion,
        eventPayload: input.eventPayload,
        requestBody: input.requestBody ?? undefined,
        requestBodyHash: input.requestBodyHash ?? null,
        nextAttemptAt: new Date(),
      },
    });

    return { accepted: true, delivery };
  });
}

export async function findDeliveryById(deliveryId: string): Promise<
  (WebhookDelivery & { endpoint: WebhookEndpoint }) | null
> {
  return prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { endpoint: true },
  });
}

export async function listDueDeliveries(
  now: Date,
  limit = 100,
): Promise<WebhookDelivery[]> {
  return prisma.webhookDelivery.findMany({
    where: {
      status: { in: ['pending', 'failed'] },
      nextAttemptAt: { lte: now },
      OR: [
        { attemptLeaseExpiresAt: null },
        { attemptLeaseExpiresAt: { lte: now } },
      ],
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    take: limit,
  });
}

export async function claimDeliveryAttempt(
  input: ClaimDeliveryAttemptInput,
): Promise<(WebhookDelivery & { endpoint: WebhookEndpoint }) | null> {
  return prisma.$transaction(async (tx) => {
    const result = await tx.webhookDelivery.updateMany({
      where: {
        id: input.deliveryId,
        status: { in: ['pending', 'failed'] },
        attemptCount: input.expectedAttempt - 1,
        nextAttemptAt: { lte: input.now },
        OR: [
          { attemptLeaseExpiresAt: null },
          { attemptLeaseExpiresAt: { lte: input.now } },
        ],
      },
      data: {
        attemptLeaseToken: input.leaseToken,
        attemptLeaseExpiresAt: input.leaseExpiresAt,
      },
    });
    if (result.count !== 1) return null;

    return tx.webhookDelivery.findUniqueOrThrow({
      where: { id: input.deliveryId },
      include: { endpoint: true },
    });
  });
}

export interface MarkDeliveryPendingForReplayResult {
  count: number;
  delivery: WebhookDelivery | null;
  refusal?: 'endpoint_identity_changed' | 'endpoint_disabled';
}

interface ReplayStateRow {
  endpointUrl: string;
  endpointEnabled?: boolean;
  endpointIdentityVersionCurrent: number;
  targetUrl: string;
  endpointIdentityVersion: number;
  retiredReason: string | null;
}

/**
 * A delivery records an event for one destination and signing identity. It is
 * not replayable once an endpoint change retired it, when its snapshotted
 * endpointIdentityVersion no longer matches the endpoint's current version
 * (including after a secret-only rotation on previously delivered rows), or
 * when it was recorded for a URL the endpoint no longer points at.
 */
function isReplayRefused(row: ReplayStateRow): boolean {
  if (row.retiredReason === WEBHOOK_DELIVERY_RETIRED_ENDPOINT_CHANGED) return true;
  if (row.endpointIdentityVersion !== row.endpointIdentityVersionCurrent) return true;
  return row.targetUrl !== row.endpointUrl;
}

/**
 * Resets a delivery to `pending` for a manual replay, but only when it has
 * no live attempt lease. This must stay a guarded `updateMany` (not a plain
 * `update`): an unguarded reset can race a worker mid-attempt and clobber
 * the outcome it is about to persist (see `sendWebhookDelivery`'s
 * `delivery_state_conflict` handling for the other half of that race).
 *
 * The endpoint row is share-locked first so a replay serialises with
 * `updateEndpoint`'s repoint/rotation; the replay state is then read in a
 * separate statement so it reflects any retirement committed while waiting
 * (a single joined locking read would keep the stale delivery snapshot).
 */
export async function markDeliveryPendingForReplay(
  deliveryId: string,
): Promise<MarkDeliveryPendingForReplayResult> {
  return prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT e."id" FROM "webhook_endpoints" e
      WHERE e."id" = (SELECT "endpointId" FROM "webhook_deliveries" WHERE "id" = ${deliveryId})
      FOR SHARE
    `);
    if (lockedRows.length === 0) return { count: 0, delivery: null };

    const [replayState] = await tx.$queryRaw<ReplayStateRow[]>(Prisma.sql`
      SELECT
        e."url" AS "endpointUrl",
        e."enabled" AS "endpointEnabled",
        e."identityVersion" AS "endpointIdentityVersionCurrent",
        d."targetUrl",
        d."endpointIdentityVersion",
        d."retiredReason"
      FROM "webhook_endpoints" e
      JOIN "webhook_deliveries" d ON d."endpointId" = e."id"
      WHERE d."id" = ${deliveryId}
    `);
    if (!replayState) return { count: 0, delivery: null };
    if (replayState.endpointEnabled === false) {
      return { count: 0, delivery: null, refusal: 'endpoint_disabled' };
    }
    if (isReplayRefused(replayState)) {
      return { count: 0, delivery: null, refusal: 'endpoint_identity_changed' };
    }

    const now = new Date();
    const result = await tx.webhookDelivery.updateMany({
      where: {
        id: deliveryId,
        OR: [
          { attemptLeaseToken: null },
          { attemptLeaseExpiresAt: { lte: now } },
        ],
      },
      data: {
        status: 'pending',
        retiredReason: null,
        attemptCount: 0,
        nextAttemptAt: now,
        attemptLeaseToken: null,
        attemptLeaseExpiresAt: null,
        lastAttemptAt: null,
        deliveredAt: null,
        lastStatusCode: null,
        lastError: null,
        responseBodyHash: null,
      },
    });
    if (result.count !== 1) return { count: result.count, delivery: null };

    const delivery = await tx.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
    return { count: result.count, delivery };
  });
}

export async function markDeliveryDelivered(
  deliveryId: string,
  input: {
    expectedAttempt: number;
    leaseToken: string;
    statusCode: number;
    requestBody: Prisma.InputJsonValue;
    requestBodyHash: string;
    requestHeadersRedacted?: Prisma.InputJsonValue | null;
    responseBodyHash?: string | null;
  },
): Promise<WebhookDelivery | null> {
  return prisma.$transaction(async (tx) => {
    const result = await tx.webhookDelivery.updateMany({
      where: {
        id: deliveryId,
        attemptCount: input.expectedAttempt - 1,
        attemptLeaseToken: input.leaseToken,
      },
      data: {
        status: 'delivered',
        attemptCount: input.expectedAttempt,
        lastAttemptAt: new Date(),
        deliveredAt: new Date(),
        lastStatusCode: input.statusCode,
        lastError: null,
        nextAttemptAt: null,
        attemptLeaseToken: null,
        attemptLeaseExpiresAt: null,
        requestBody: input.requestBody,
        requestBodyHash: input.requestBodyHash,
        requestHeadersRedacted: input.requestHeadersRedacted ?? undefined,
        responseBodyHash: input.responseBodyHash ?? null,
      },
    });
    if (result.count !== 1) return null;
    const delivery = await tx.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId } });

    await tx.webhookEndpoint.update({
      where: { id: delivery.endpointId },
      data: {
        lastDeliveryStatus: 'delivered',
        lastDeliveredAt: new Date(),
        lastError: null,
      },
    });

    return delivery;
  });
}

export async function markDeliveryFailed(
  input: MarkDeliveryFailedInput,
): Promise<WebhookDelivery | null> {
  return prisma.$transaction(async (tx) => {
    const result = await tx.webhookDelivery.updateMany({
      where: {
        id: input.deliveryId,
        attemptCount: input.expectedAttempt - 1,
        attemptLeaseToken: input.leaseToken,
      },
      data: {
        status: 'failed',
        attemptCount: input.expectedAttempt,
        lastAttemptAt: new Date(),
        lastStatusCode: input.statusCode ?? null,
        lastError: input.error,
        nextAttemptAt: input.nextAttemptAt,
        attemptLeaseToken: null,
        attemptLeaseExpiresAt: null,
        requestBody: input.requestBody ?? undefined,
        requestBodyHash: input.requestBodyHash ?? undefined,
        requestHeadersRedacted: input.requestHeadersRedacted ?? undefined,
        responseBodyHash: input.responseBodyHash ?? null,
      },
    });
    if (result.count !== 1) return null;
    const delivery = await tx.webhookDelivery.findUniqueOrThrow({ where: { id: input.deliveryId } });

    await tx.webhookEndpoint.update({
      where: { id: delivery.endpointId },
      data: {
        lastDeliveryStatus: 'failed',
        lastError: input.error,
      },
    });

    return delivery;
  });
}

export async function markDeliveryDead(
  input: MarkDeliveryDeadInput,
): Promise<(WebhookDelivery & { endpoint: WebhookEndpoint }) | null> {
  return prisma.$transaction(async (tx) => {
    const result = await tx.webhookDelivery.updateMany({
      where: {
        id: input.deliveryId,
        attemptCount: input.expectedAttempt - 1,
        attemptLeaseToken: input.leaseToken,
      },
      data: {
        status: 'dead',
        attemptCount: input.expectedAttempt,
        lastAttemptAt: new Date(),
        lastStatusCode: input.statusCode ?? null,
        lastError: input.error,
        nextAttemptAt: null,
        attemptLeaseToken: null,
        attemptLeaseExpiresAt: null,
        requestBody: input.requestBody ?? undefined,
        requestBodyHash: input.requestBodyHash ?? undefined,
        requestHeadersRedacted: input.requestHeadersRedacted ?? undefined,
        responseBodyHash: input.responseBodyHash ?? null,
      },
    });
    if (result.count !== 1) return null;
    const delivery = await tx.webhookDelivery.findUniqueOrThrow({
      where: { id: input.deliveryId },
      include: { endpoint: true },
    });
    await tx.webhookEndpoint.update({
      where: { id: delivery.endpointId },
      data: {
        lastDeliveryStatus: 'dead',
        lastError: input.error,
      },
    });

    return delivery;
  });
}

function wildcardEventType(eventType: string): string {
  const lastDotIndex = eventType.lastIndexOf('.');
  return lastDotIndex === -1 ? '*' : `${eventType.slice(0, lastDotIndex)}.*`;
}

function toNullableJsonValue(value: Prisma.InputJsonValue | null | undefined) {
  return value === null ? Prisma.JsonNull : value;
}

export const webhookRepository = {
  WEBHOOK_DELIVERY_RETIRED_ENDPOINT_CHANGED,
  WEBHOOK_DELIVERY_RETIRED_BACKUP_RESTORE,
  DELIVERY_ENDPOINT_CHANGED_REASON,
  listEndpoints,
  findEndpointForWallet,
  findEndpointById,
  findEnabledEndpointsForEvent,
  createEndpoint,
  updateEndpoint,
  deleteEndpoint,
  listDeliveries,
  listSupportPackageEndpoints,
  createDelivery,
  findDeliveryById,
  listDueDeliveries,
  claimDeliveryAttempt,
  markDeliveryPendingForReplay,
  markDeliveryDelivered,
  markDeliveryFailed,
  markDeliveryDead,
};

export default webhookRepository;
