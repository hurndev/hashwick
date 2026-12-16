# Hashwick Storefront API v1

Developer reference for storefront (`apps/indexer`) HTTP APIs used by buyers, sellers, and
browser wallets. The API is intentionally unauthenticated for buyer paths: clients never send
plaintext wrapped keys, `K_master`, or buyer secrets to a storefront. All JSON responses carry
`x-hashwick-api-version: 1`.

Base URL examples use `https://storefront.example`.

## Discovery

### `GET /api/indexer-info`

Static storefront policy and capability discovery. Legacy fields are unchanged; v1 clients may
read the optional additive fields below.

```json
{
  "name": "Example Storefront",
  "chain": "bch",
  "network": "chipnet",
  "policy": "fee",
  "feeAddress": "bchtest:p…",
  "minFeeSats": 1000,
  "salesCutPercent": 0,
  "approvalRequired": false,
  "nonRefundableIfModerated": true,
  "maxUploadBytes": 2147483648,
  "moderatorKemPubkeyHex": null,
  "kaspaAnchorBinding": true,
  "apiVersion": 1,
  "protocolVersion": "1.2",
  "capabilities": {
    "chainHelper": true,
    "sse": true,
    "randomSampling": true,
    "pagination": true,
    "swapExportFormat": "hashwick.swap.v1"
  },
  "chainDefaults": {
    "instantRefundTimeoutUnits": 2,
    "defaultManualRefundHours": 24,
    "unitLabel": "blocks",
    "ticker": "BCH",
    "minorUnitName": "satoshis",
    "atomicUnitsPerCoin": 100000000
  }
}
```

`chainDefaults` is chain-aware: Kaspa storefronts report `unitLabel: "daa"`,
`ticker: "KAS"`, and `minorUnitName: "sompi"`.

