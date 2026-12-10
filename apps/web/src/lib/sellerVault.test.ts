// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { deriveSellerSeedMaterialFromPhrase } from '@hashwick/contracts/browser';
import { getActiveChain, setActiveChain } from './chainConfig';
import { mapRemoteRowToListing, type RemoteSignedListingRow } from './liveApi';
import {
  canonicalListingBytesBrowser,
  deriveListingMasterKeyHex,
  prepareListingRevisionFromBrowserVault,
  resolveListingMasterKeyHex,
  restoreSellerVaultFromPhrase,
  sha256HexBrowser,
  uploadPublicMediaBlob,
  type BrowserListingBody,
  type BrowserSignedListing,
  type SellerCatalogEntry,
  type SellerVault,
} from './sellerVault';
import { hexToBytes, wasmCrypto } from './wasmCrypto';

/** Canonical Wave 1 cross-platform test vector. */
const TEST_PHRASE = `${'abandon '.repeat(23)}art`;

function makeVault(secretKeyHex = '01'.repeat(32)): SellerVault {
  return {
    version: 1,
    creatorName: 'Tester',
    verifiedDomain: '',
    payoutAddress: '',
    identity: {
      creator_id: 'hwk1testcreator',
      creator_id_hash_hex: '00'.repeat(32),
      creator_id_prefix_hex: 'aa',
      public_key_hex: '02'.repeat(32),
      secret_key_hex: secretKeyHex,
    },
    escrowClaimKey: {
      privateKeyHex: '03'.repeat(32),
      publicKeyHex: '04'.repeat(32),
    },
    catalog: {},
    sessions: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function catalogEntry(
  listingId: string,
  kMasterHex: string,
  hMasterHex: string,
): SellerCatalogEntry {
  return {
    listingId,
    title: 'Test listing',
    revision: 1,
    priceSats: 1_000,
    refundTimeoutBlocks: 10,
    kMasterHex,
    hMasterHex,
    ciphertextSha256: 'aa'.repeat(32),
    sizeBytes: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeRow(): RemoteSignedListingRow {
  return {
    listingId: 'listing-1',
    creatorId: 'hwk1testcreator',
    revision: 3,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: 'ff'.repeat(32),
    feePaidSats: 0,
    listingSha256: 'ee'.repeat(32),
    signedListing: {
      body: {
        listingId: 'listing-1',
        creatorId: 'hwk1testcreator',
        creatorName: 'Old Listing Name',
        verifiedDomain: 'old.example',
        nostrNpub: 'npub1old',
        nostrAttestation: { id: 'old', pubkey: 'pub', sig: 'sig' },
        creatorLinks: [{ label: 'Old link', url: 'https://old.example' }],
        tipAddress: 'bchtest:oldtip',
        title: 'Test listing',
        subtitle: 'Subtitle',
        description: 'Description',
        category: 'Software',
        formatSummary: 'ZIP',
        contents: ['file.zip'],
        priceSats: 1_000,
        fulfillment: {
          mode: 'manual',
          daemonEndpoint: null,
          typicalWaitLabel: 'a day',
          refundTimeoutBlocks: 10,
        },
        masterKeyCommitment: 'ab'.repeat(32),
        archive: { sha256: 'cd'.repeat(32), sizeBytes: 1, mirrors: ['https://blob'] },
        cover: null,
        previews: [],
        publishedAt: '2026-01-01T00:00:00.000Z',
      },
      creatorPublicKeyHex: '02'.repeat(32),
      signatureHex: 'dd'.repeat(32),
    },
  } as unknown as RemoteSignedListingRow;
}

describe('recovery phrase derivation', () => {
  it('derives the canonical escrow claim key from the Wave 1 test vector', () => {
    const material = deriveSellerSeedMaterialFromPhrase(TEST_PHRASE);

    expect(material.normalizedPhrase).toBe(TEST_PHRASE);
    expect(material.escrowClaimPublicKeyHex).toBe(
      '025e7650feef80d6b356a9162ad740441917f13d21537b818ad6fe9525013b1048',
    );
  });

  it('rejects an invalid recovery phrase with a clear error', async () => {
    await expect(
      restoreSellerVaultFromPhrase(`${'abandon '.repeat(23)}abandon`),
    ).rejects.toThrow(/Invalid recovery phrase/);
    await expect(restoreSellerVaultFromPhrase('')).rejects.toThrow(/Invalid recovery phrase/);
  });
});

describe('deriveListingMasterKeyHex', () => {
  it('is deterministic, 64-char hex, and unique per listing ID', async () => {
    const first = await deriveListingMasterKeyHex('01'.repeat(32), 'listing-test-1');
    const again = await deriveListingMasterKeyHex('01'.repeat(32), 'listing-test-1');
    const other = await deriveListingMasterKeyHex('01'.repeat(32), 'listing-test-2');

    // Printed so the Node/backend implementation can be cross-checked byte-for-byte.
    console.log(
      `deriveListingMasterKeyHex('01'.repeat(32), 'listing-test-1') = ${first}`,
    );
    console.log(
      `deriveListingMasterKeyHex('01'.repeat(32), 'listing-test-2') = ${other}`,
    );

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });
});

describe('resolveListingMasterKeyHex', () => {
  it('returns a stored legacy random K_master when it matches H_master', async () => {
    const legacyKMaster = 'ab'.repeat(32);
    const hMaster = await sha256HexBrowser(hexToBytes(legacyKMaster));
    const vault = makeVault();
    vault.catalog['legacy-listing'] = catalogEntry('legacy-listing', legacyKMaster, hMaster);

    await expect(
      resolveListingMasterKeyHex(vault, 'legacy-listing', hMaster),
    ).resolves.toBe(legacyKMaster);
  });

  it('derives a missing deterministic K_master and verifies H_master', async () => {
    const secret = '01'.repeat(32);
    const listingId = 'export-once-listing';
    const derived = await deriveListingMasterKeyHex(secret, listingId);
    const hMaster = await sha256HexBrowser(hexToBytes(derived));
    const vault = makeVault(secret);

    await expect(resolveListingMasterKeyHex(vault, listingId, hMaster)).resolves.toBe(derived);
  });

  it('rejects a wrong expected H_master for both stored and derived keys', async () => {
    const legacyKMaster = 'ab'.repeat(32);
    const hMaster = await sha256HexBrowser(hexToBytes(legacyKMaster));
    const wrong = '00'.repeat(32);
    const vault = makeVault();
    vault.catalog['legacy-listing'] = catalogEntry('legacy-listing', legacyKMaster, hMaster);

    await expect(
      resolveListingMasterKeyHex(vault, 'legacy-listing', wrong),
    ).resolves.toBeNull();
    await expect(resolveListingMasterKeyHex(vault, 'missing-listing', wrong)).resolves.toBeNull();
  });
});

describe('mapRemoteRowToListing creator profile overlay', () => {
  it('uses the signed global profile and clears stale listing fields', () => {
    const row = makeRow();
    row.creatorProfile = {
      body: {
        version: 1,
        creatorId: 'hwk1testcreator',
        revision: 4,
        creatorName: 'New Global Name',
        verifiedDomain: null,
        nostrNpub: null,
        nostrAttestation: null,
        creatorLinks: [],
        tipAddress: null,
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
      creatorPublicKeyHex: '02'.repeat(32),
      signatureHex: '11'.repeat(32),
    };

    const listing = mapRemoteRowToListing(row, 0);

    expect(listing.creatorName).toBe('New Global Name');
    expect(listing.verifiedDomain).toBeNull();
    expect(listing.nostrNpub).toBeNull();
    expect(listing.nostrVerified).toBe(false);
    expect(listing.creatorLinks).toEqual([]);
    expect(listing.tipAddress).toBeNull();
  });

  it('falls back to the signed listing body when no creator profile is present', () => {
    const listing = mapRemoteRowToListing(makeRow(), 0);

    expect(listing.creatorName).toBe('Old Listing Name');
    expect(listing.verifiedDomain).toBe('old.example');
    expect(listing.nostrNpub).toBe('npub1old');
    expect(listing.nostrVerified).toBe(true);
    expect(listing.creatorLinks).toEqual([{ label: 'Old link', url: 'https://old.example' }]);
    expect(listing.tipAddress).toBe('bchtest:oldtip');
  });

  it('prefers profile reply/refund hours over stale per-listing values', () => {
    const row = makeRow();
    row.creatorProfile = {
      body: {
        version: 1,
        creatorId: 'hwk1testcreator',
        revision: 5,
        creatorName: 'New Global Name',
        verifiedDomain: null,
        nostrNpub: null,
        nostrAttestation: null,
        creatorLinks: [],
        tipAddress: null,
        expectedReplyHours: 72,
        manualRefundHours: 168,
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
      creatorPublicKeyHex: '02'.repeat(32),
      signatureHex: '11'.repeat(32),
    };

    const listing = mapRemoteRowToListing(row, 0);

    expect(listing.fulfillment.typicalWait).toBe('~3 days');
    expect(listing.fulfillment.badgeLabel).toBe('Manual · ~3d');
    expect(listing.fulfillment.refundTimeoutBlocks).toBe(1008);
    expect(listing.fulfillment.refundAfterLabel).toBe('1 week');
  });

  it('maps auto-hidden status and threshold from the listing row', () => {
    const row = makeRow();
    row.autoHidden = true;
    row.autoHideThresholdHours = 168;

    const listing = mapRemoteRowToListing(row, 0);

    expect(listing.autoHidden).toBe(true);
    expect(listing.autoHideThresholdHours).toBe(168);
  });

  it('converts profile manualRefundHours to Kaspa DAA scores while preserving instant timeout', () => {
    const prevChain = getActiveChain();
    setActiveChain('kaspa');
    try {
      const manualRow = makeRow();
      manualRow.creatorProfile = {
        body: {
          version: 1,
          creatorId: 'hwk1testcreator',
          revision: 6,
          creatorName: 'Kaspa Creator',
          verifiedDomain: null,
          nostrNpub: null,
          nostrAttestation: null,
          creatorLinks: [],
          tipAddress: null,
          expectedReplyHours: 24,
          manualRefundHours: 72,
          updatedAt: '2026-02-01T00:00:00.000Z',
        },
        creatorPublicKeyHex: '02'.repeat(32),
        signatureHex: '11'.repeat(32),
      };

      const manualListing = mapRemoteRowToListing(manualRow, 0);
      expect(manualListing.fulfillment.refundTimeoutBlocks).toBe(2_592_000);
      expect(manualListing.fulfillment.refundAfterLabel).toBe('3 days');
      expect(manualListing.fulfillment.typicalWait).toBe('~1 day');

      const instantRow = { ...manualRow, sellerOnline: true, liveFulfillmentMode: 'instant' as const };
      const instantListing = mapRemoteRowToListing(instantRow, 0);
      expect(instantListing.fulfillment.refundTimeoutBlocks).toBe(12_000);
    } finally {
      setActiveChain(prevChain);
    }
  });

  it('defaults auto-hidden fields when the indexer omits them', () => {
    const listing = mapRemoteRowToListing(makeRow(), 0);

    expect(listing.autoHidden).toBe(false);
    expect(listing.autoHideThresholdHours).toBeNull();
  });
});

describe('prepareListingRevisionFromBrowserVault cover handling', () => {
  beforeAll(async () => {
    const wasmBytes = await readFile(new URL('../../src/assets/hashwick.wasm', import.meta.url));
    const arrayBuffer = wasmBytes.buffer.slice(
      wasmBytes.byteOffset,
      wasmBytes.byteOffset + wasmBytes.byteLength,
    ) as ArrayBuffer;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      if (String(input).includes('hashwick.wasm')) {
        return new Response(arrayBuffer, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        });
      }
      return new Response('not found', { status: 404 });
    });
  });

  const listingId = 'listing-cover-1';
  const existingCover = {
    sha256: 'aa'.repeat(32),
    sizeBytes: 10,
    mimeType: 'image/jpeg',
    mirrors: ['https://example.test/blobs/' + 'aa'.repeat(32)],
  };

  async function makeRealVaultAndCurrent(): Promise<{
    vault: SellerVault;
    current: BrowserSignedListing;
  }> {
    const identity = await wasmCrypto.generateIdentity('11'.repeat(32));
    const kem = await wasmCrypto.generateKem('22'.repeat(64));
    const vault: SellerVault = {
      version: 1,
      creatorName: 'Tester',
      verifiedDomain: '',
      payoutAddress: '',
      identity: {
        creator_id: identity.creator_id,
        creator_id_hash_hex: identity.creator_id_hash_hex,
        creator_id_prefix_hex: identity.creator_id_prefix_hex,
        public_key_hex: identity.public_key_hex,
        secret_key_hex: identity.secret_key_hex,
      },
      kemKey: { encapsKeyHex: kem.encaps_key_hex, decapsKeyHex: kem.decaps_key_hex },
      escrowClaimKey: { privateKeyHex: '03'.repeat(32), publicKeyHex: '04'.repeat(32) },
      catalog: { [listingId]: catalogEntry(listingId, '44'.repeat(32), '55'.repeat(32)) },
      sessions: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const body: BrowserListingBody = {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: identity.creator_id,
      creatorName: 'Tester',
      verifiedDomain: null,
      title: 'Original title',
      subtitle: '',
      description: 'Description',
      category: 'Other',
      formatSummary: 'ZIP',
      contents: ['file.zip'],
      priceSats: 1_000,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: 'a day',
        refundTimeoutBlocks: 100,
      },
      masterKeyCommitment: '55'.repeat(32),
      archive: {
        sha256: 'cc'.repeat(32),
        sizeBytes: 1,
        mimeType: 'application/octet-stream',
        mirrors: [],
      },
      cover: existingCover,
      previews: [],
      publishedAt: '2026-01-01T00:00:00.000Z',
    };
    const { signature_hex } = await wasmCrypto.sign(
      identity.public_key_hex,
      identity.secret_key_hex,
      canonicalListingBytesBrowser(body),
    );
    return {
      vault,
      current: {
        body,
        creatorPublicKeyHex: identity.public_key_hex,
        signatureHex: signature_hex,
      },
    };
  }

  it('preserves the existing cover when the update omits cover', async () => {
    const { vault, current } = await makeRealVaultAndCurrent();
    const prepared = await prepareListingRevisionFromBrowserVault({
      vault,
      current,
      updates: { title: 'New title' },
    });
    expect(prepared.signedListing.body.revision).toBe(2);
    expect(prepared.signedListing.body.title).toBe('New title');
    expect(prepared.signedListing.body.cover).toEqual(existingCover);
    const verified = await wasmCrypto.verifySignature(
      vault.identity.public_key_hex,
      canonicalListingBytesBrowser(prepared.signedListing.body),
      prepared.signedListing.signatureHex,
    );
    expect(verified.valid).toBe(true);
  });

  it('removes the cover when the update passes cover: null', async () => {
    const { vault, current } = await makeRealVaultAndCurrent();
    const prepared = await prepareListingRevisionFromBrowserVault({
      vault,
      current,
      updates: { cover: null },
    });
    expect(prepared.signedListing.body.cover).toBeNull();
  });

  it('replaces the cover with an uploaded public blob when bytes are given', async () => {
    const { vault, current } = await makeRealVaultAndCurrent();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ sha256: 'bb'.repeat(32), sizeBytes: 4 }),
      })),
    );
    try {
      const prepared = await prepareListingRevisionFromBrowserVault({
        vault,
        current,
        updates: {
          cover: { bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'image/png' },
        },
      });
      expect(prepared.signedListing.body.cover?.sha256).toBe('bb'.repeat(32));
      expect(prepared.signedListing.body.cover?.mimeType).toBe('image/png');
      expect(prepared.signedListing.body.cover?.mirrors[0]).toContain(
        '/blobs/' + 'bb'.repeat(32),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uploads cover bytes untouched when image compression is unavailable', async () => {
    let uploaded: Uint8Array | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: { body?: unknown }) => {
        uploaded = new Uint8Array(init?.body as Uint8Array);
        return {
          ok: true,
          json: async () => ({ sha256: 'dd'.repeat(32), sizeBytes: uploaded?.byteLength ?? 0 }),
        };
      }),
    );
    try {
      const source = await uploadPublicMediaBlob(new Uint8Array([9, 9, 9, 9]), 'image/png', {
        compress: true,
      });
      expect(source.mimeType).toBe('image/png');
      expect(source.sha256).toBe('dd'.repeat(32));
      expect(uploaded).toEqual(new Uint8Array([9, 9, 9, 9]));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
