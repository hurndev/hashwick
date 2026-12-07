# Hashwick: About and How It Works

## Direct digital commerce, without middlemen

Creators should not have to hand over 10–30% of every sale or trust a marketplace with their files, and buyers should not have to send crypto and hope the seller delivers. Hashwick replaces custodial middlemen with an open, atomic swap on Bitcoin Cash.

Hashwick swaps Bitcoin Cash directly for a file's decryption key on-chain. Storefronts relay encrypted data and signatures, but never hold funds or see plaintext keys.

## Core principles

### Private and atomic

Payment and file decryption happen atomically. Only the buyer gets the key, the seller cannot take funds without releasing it, and unclaimed orders refund automatically.

### 0% sales cut

Payments go straight from the buyer's escrow to the creator's wallet. Buyers pay the listed price plus the normal BCH network fee. A storefront may charge sellers a separately disclosed listing submission fee and ordinary network fee when anchoring a new listing.

### Instant or Manual

Sellers can approve orders manually whenever they open the app, or keep their seller dashboard or a lightweight server online for automatic instant delivery. Both modes use the same atomic swap and key-custody model.

### Open and permissionless

Hashwick is built on an open protocol. Anyone can sell, buy, or launch their own storefront with no accounts or gatekeepers.

## How a purchase works

### 1. The creator encrypts and adds a listing

The file is encrypted locally on the creator's device, signed with their post-quantum identity, and anchored on Bitcoin Cash. The decryption key never leaves the creator's device.

### 2. The buyer requests a sealed proof with 0 BCH locked

The buyer's browser sends a one-time post-quantum ML-KEM-768 key. If an authenticated seller client is online, it seals a zero-knowledge proof to that key within the Instant deadline. Otherwise, the request waits for the seller's next Manual response.

### 3. The buyer verifies, then funds an atomic swap

After verifying the proof, the buyer locks BCH into a temporary escrow contract. To collect payment, the seller must reveal the secret preimage on-chain—the buyer's browser then downloads the encrypted files, verifies their hashes, and decrypts them locally.

### 4. An unclaimed order refunds automatically

If an escrow goes unclaimed, the Bitcoin Cash timelock expires and the buyer's browser key reclaims 100% of the BCH without needing seller cooperation.

## The protocol in one glance

1. **Encrypt locally:** The seller encrypts the file on their own device and signs the listing metadata and file hashes.
2. **Verify before paying:** Before locking any BCH, the buyer verifies a zero-knowledge proof tying the seller's hash-lock to the file's real key.
3. **Claim or refund:** Claiming the BCH forces the seller to publish the secret on-chain, decrypting the file. If the seller does not claim in time, the buyer reclaims the BCH.

## Before checkout: publishing a listing

Publishing requires only a seller device and a BCH wallet. Any storefront or mirror can host the encrypted file without being able to read it.

### Encrypt and sign locally

The seller's device generates a random 256-bit `K_master` and encrypts the file in 1 MiB AES-256-GCM chunks. It signs the listing, file hash, and `h_master` using the creator's ML-DSA-65 identity key.

```text
h_master = SHA256(K_master)
```

Only encrypted bytes are uploaded to storage.

### Anchor the listing on-chain

A small BCH transaction writes the creator ID and listing hash to `OP_RETURN`. Anyone can verify the listing and later metadata updates directly against the blockchain.

```text
OP_RETURN "HWK1" <creator> <listing_hash>
```

## Know what you're buying before you pay

Hashwick can randomly sample compatible files for sale—audio and video clips, masked image bands, book or comic pages, and text excerpts—including across multi-file releases. Every random sample and free preview is verified in the buyer's browser and displayed inline, never revealing a whole file.

### Selection cannot be cherry-picked

The listing commits to the files before its BCH anchor block exists. Once that block confirms, its hash selects the samples fairly—never a whole file, and never cherry-picked.

### Samples belong to the purchase

The seller reveals only the selected slice keys with `pi_sample` proofs. The buyer's browser verifies the block-hash selection, proofs, and file hashes locally before previewing inline.

## During checkout: the same atomic swap, online or offline

Online sellers reply automatically within seconds. Offline sellers reply whenever they next open their dashboard. The escrow rules and key custody remain identical in both modes.

### Instant delivery

When a seller's dashboard tab or server is broadcasting a signed online heartbeat, it replies with a sealed offer within 30 seconds. Instant escrows use a fixed 2-block refund timeout.

### Manual delivery

The purchase request sits in the relay until the seller opens their dashboard or server and signs an offer. No BCH is locked until that offer arrives and passes verification. The escrow uses the longer refund timeout set on the listing.

### Checkout step 1: the buyer sends a one-time public key

The buyer's browser generates a fresh ML-KEM-768 keypair and sends only the public key to the relay. No BCH is locked yet. This keypair gives the seller a private channel that only this buyer can decrypt.

