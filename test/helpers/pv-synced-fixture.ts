/** Isolate existing list/approval tests from delivery; pv-purchase.test.ts exercises real HTTP delivery with a vendor stub. */
export async function markPurchasesSynced(ids: string[]) {
  const repo = await import('../../src/repositories/payment-vouchers.repository.js');
  const { withTransaction } = await import('../../src/repositories/unit-of-work.repository.js');
  await withTransaction(async (tx) => {
    await repo.lock(tx);
    for (const id of ids) {
      const record = await repo.document(id, tx);
      if (!record || !('requesterId' in record.payload)) throw new Error('Synthetic PV missing');
      await repo.updateDocument(
        id,
        {
          ...record.payload,
          purchaseSync: {
            status: 'synced',
            accurateId: `fixture-${id}`,
            accurateNumber: `fixture-${id}`,
          },
        },
        tx,
      );
    }
  });
}
