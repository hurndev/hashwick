export type PurchaseMode = 'instant' | 'next-block' | 'manual';

export type CheckoutPaymentPhase = 'idle' | 'confirm' | 'submitting';

export type InstantFailureReason = 'offline' | 'timeout' | 'error' | 'unconfirmed' | null;

export interface LiveSignedWrappedOffer {
  body: {
    version: 1;
    offerId: string;
    listingId: string;
    revision: number;
    hashLockHex: string;
    wrappedKeyHex: string;
    piWrapHex: string;
    sellerBchPubkeyHex: string;
    payoutAddress?: string;
    sellerKemPubkeyHex?: string;
    quantity?: number;
    priceSats: number;
    purchaseMode?: PurchaseMode;
    refundTimeoutBlocks: number;
    expiresAt: string;
  };
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface LiveSignedDirectInvoice {
  body: {
    version: 1;
    invoiceId: string;
    listingId: string;
    revision: number;
    quantity: number;
    unitPriceSats: number;
    amountSats: number;
    payoutAddress: string;
    expiresAt: string;
  };
  creatorPublicKeyHex: string;
  signatureHex: string;
}

export interface LiveSwapArtifacts {
  isOnChainChipnet: boolean;
  requestId?: string;
  buyerKemEncapsKeyHex?: string;
  buyerKemDecapsKeyHex?: string;
  sellerKemPubkeyHex?: string;
  cancelTokenHex?: string;
  purchaseMode?: PurchaseMode;
  quantity?: number;
  refundTimeoutBlocks?: number;
  offerId?: string;
  signedOffer?: LiveSignedWrappedOffer;
  escrowAddress: string;
  buyerPrivkeyHex?: string;
  buyerPubkeyHex?: string;
  /** 20-byte P2PKH hash160 for HashLockEscrowV2 trustless surplus refund (undefined on legacy v1 swaps). */
  buyerChangePkhHex?: string;
  sellerPubkeyHex?: string;
  fundTxId?: string;
  fundVout?: number;
  claimTxId?: string;
  refundTxId?: string;
  ciphertextHex?: string;
  ciphertextBlob?: Blob;
  ciphertextUrl?: string;
  hMasterHex: string;
  /** Unwrapped master key K_master once the seller's claim reveals preimage t. */
  kMasterHex?: string;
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
