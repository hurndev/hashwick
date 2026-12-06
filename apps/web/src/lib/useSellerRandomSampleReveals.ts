import { useEffect, useRef, useState } from 'react';
import type { RemoteSignedListingRow } from './liveApi';
import { revealRandomSamplesForListing } from './sellerRandomSamples';
import type { SellerVault } from './sellerVault';

export interface SellerRandomSampleState {
  phase: 'working' | 'awaiting_block' | 'ready' | 'error';
  message?: string;
}

/** Keeps post-confirmation block-hash sample reveals moving while the seller dashboard is open. */
export function useSellerRandomSampleReveals(
  vault: SellerVault | null,
  listingRows: RemoteSignedListingRow[],
  onPublished: () => Promise<void>,
): Record<string, SellerRandomSampleState> {
  const [states, setStates] = useState<Record<string, SellerRandomSampleState>>({});
  const inFlight = useRef(new Set<string>());
  const vaultRef = useRef(vault);
  const rowsRef = useRef(listingRows);
  const refreshRef = useRef(onPublished);
  vaultRef.current = vault;
  rowsRef.current = listingRows;
  refreshRef.current = onPublished;

  useEffect(() => {
    if (!vault) return;
    let active = true;
    const process = async () => {
      const currentVault = vaultRef.current;
      if (!currentVault || !active) return;
      const candidates = rowsRef.current.filter(
        (row) =>
          row.creatorId === currentVault.identity.creator_id &&
          Boolean(row.signedListing.body.randomSampling) &&
          row.randomSamplingStatus !== 'ready' &&
          !inFlight.current.has(row.listingId),
      );
      for (const row of candidates) {
        inFlight.current.add(row.listingId);
        setStates((previous) => ({
          ...previous,
          [row.listingId]: { phase: 'working' },
        }));
        try {
          const result = await revealRandomSamplesForListing(currentVault, row);
          if (!active) continue;
          setStates((previous) => ({
            ...previous,
            [row.listingId]: {
              phase: result === 'awaiting_block' ? 'awaiting_block' : 'ready',
            },
          }));
          if (result === 'published') await refreshRef.current();
        } catch (error) {
          if (!active) continue;
          setStates((previous) => ({
            ...previous,
            [row.listingId]: {
              phase: 'error',
              message: error instanceof Error ? error.message : String(error),
            },
          }));
        } finally {
          inFlight.current.delete(row.listingId);
        }
      }
    };
    void process();
    const timer = window.setInterval(() => void process(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [vault]);

  return states;
}