```text
(buyer_pk, buyer_sk) = ML-KEM-768.KeyGen()
```

### Checkout step 2: the seller returns a sealed offer

The seller picks a random 256-bit secret `t`, derives `h_t = SHA256(t)` and the wrapped key `e = K_master XOR SHA256('hashwick:wrap:v1' || t)`, and generates a zero-knowledge proof `pi_wrap`. The proof demonstrates that `t` unwraps `e` into the listing's real `K_master`.

For Instant delivery, an online seller returns the offer automatically. For Manual delivery, the seller returns it when next available. In both cases, the offer is encrypted directly to `buyer_pk`.

```text
envelope = ML-KEM-768.Seal(buyer_pk, { h_t, e, pi_wrap })
```

### Checkout step 3: the buyer verifies the proof before paying

The buyer's browser opens the envelope, checks that the agreed price and refund timeout match the order, and verifies `pi_wrap` locally in WASM. If the proof or terms do not match `h_master`, checkout stops before any wallet prompt appears.

```text
verify_kkw(h_t, h_master, e, pi_wrap) == true
```

### Checkout step 4: the buyer locks BCH in escrow

The buyer sends the agreed amount from their BCH wallet, using a QR code or connected wallet, to the deterministic P2SH32 `HashLockEscrow` address. The contract enforces the full price on-chain, allows topping up across up to 4 UTXOs, and returns any overpayment to `buyerChangePkh` automatically. The buyer's local vault keeps the ephemeral refund keypair for this swap.

```text
HashLockEscrow(buyerPk, sellerPk, h_t, refundTimeoutBlocks, priceSats, buyerChangePkh)
```

## Why the relay stays blind and sales stay unlinkable

Public listings omit static BCH payout and escrow keys. Each offer derives a fresh `sellerPk` and seals the payout address—either a fresh address derived from a watch-only HD `xpub`/`tpub` (Anonymous mode) or a standard BCH address (Transparent mode)—inside the buyer's ML-KEM-768 envelope. The buyer's funding notice and seller's claim notice are encrypted end-to-end as well.

The storefront never sees `e`, `h_t`, or on-chain transaction IDs. Buyers can fund from CashFusion UTXOs, and sellers can consolidate fresh xpub payouts with CashFusion. Only a buyer-filed dispute reveals the creator-signed offer linking an escrow back to a listing.

The file is encrypted before upload, and the offer containing its wrapped key is sealed specifically to the buyer's one-time key. The storefront relays ciphertext but never receives the plaintext master key.

## Settlement: two outcomes enforced by Bitcoin Cash

Once BCH is locked in the contract, finishing the trade depends only on the script rules, not on the seller or storefront cooperating.

### Outcome 1: the seller claims and the buyer unlocks

To spend the escrow, the seller's claim transaction must include a valid `sellerSig` and the preimage `t` satisfying `SHA256(t) == h_t`, while the contract verifies `priceSats` is met and routes any surplus change back to `buyerChangePkh`.

```text
claim(sellerSig, t) → seller paid
```

The buyer's browser reads `t` from the claim transaction, recovers `K_master` from `e`, checks it against `h_master`, downloads the encrypted files from the storefront or mirrors, and decrypts them in authenticated 1 MiB chunks.

### Outcome 2: the seller disappears and the buyer refunds

Instant purchases lock for 2 blocks after funding confirms, roughly 20 minutes. Manual purchases use the longer block timeout shown before payment, such as 1 to 7 days.

Once the BIP68 relative timelock expires, the refund key in the buyer's browser vault signs and broadcasts the refund transaction directly. No approval from the seller or storefront is required.

```text
refund(buyerSig) after timeout
```

## Additional marketplace features

Hashwick also supports:

