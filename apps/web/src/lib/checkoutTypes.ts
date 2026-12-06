export type PurchaseMode = 'instant' | 'next-block' | 'manual';

export type CheckoutPaymentPhase = 'idle' | 'confirm' | 'submitting';

export type InstantFailureReason = 'offline' | 'timeout' | 'error' | 'unconfirmed' | null;

export interface LiveSwapArtifacts {
  isOnChainChipnet: boolean;
  requestId?: string;
  buyerKemEncapsKeyHex?: string;
  buyerKemDecapsKeyHex?: string;
  cancelTokenHex?: string;
  purchaseMode?: PurchaseMode;
  refundTimeoutBlocks?: number;
  offerId?: string;
  escrowAddress: string;
  buyerPrivkeyHex?: string;
  buyerPubkeyHex?: string;
  sellerPubkeyHex?: string;
  fundTxId?: string;
  fundVout?: number;
  claimTxId?: string;
  refundTxId?: string;
  ciphertextHex?: string;
  ciphertextBlob?: Blob;
  ciphertextUrl?: string;
  hMasterHex: string;
  hTHex: string;
  eHex: string;
  preimageTHex?: string;
  proofBytesKb: number;
  verifyMs: number;
  verified: boolean;
  decryptedBytes?: Blob;
  decryptedDispose?: () => Promise<void>;
  decryptedText?: string;
}
