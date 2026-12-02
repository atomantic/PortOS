/** Recognize verified receipts created before inline release synchronization. */
export const isHistoricalReleaseReceipt = receipt => receipt?.status === 'verified'
  && /^[a-f0-9]{64}$/.test(receipt.identity || '')
  && (receipt.synchronizationHandoffVersion == null || receipt.synchronizationHandoffVersion === 1);
