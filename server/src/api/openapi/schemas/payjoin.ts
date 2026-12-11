/**
 * Payjoin OpenAPI Schemas
 *
 * Schema definitions for BIP78 Payjoin management and receiver endpoints.
 */

import { BITCOIN_NETWORKS } from '@sanctuary/shared/constants/bitcoin';

export const payjoinSchemas = {
  PayjoinStatusResponse: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean' },
      configured: { type: 'boolean', description: 'Legacy receiver readiness indicator' },
      receiveSupported: { type: 'boolean' },
      receiveReason: { type: 'string' },
    },
    required: ['enabled', 'configured', 'receiveSupported'],
  },
  PayjoinEligibilityResponse: {
    type: 'object',
    properties: {
      eligible: { type: 'boolean' },
      status: {
        type: 'string',
        enum: ['ready', 'no-utxos', 'all-frozen', 'pending-confirmations', 'all-locked', 'unavailable'],
      },
      eligibleUtxoCount: { type: 'integer', minimum: 0 },
      totalUtxoCount: { type: 'integer', minimum: 0 },
      reason: { type: 'string', nullable: true },
    },
    required: ['eligible', 'status', 'eligibleUtxoCount', 'totalUtxoCount', 'reason'],
  },
  PayjoinUriResponse: {
    type: 'object',
    properties: {
      uri: { type: 'string' },
      address: { type: 'string' },
      payjoinUrl: { type: 'string', format: 'uri' },
    },
    required: ['uri', 'address', 'payjoinUrl'],
  },
  PayjoinParseUriRequest: {
    type: 'object',
    properties: {
      uri: { type: 'string', minLength: 1 },
    },
    required: ['uri'],
  },
  PayjoinParseUriResponse: {
    type: 'object',
    properties: {
      address: { type: 'string' },
      amount: { type: 'number', description: 'Amount in satoshis' },
      label: { type: 'string' },
      message: { type: 'string' },
      payjoinUrl: { type: 'string', format: 'uri' },
      hasPayjoin: { type: 'boolean' },
    },
    required: ['address', 'hasPayjoin'],
  },
  PayjoinAttemptRequest: {
    type: 'object',
    properties: {
      walletId: { type: 'string', minLength: 1 },
      signedPsbt: {
        type: 'string',
        minLength: 1,
        description: 'Signed (not finalized) original PSBT for the authenticated intent',
      },
      intentId: { type: 'string', minLength: 1 },
      intentDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      payjoinUrl: { type: 'string', format: 'uri' },
      network: {
        type: 'string',
        enum: [...BITCOIN_NETWORKS],
        default: 'mainnet',
      },
    },
    required: ['walletId', 'signedPsbt', 'intentId', 'intentDigest', 'payjoinUrl'],
    additionalProperties: false,
  },
  PayjoinAttemptResponse: {
    oneOf: [
      {
        type: 'object',
        properties: {
          success: { type: 'boolean', enum: [true] },
          isPayjoin: { type: 'boolean', enum: [true] },
          proposalPsbt: { type: 'string', minLength: 1, description: 'Payjoin proposal PSBT in base64 format' },
          signingContext: { $ref: '#/components/schemas/PsbtSigningContext' },
          intentId: { type: 'string', minLength: 1 },
          intentDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          amount: {
            type: 'integer',
            minimum: 0,
            description: 'Sender net spend (sats) derived from the proposal signing intent: external outputs minus receiver inputs',
          },
        },
        required: ['success', 'isPayjoin', 'proposalPsbt', 'signingContext', 'intentId', 'intentDigest', 'amount'],
      },
      {
        type: 'object',
        properties: {
          success: { type: 'boolean', enum: [false] },
          isPayjoin: { type: 'boolean', enum: [false] },
          error: { type: 'string' },
        },
        required: ['success', 'isPayjoin'],
      },
    ],
  },
  PayjoinReleaseOriginalRequest: {
    type: 'object',
    properties: {
      walletId: { type: 'string', minLength: 1 },
      intentId: { type: 'string', minLength: 1, description: 'The signed original intent to restore' },
      intentDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    },
    required: ['walletId', 'intentId', 'intentDigest'],
    additionalProperties: false,
  },
  PayjoinReleaseOriginalResponse: {
    type: 'object',
    properties: {
      restored: {
        type: 'boolean',
        description: 'True when a superseding payjoin proposal was parked and the original restored; false when it was not superseded',
      },
    },
    required: ['restored'],
  },
  PayjoinReceiverError: {
    type: 'string',
    enum: [
      'version-unsupported',
      'unavailable',
      'not-enough-money',
      'original-psbt-rejected',
      'receiver-error',
    ],
  },
} as const;
