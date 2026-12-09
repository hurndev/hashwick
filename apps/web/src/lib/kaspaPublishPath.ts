// Kaspa publish-path selection. The storefront's advertised capabilities decide whether a listing
// is anchored with the content-bound A′ flow, the legacy paste/send flow, or (dev only) the
// frictionless synthetic free-policy flow.

export type KaspaPublishPath = 'legacy' | 'a-prime' | 'synthetic';

export interface KaspaPublishPathInput {
  /** Storefront listing policy, when known. */
  policy: 'free' | 'fee' | undefined;
  /** `indexerInfo.kaspaAnchorBinding`: new storefronts require bound anchors for every create. */
  kaspaAnchorBinding: boolean | undefined;
  /** `indexerInfo.kaspaSyntheticAnchors`: dev override that accepts synthetic free anchors. */
  kaspaSyntheticAnchors: boolean | undefined;
  /** Whether the listing body carries `randomSampling`. */
  randomSampling: boolean;
}

/**
 * Decide how the browser should anchor a Kaspa listing.
 *
 * - `synthetic`: free-policy dev flow; publish without a wallet or on-chain anchor.
 * - `a-prime`: fund a derived one-hop address, then locally sign/broadcast a bound HWK1 anchor.
 * - `legacy`: pre-parity behavior (pasted fee txid / bare wallet fee payment, or no anchor for free).
 *
 * Precedence matters: the synthetic override is a deliberate dev escape hatch and must keep the
 * local frictionless loop working even though it runs alongside `kaspaAnchorBinding: true`.
 */
export function resolveKaspaPublishPath(input: KaspaPublishPathInput): KaspaPublishPath {
  if (input.kaspaSyntheticAnchors === true) {
    // Dev override: free listings stay anchor-free; fee listings keep today's sampled/legacy split.
    if (input.policy === 'free') return 'synthetic';
    return input.randomSampling ? 'a-prime' : 'legacy';
  }
  if (input.kaspaAnchorBinding === true) {
    // New normal: every Kaspa create (fee or free, sampled or not) needs a bound anchor.
    return 'a-prime';
  }
  // Old indexer or the unbound-samples dev override: only sampled fee listings used A′.
  if (input.policy === 'free') return 'legacy';
  return input.randomSampling ? 'a-prime' : 'legacy';
}
