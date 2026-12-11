/** Outgoing amounts use positive satoshis. The ledger stores the negated debit. */
export function broadcastDebit(type: 'sent' | 'consolidation', spend: bigint, fee: bigint) {
  return type === 'consolidation' ? fee : spend + fee;
}

export function broadcastAccounting(
  type: 'sent' | 'consolidation',
  spend: bigint,
  fee: bigint,
  recipients: ReadonlyArray<{ amount: bigint }>,
) {
  const consolidation = type === 'consolidation';
  const netSpend = consolidation ? 0n : spend;
  const externalTotal = consolidation ? 0n : recipients.length
    ? recipients.reduce((sum, output) => sum + output.amount, 0n)
    : null;
  // Intent spend is floored at zero. In that case a peer contribution cannot
  // be reconstructed from net spend, nor can it be inferred for legacy rows.
  const peerContribution = consolidation ? 0n
    : externalTotal !== null && netSpend > 0n && externalTotal >= netSpend
      ? externalTotal - netSpend : null;
  return {
    version: 1 as const,
    netSpend,
    networkFee: fee,
    walletDebit: broadcastDebit(type, netSpend, fee),
    externalTotal,
    peerContribution,
  };
}