- Multiple immutable files and formats in one listing, with selective downloads after one purchase.
- Fiat-pegged prices, fixed BCH prices, pay-what-you-want pricing, and free releases.
- Anonymous per-sale HD `xpub`/`tpub` payouts or transparent BCH address payouts (both kept off public listings and sealed inside each buyer's offer envelope).
- On-chain `HashLockEscrow` price enforcement, up to 4 UTXO top-ups, and automatic overpayment change refunds.
- Additional HTTPS and Arweave hosting mirrors with automatic fallback and resumable downloads.
- Verified free previews (`pi_sample`) cryptographically proven to belong to the committed package and displayed inline.
- Optional BCH block-hash random sampling across compatible formats (audio/video clips, 9-band masked images, PDF/EPUB/CBZ pages, and text excerpts) with equal per-file selection and a 50% per-file cap.
- Creator profile pages with claimed domains, Nostr (`njump.me`) links, external profile links, and optional direct BCH tipping.
- Portable encrypted purchase backups in a single password-protected file, plus individual `.hashwick-receipt` files.
- Retroactive extra-copy purchases in a single direct BCH transaction once the buyer already owns the master key.

These features use the same self-custodial model: the storefront does not take custody of buyer funds, seller files, or plaintext purchase keys.

## Common questions

### Why use Hashwick instead of sending crypto directly to a creator?

With a direct crypto payment, every buyer has to trust that the seller stays online, will not disappear, and has not left an abandoned listing up that swallows funds. Hashwick removes that per-sale delivery trust: a seller cannot claim the buyer's BCH without releasing the exact decryption key for the listed file, and unclaimed escrows refund automatically. Because payment and key release happen together on-chain, there is no dispute over whether the key was actually delivered.

### Does Hashwick guarantee the file contains what is advertised?

No cryptographic swap can judge artistic quality or inspect arbitrary contents before decryption. Buyers should still look to creator reputation, claimed/verified domains, Nostr profiles, free previews, random samples, and signed buyer defect reports for the file itself. Random sampling can further reduce preview cherry-picking for supported listings.

Hashwick guarantees that every buyer receives the exact same key to the exact same committed file. A seller cannot selectively scam individual buyers, serve a tampered copy to one person, or take payment without delivering.

### Do I need an account?

No. A BCH wallet authorizes payments, while the browser vault holds the keys needed for purchases, refunds, or seller fulfilment. There is no Hashwick password or custodial account balance.

### What am I actually buying?

A DRM-free digital file from the creator. Once downloaded, it is the buyer's to keep and use under the creator's stated license. Hashwick cannot remotely revoke access, add tracking, or lock the file to one device.

### Can Hashwick or the storefront read my purchase?

No. The file is encrypted before upload, and the offer containing its wrapped key is sealed specifically to the buyer's one-time key. The storefront relays ciphertext but never receives the plaintext master key.

### What happens if the seller is offline?

New purchases use Manual delivery until an authenticated seller client comes online. The buyer can wait without funding, or fund a valid offer with the displayed refund timeout. If the seller never claims, the buyer's browser can recover the BCH after that timeout.

### Who can issue a refund?

The buyer does not need anyone's approval. After the escrow's agreed block timeout, the refund key in the buyer vault can sign and broadcast the refund directly. Before funding, the buyer can simply cancel the request.

### What if I refresh or lose my browser data?

A refresh is fine: active purchases are restored from the local buyer vault. For device loss or cleared browser data, the buyer should download an encrypted backup file protected by a password, or save individual receipt files. Files already downloaded and decrypted are not affected.

### What fees am I paying?

Buyers pay the listed price plus the normal BCH network fee. Hashwick takes 0% of sales. A storefront may charge sellers a separately disclosed listing submission fee and ordinary network fee when anchoring a new listing.

### Can a seller swap the file after I pay?

Not undetectably. The signed listing commits to the encrypted archive and master key, and the zero-knowledge proof ties the seller's eventual on-chain secret to that same key. The buyer's browser verifies these commitments before payment and authenticates every decrypted chunk.

### Does “post-quantum” mean Bitcoin Cash signatures are post-quantum?

No. Creator identity, signatures, key exchange, and the proof system use post-quantum cryptography. The final BCH spend still uses Bitcoin Cash's existing signature rules. That layer-one assumption is separate and should not be confused with the application-layer post-quantum protections.

### Who keeps the file available, and can a storefront delist it?

The encrypted archive lives on the indexer or the mirrors included in the signed listing, so long-term availability depends on those hosts. A storefront can moderate or delist content, but it cannot decrypt a purchase or change the signed protocol record. Open mirrors and other storefronts can use the same public data.

### Is Instant delivery completely risk-free?

No system should promise that. Instant uses a short 2-block refund timeout and seller-side 0-conf checks, including Double-Spend Proofs and confirmed-parent checks. Higher-value Next Block purchases wait for a confirmation. The escrow and ZK circuit also need independent security review before mainnet use.

## Cryptographic stack

### ML-DSA-65 — FIPS 204

Post-quantum signatures for creator IDs, listings, revisions, and online heartbeats.

### ML-KEM-768 — FIPS 203

Post-quantum key encapsulation sealing each offer exclusively to one buyer.

### KKW and `pi_wrap` — 128-bit post-quantum security

A hash-based MPC-in-the-Head proof tying `t` and `e` to `h_master`, with no trusted setup.

### `pi_sample`

A proof system for tying an individually revealed preview slice and its item key to the package's committed master key. Buyers use it alongside block-hash selection and file-hash verification to authenticate random samples locally.

### CashScript — BCH P2SH32

On-chain SHA-256 hash-lock claims, price and surplus-change covenants, BIP68 CSV refunds, and 0-conf DSProof checks.

## Security scope

Hashwick removes the need to trust a seller separately for payment and key delivery, and random sampling reduces trust in the representativeness of supported previews. It does not eliminate all content-quality, software-security, availability, wallet, or blockchain risks. Buyers and sellers remain responsible for their own keys and recovery backups, and the escrow contract and zero-knowledge circuits require independent security review before mainnet use.