`kaspaAnchorBinding` is always `true` on current storefronts: every **new** Kaspa listing — fee or
free, sampled or not — must carry an on-chain HWK1 anchor whose payload commits to the listing (see
[Kaspa listing anchors](#kaspa-listing-anchors-and-anchorbound)). There are no operator overrides;
older indexers may omit the field, and clients should still produce bound anchors because both
older and newer storefronts accept them.

### `GET /api/health`

Liveness/readiness probe. Never rate-limited. Returns `200` while the HTTP process is up.

```json
{
  "ok": true,
  "chain": "bch",
  "network": "chipnet",
  "apiVersion": 1,
  "chainProviderReady": true,
  "uptimeSec": 42
}
```

`chainProviderReady` is `false` when the storefront has no BCH `NetworkProvider` / Kaspa REST
client configured; discovery still succeeds, but `/api/chain/*` helpers return `503`.

### API version header

Every `sendJson` response includes:

```
x-hashwick-api-version: 1
```

and exposes it to browser `fetch` callers via `access-control-expose-headers`. Errors may also
include `retry-after` on `429` responses.

## Catalog

### `GET /api/listings`

Returns approved, active listings, dynamically enriched with live seller presence.

Query parameters (all optional):

| Parameter | Meaning |
| --- | --- |
| `category` | Exact category (`Music`, `Books & Zines`, `Software`, `Datasets`, `Audio & Samples`, `Other`) or `All`. |
| `q` | Case-insensitive search across title, subtitle, creator name, verified domain, category, and creator profile. |
| `creatorId` | Filter to one creator. |
| `mode` | Filter by live fulfilment mode (`instant`, `next-block`, `manual`). |
| `includeAutoHidden` | `true` includes inactivity-auto-hidden listings. |
| `limit` | Page size, integer `1..200`. Omit to return every match (legacy behaviour). |
| `offset` | Zero-based offset, integer `>= 0`. Default `0`. |
| `sort` | `newest`, `price_asc`, or `price_desc`. Omit to keep the storefront's default order. |
| `includePending` | Admin token only: include pending listings. |
| `includeDelisted` | Admin token only: include delisted listings. |

Response (always includes pagination metadata):

```json
{
  "listings": [],
  "total": 123,
  "limit": 20,
  "offset": 0,
  "hasMore": true
}
```

When `limit` is omitted, `limit` equals `total` and all matching items are returned, preserving
pre-v1 clients. `hasMore` is `offset + listings.length < total`. Explicitly supplying an invalid
`limit`, `offset`, or `sort` returns `400` with `code: "INVALID_QUERY"`.

### `GET /api/listings/:listingId`

Returns `{ "listing": { ... } }`. Direct links resolve even for auto-hidden listings. Delisted or
non-approved listings return `404` with `code: "LISTING_NOT_FOUND"` unless an admin token is
present.

Listing rows may include the optional additive boolean `anchorBound`:

```json
{ "listing": { "listingId": "…", "anchorBound": true, "…": "…" } }
```

`anchorBound` is `true` only when the storefront verified that the listing's on-chain Kaspa anchor
payload committed to this listing (`HWK1 || creatorIdPrefix || listingSha256`). It is `false` (and
older indexers omit the field entirely) for BCH anchors and for legacy Kaspa listings created
before the parity gate. Buyers should treat missing/false as "legacy/unbound" and keep verifying
random samples exactly as before; this is an indicator, not a new read-side requirement.

### Kaspa listing anchors and `anchorBound`

`POST /api/listings` accepts `{ signedListing, anchorTxId?, anchorTxHex?, storefrontFeeTxId?, storefrontFeeTxHex? }`. On Kaspa storefronts a
**new** listing is anchored by an on-chain `anchorTxId`, and the anchor transaction's
transaction-level `payload` must bind the listing content:

```
payload = "HWK1" (4 bytes, hex 48574b31)
       || creatorIdPrefix (20 bytes = first 20 bytes of the creator ML-DSA-65 ID hash)
       || listingSha256    (32 bytes = SHA-256 of canonicalJson(signedListing))
```

Total payload length is 56 bytes (112 hex chars). Kaspa includes the payload in the Schnorr
sighash, so the signature commits the seller to the listing before the accepting block hash (the
sampling seed) exists.

- Applies to **every create** — fee or free, sampled or not. A bare fee payment or a pasted plain
  fee txid does not satisfy the gate because it carries no content binding. This requirement is
  unconditional; there are no operator overrides.
- Fee policy: the anchor may pay the storefront fee output directly, **or** when mirroring an
  already-anchored listing from another storefront, the caller may keep the original `anchorTxId`
  (preserving its original confirmed random-sampling block) and attach a separate `storefrontFeeTxId`
  (or `storefrontFeeTxHex` on BCH) paying `>= minFeeSats` to this storefront's `feeAddress` with an
  `"HWKF" || creatorIdPrefix (20B) || listingSha256 (32B)` commitment (`OP_RETURN` on BCH, tx
  payload on Kaspa). Each `storefrontFeeTxId` may back at most one listing per storefront.
- Free policy: the anchor has **no
  fee output**; its only output is the seller's own change, sized at Kaspa's storage-mass-free
  minimum (2 KAS) so the anchor and the wallet's funding payment stay compute-mass-only. Kaspa
  charges storage mass on small outputs, and a dust-sized change makes wallets reject the funding
  transaction ("Storage mass exceeds maximum"); the parked change stays the seller's to reclaim.
- Applies to **creates only**. Revisions reuse the immutable rev-1 anchor and cannot change
  `randomSampling`, so existing/legacy listings remain publishable and purchasable (grandfathered).
- BCH anchors (`OP_RETURN · HWK1`) are unchanged.
- On failure the storefront returns `400` with `code: "ANCHOR_NOT_BOUND"` and a message telling
  the seller to publish with a client that binds the listing to an on-chain HWK1 anchor. A
  free-policy create without a txid returns the same family of error.
- Storefronts no longer accept synthetic anchor-free Kaspa listings. Legacy rows persisted by an
  older DB with a `kaspa-free-*` anchor have no on-chain transaction, so they no longer resolve a
  sampling seed and random sampling stays `awaiting_block` for them.

### `GET /api/creators/:creatorId/profile`

Returns the latest creator-signed global profile:

```json
{ "profile": { "body": { "version": 1, "revision": 3, "...": "..." }, "creatorPublicKeyHex": "…", "signatureHex": "…" } }
```

Unknown creators return `{ "profile": null }`.

## Blind post-quantum purchase flow

The storefront relays opaque ML-KEM-768 envelopes. It must never receive plaintext wrapped keys,
`K_master`, or on-chain escrow linkage.

### `POST /api/requests`

Create a purchase request addressed to a seller.

```json
{
  "listingId": "lst_…",
  "buyerKemPubkeyHex": "…",
  "cancelTokenHash": "sha256(cancelToken) optional",
  "purchaseMode": "instant | next-block | manual",
  "quantity": 1,
  "offerSats": 25000,
  "requestKind": "escrow | direct_invoice"
}
```

Returns `201` with `{ "request": { ... }, "sellerOnline": true }`.

Errors: `400` invalid fields, `404`/`LISTING_NOT_FOUND`, `403` listing not for sale, `409` with
`LISTING_PAUSED` (inactivity auto-hide) or `INSTANT_UNAVAILABLE` (seller offline / not instant),
and `429`/`RATE_LIMITED`.

### `GET /api/requests`

Public, paginated request list. Query params: `listingId`, `creatorId`, `status` (filters),
`limit` (1–200), `offset`. Returns `{ "requests": [...], "total", "limit", "offset", "hasMore" }`.

By default the list view omits the per-request `sealedOfferEnvelope` (it embeds the multi-MB
post-quantum wrap proof and is only ever needed by the buyer of that request, who reads it via
`GET /api/requests/:requestId`). Pass `full=1` to include complete records in the list.

Housekeeping: unfunded requests are cancelled after 7 days (`staleRequestTtlMs`); cancelled
never-funded rows are deleted after 24 hours (`cancelledUnfundedRetentionMs`, `0` disables).
Funded escrow records are never deleted.

### `GET /api/requests/:requestId`

Returns `{ "request": { ... } }`. Unknown ids return `404` with `code: "REQUEST_NOT_FOUND"`.

### `GET /api/requests/:requestId/events`

Server-Sent Events stream. Emits `request_updated`, `request_created`, `request_funded`,
`request_cancelled`, and related events as the request lifecycle changes. Subject to concurrent
SSE limits per IP; exceeding them returns `429`/`RATE_LIMITED`.

### `POST /api/requests/:requestId/fund`

Attach either an opaque ML-KEM-768 `sealedFundingEnvelope` (preferred, blind mode) or explicit
funding fields (legacy/compatibility). If the buyer registered a cancel token hash, the request
body must include a matching `cancelToken`.

```json
{
  "sealedFundingEnvelope": { "kem_ciphertext_hex": "…", "nonce_hex": "…", "ciphertext_hex": "…" },
  "refundTimeoutBlocks": 144,
  "cancelToken": "optional 64-char hex"
}
```

Returns `200` with `{ "request": { ... } }`. Invalid cancel tokens return `403` with
`code: "INVALID_CANCEL_TOKEN"`.

### `POST /api/requests/:requestId/cancel`

Cancel an unfunded request (`requested`/`offered`).

```json
{ "cancelToken": "64-char hex" }
```

Returns `200` with the updated request. Invalid tokens return `403`/`INVALID_CANCEL_TOKEN`;
non-cancellable states return `409`.

### `POST /api/requests/:requestId/refund`

Record a buyer unilateral refund after the CSV/DAA timeout.

```json
{ "refundTxId": "…", "cancelToken": "optional 64-char hex" }
```

Returns `200` with the updated request. Unknown requests return `404`/`REQUEST_NOT_FOUND`.

### Related lifecycle endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /api/requests/:id/offer` | Seller attaches signed opaque sealed offer. |
| `POST /api/requests/:id/waiting-confirm` | Seller-signed waiting-for-confirmation note. |
| `POST /api/requests/:id/claim` | Seller attaches sealed claim envelope / claim tx metadata. |

## Content-addressed blobs

### `GET /blobs/:sha256`

Download an opaque encrypted blob by 64-char lowercase hex SHA-256. Public blobs are readable
only while referenced by an approved, active listing; moderators may inspect pending media with
`x-admin-token`. Responses include `accept-ranges: bytes` and support single-range requests:

```http
Range: bytes=0-65535
```

A valid range returns `206 Partial Content` with `content-range`; an unsatisfiable range returns
`416`. Unknown or non-public blobs return `404` with `code: "BLOB_NOT_FOUND"`.

Uploads use `POST /api/blobs` with the raw ciphertext body; the response is
`{ "sha256": "…", "sizeBytes": 123 }`. Uploads are rate-limited (`429`/`RATE_LIMITED`).

## Chain helpers

All `/api/chain/*` routes are rate-limited as a group (default 120 requests/IP/minute) and return
`503` with `code: "CHAIN_UNAVAILABLE"` when no provider is configured. They never accept private
keys.

### `GET /api/chain/status`

```json
{ "chain": "bch", "network": "chipnet", "blockHeight": 800000 }
```

Kaspa storefronts additionally include `virtualDaaScore`.

### `GET /api/chain/utxos?address=…`

```json
{
  "utxos": [
    { "txid": "…", "vout": 0, "satoshis": 25000 }
  ]
}
```

Kaspa UTXOs include `blockDaaScore` and `scriptPublicKeyHex`.

### `POST /api/chain/escrow-status`

```json
{ "escrowAddress": "…", "fundTxId": "optional txid", "refundTimeoutBlocks": 144, "hashLockHex": "optional 32-byte hex" }
```

Returns confirmation progress and refund readiness:

```json
{
  "blockHeight": 800000,
  "confirmations": 12,
  "blocksRemaining": 132,
  "canRefund": false,
  "spent": false,
  "claimPending": false,
  "claimTxId": null,
  "preimageHex": null,
  "utxos": []
}
```

When the funded escrow output is spent, the indexer classifies the spend on-chain:
`claimPending` is `true` for an unconfirmed (mempool) seller claim, `claimTxId` is the claim
transaction id (pending or confirmed), and `preimageHex` carries the extracted preimage so any
client can recover the decryption key without a second round-trip. A known claim always sets
`canRefund: false`, closing the buyer-refund vs. seller-claim race. A refund spend is not a claim
(`claimTxId`/`preimageHex` stay `null`). All three fields are optional for older clients; a
transient provider failure falls back to the previous `canRefund`/`spent` values. Passing
`hashLockHex` lets the indexer verify the preimage and conditions its brief in-memory detection
cache; older clients may omit it.

Kaspa responses include `virtualDaaScore` and use DAA scores.

### `POST /api/chain/extract-preimage`

Extract the revealed 32-byte preimage from a claim transaction.

```json
{ "hashLockHex": "…", "claimTxHex": "…" }
```

or `{ "hashLockHex": "…", "claimTxId": "…" }` (BCH provider lookup). Returns
`{ "preimageTHex": "…" }`. A tx with no matching preimage returns `404`.

### `POST /api/chain/broadcast`

BCH:

```json
{ "rawTxHex": "…" }
```

Kaspa:

```json
{ "transaction": { "version": 0, "inputs": [], "outputs": [] } }
```

or `{ "rawTxHex": "<JSON-stringified transaction>" }`. Returns `{ "txid": "…" }`; already-known
transactions return `200` with `alreadyBroadcast: true`.

### `POST /api/chain/fee-estimate`

Kaspa only. Returns the current fee estimate used by the storefront.

### Other helpers

| Endpoint | Purpose |
| --- | --- |
| `POST /api/chain/escrow-address` | Derive a P2SH escrow address from public parameters. |
| `POST /api/chain/find-anchor` | BCH-only: locate a listing's `HWK1` OP_RETURN anchor. |

## Structured error codes

Error responses keep the human-readable `error` string and add a stable `code` where defined:

```json
{ "error": "Listing not found", "code": "LISTING_NOT_FOUND" }
```

| HTTP | `code` | Meaning |
| --- | --- | --- |
| `400` | `INVALID_JSON` | Request body was not valid JSON. |
| `400` | `INVALID_QUERY` | Invalid `limit`, `offset`, or `sort`. |
| `400` | `ANCHOR_NOT_BOUND` | A new Kaspa listing's anchor payload does not commit to the listing, cannot be verified, or (free policy) no anchor txid was supplied. |
| `404` | `NOT_FOUND` | Unknown route. |
| `404` | `LISTING_NOT_FOUND` | Listing does not exist or is not publicly visible. |
| `404` | `REQUEST_NOT_FOUND` | Purchase request does not exist. |
| `404` | `BLOB_NOT_FOUND` | Blob is unknown or not publicly accessible. |
| `403` | `INVALID_CANCEL_TOKEN` | Missing or wrong buyer cancel token. |
| `409` | `LISTING_PAUSED` | Seller inactivity has temporarily paused paid purchases. |
| `409` | `INSTANT_UNAVAILABLE` | Instant fulfilment is no longer available. |
| `429` | `RATE_LIMITED` | Client exceeded a storefront rate limit; honour `retry-after`. |
| `503` | `CHAIN_UNAVAILABLE` | Chain helper requested but no provider is configured. |

Codes are additive: existing clients that only read `error` keep working.

## Portable swap backup (`hashwick.swap.v1`)

Buyer wallets can export a self-contained backup so a purchase can be claimed, refunded, or
recovered after the browser session is gone. Storefronts never receive this payload.

```ts
interface HashwickSwapBackup {
  schema: 'hashwick.swap.v1';
  storefrontUrl: string;
  chain: 'bch' | 'kaspa';
  network: 'chipnet' | 'testnet-10' | 'mainnet';
  requestId: string;
  listingId: string;
  creatorId: string;
  listingTitle: string;
  masterKeyCommitment: string;
  buyerKemPubkeyHex: string;
  buyerKemSecretKeyHex: string;
  buyerEscrowPrivateKeyHex: string;
  buyerEscrowPubkeyHex: string;
  cancelTokenHex?: string | null;
  signedOffer?: SignedWrappedOffer | null;
  escrowAddress?: string | null;
  escrowTxId?: string | null;
  escrowVout?: number | null;
  amountSats?: number | null;
  refundTimeoutBlocks?: number | null;
  buyerChangePkhHex?: string | null;
  claimTxId?: string | null;
  preimageTHex?: string | null;
  kMasterHex?: string | null;
  createdAt: string;
  updatedAt: string;
}
```

The type is exported from `@hashwick/protocol`. Treat every `*SecretKey*`, `cancelTokenHex`,
`preimageTHex`, and `kMasterHex` field as sensitive wallet material: encrypt at rest and never
transmit it to a storefront.

## Cross-language golden vectors

`packages/contracts/test-vectors/hashwick-v1.json` contains deterministic vectors for canonical
signing payloads, BCH escrow/refund/claim transactions, and Kaspa escrow/refund/claim
transactions (including the exact Schnorr signature script). Independently implemented Rust
clients should reproduce those bytes exactly.
