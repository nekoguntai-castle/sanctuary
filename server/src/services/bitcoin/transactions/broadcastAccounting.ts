/** Outgoing amounts use positive satoshis. The ledger stores the negated debit. */
export function broadcastDebit(type: 'sent' | 'consolidation', spend: bigint, fee: bigint) {
  return type === 'consolidation' ? fee : spend + fee;
}
