import type { Mock } from 'vitest';
import prisma from '../../../src/models/prisma';
import { draftRepository } from '../../../src/repositories';
import { getDraft, getDraftsForWallet } from '../../../src/services/draftService';

export function registerPaymentStageTests(mockDraft: { id: string; walletId: string }) {
  const { id: draftId, walletId } = mockDraft;

  it('does not query submission state for unbound drafts', async () => {
    const rows = [{ ...mockDraft, signingIntentId: null }];
    (draftRepository.findByWalletId as Mock).mockResolvedValue(rows);
    expect(await getDraftsForWallet(walletId)).toEqual(rows);
    expect(prisma.transactionSigningIntent.findMany).not.toHaveBeenCalled();
  });

  it('projects pending and recorded payments without leaking intent data or trusting stale confirmations', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', null].map(signingIntentId => ({ ...mockDraft, signingIntentId }));
    (draftRepository.findByWalletId as Mock).mockResolvedValue(rows);
    const intents = [
      { id: 'a', broadcastState: 'claimed', broadcastHoldReason: null },
      { id: 'b', broadcastState: 'unknown', broadcastHoldReason: 'stalled', broadcastAttemptCount: 60 },
      { id: 'c', broadcastState: 'accepted', broadcastHoldReason: null },
      { id: 'd', broadcastState: 'complete', broadcastHoldReason: null, broadcastTxid: 'first' },
      { id: 'e', broadcastState: 'complete', broadcastHoldReason: null, broadcastTxid: 'second' },
      { id: 'f', broadcastState: 'complete', broadcastHoldReason: null, broadcastTxid: null },
    ];
    (prisma.transactionSigningIntent.findMany as Mock).mockResolvedValueOnce(intents);
    (prisma.transaction.findMany as Mock).mockResolvedValueOnce([{ txid: 'first' }]);
    const result = await getDraftsForWallet(walletId);
    expect(prisma.transactionSigningIntent.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { walletId, id: { in: ['a', 'b', 'c', 'd', 'e', 'f'] }, broadcastState: { not: 'ready' } },
      select: {
        id: true, broadcastState: true, broadcastHoldReason: true, broadcastAttemptCount: true, broadcastTxid: true,
      },
    });
    expect(prisma.transaction.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { walletId, txid: { in: ['first', 'second'] }, confirmations: { gt: 0 } },
      select: { txid: true },
    });
    expect(result.map(row => row.paymentStage)).toEqual([
      'checking', 'stalled', 'accepted', 'confirmed', 'recorded', 'recorded', undefined,
    ]);
    (draftRepository.findByIdInWallet as Mock).mockResolvedValue(rows[3]);
    (prisma.transactionSigningIntent.findMany as Mock).mockResolvedValueOnce([intents[3]]);
    expect(await getDraft(walletId, draftId)).toEqual({ ...rows[3], paymentStage: 'recorded' });
  });
}
