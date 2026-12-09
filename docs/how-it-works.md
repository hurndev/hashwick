# How Hashwick works under the hood (BCH storefront)

This document mirrors the web app's How It Works / protocol guide page for the
Bitcoin Cash storefront (`chain = 'bch'`, network Chipnet). Every formula below
is rendered by KaTeX in the web app.

> Hashwick swaps Bitcoin Cash directly for a file's decryption key on-chain.
> Storefronts relay encrypted data and signatures, but never hold funds or see
> plaintext keys.

## The entire protocol in one glance

1. **Encrypt locally** — The seller encrypts the file on their own device and
   signs the listing metadata and file hashes.
2. **Verify before paying** — Before locking any BCH, the buyer verifies a
   zero-knowledge proof tying the seller's hash-lock to the file's real key.
3. **Claim or refund** — Claiming the BCH forces the seller to publish the
   secret on-chain, decrypting the file. If they don't claim in time, the buyer
   reclaims their BCH.

## Before checkout — the master key never leaves the seller's device

Publishing only requires a seller device and a BCH wallet. Any storefront or
mirror can host the encrypted file without being able to read it.

### Derive a creator identity

A seller starts from a local 24-word recovery phrase. From that seed, their
device deterministically derives a long-term ML-DSA-65 identity keypair
$(\mathrm{pk}_C,\, \mathrm{sk}_C)$ and hashes the public key into a compact
Bech32m creator ID $\mathrm{id}_C$ (`hwk1...`). The same phrase also derives a
private root key for one-time per-sale claim keys
$(\mathrm{pk}_S,\, \mathrm{sk}_S)$, so restoring the phrase on any device
recovers both identity and claim access.

$$
\begin{aligned}
&(\mathrm{pk}_C,\, \mathrm{sk}_C) \leftarrow \operatorname{ML\text{-}DSA\text{-}65.KeyGen}(\text{seed}) \\[0.35em]
&\mathrm{id}_C = \operatorname{Bech32m}\!\left(\text{``hwk''},\; \operatorname{SHA256}(\text{``hashwick:pk:ml-dsa-65:v1''} \parallel \mathrm{pk}_C)\right)
\end{aligned}
$$

### Encrypt and sign locally

The seller's device generates a random 256-bit key $K_{\text{master}}$ and
encrypts the file in 1 MiB AES-256-GCM chunks. It then signs the listing, file
hash, and commitment $h_{\text{master}}$ using the creator's ML-DSA-65 identity
key.

$$
h_{\text{master}} = \operatorname{SHA256}(K_{\text{master}})
$$

### Anchor the listing on-chain

Only encrypted bytes are uploaded to storage. A small BCH transaction writes
the creator ID $\mathrm{id}_C$ and listing hash $h_{\text{listing}}$ to
`OP_RETURN`, so anyone can verify the listing and later metadata updates
directly against the blockchain.

$$
\operatorname{OP\_RETURN}\;\text{``HWK1''} \parallel \mathrm{id}_C \parallel h_{\text{listing}}
$$

## During checkout — same atomic swap, online or offline

Online sellers reply automatically within seconds; offline sellers reply
whenever they next open their dashboard. The escrow rules and key custody stay
identical in both modes.

- **Seller is online (Instant).** When a seller's dashboard tab or server is
  broadcasting a signed online heartbeat, it replies with a sealed offer within
  30 seconds. Instant escrows use a fixed 2-block refund timeout.
- **Seller is offline (Manual).** The purchase request sits in the relay until
  the seller opens their dashboard or server and signs an offer. No BCH is
  locked until that offer arrives and passes verification, and the escrow uses
  the longer refund timeout set on the listing.

### Step 1 — Open a private channel *(buyer browser)*

The buyer's browser generates a fresh one-time ML-KEM-768 keypair and sends
only the public key $\mathrm{pk}_B$ to the relay. No BCH is locked yet; this
simply gives the seller a private channel that only this buyer can decrypt.

$$
(\mathrm{pk}_B,\, \mathrm{sk}_B) \leftarrow \operatorname{ML\text{-}KEM\text{-}768.KeyGen}()
$$

### Step 2 — Wrap the file key for this sale only *(seller device)*

Locking the escrow directly to $K_{\text{master}}$ would publish the file's
key to the whole blockchain after the first purchase. Instead, the seller picks
a random 256-bit secret $t$ just for this sale, hashes it into the on-chain
lock $h_t$, and masks $K_{\text{master}}$ into a wrapped key $e$ that only $t$
can open.

$$
\begin{aligned}
&t \leftarrow \{0,1\}^{256} \\[0.35em]
&h_t = \operatorname{SHA256}(t) \\[0.35em]
&e = K_{\text{master}} \oplus \operatorname{SHA256}(\text{``hashwick:wrap:v1''} \parallel t)
\end{aligned}
$$

### Step 3 — Prove the wrap and seal the offer *(seller device)*

The seller derives a fresh per-sale claim keypair
$(\mathrm{pk}_S,\, \mathrm{sk}_S)$ from their seed for this order and generates
a zero-knowledge proof $\pi_{\text{wrap}}$ showing that $t$ behind $h_t$
unwraps $e$ into the listing's real $h_{\text{master}}$. They sign the offer
with $\mathrm{sk}_C$ (privately binding $\mathrm{pk}_S$ to $\mathrm{id}_C$) and
seal it to $\mathrm{pk}_B$ so the relay cannot read any of it.

$$
\begin{aligned}
&(\mathrm{pk}_S,\, \mathrm{sk}_S) \leftarrow \operatorname{DeriveClaimKey}(\text{seed},\, \text{offer\_id}) \\[0.35em]
&\pi_{\text{wrap}} \leftarrow \operatorname{Prove}_{\text{KKW}}(h_t,\, h_{\text{master}},\, e;\; t) \\[0.35em]
&\text{offer} = \operatorname{Sign}_{\mathrm{sk}_C}(h_t,\, e,\, \pi_{\text{wrap}},\, \mathrm{pk}_S,\, \text{price},\, \text{timeout}) \\[0.35em]
&\text{envelope} = \operatorname{ML\text{-}KEM\text{-}768.Seal}(\mathrm{pk}_B,\, \text{offer})
\end{aligned}
$$

### Step 4 — Verify the proof before paying *(buyer browser)*

The buyer's browser opens the envelope with $\mathrm{sk}_B$, checks the creator
signature against $\mathrm{id}_C$, confirms the agreed price and refund timeout,
and verifies $\pi_{\text{wrap}}$ locally in WebAssembly. If the proof,
signature, or terms do not match $h_{\text{master}}$, checkout stops before any
wallet prompt appears.

$$
\operatorname{Verify}_{\text{KKW}}(h_t,\, h_{\text{master}},\, e,\, \pi_{\text{wrap}}) \stackrel{?}{=} \mathrm{true}
$$

### Step 5 — Lock BCH in the escrow contract *(Bitcoin Cash)*

The buyer sends the agreed amount from their BCH wallet (via QR code or
connected wallet) to the deterministic P2SH32 escrow address. The contract
enforces the full price on-chain, supports topping up across up to 4 UTXOs,
returns any overpayment to $\mathrm{pkh}_{\text{change}}$, and unlocks to
$\mathrm{pk}_S$ with $t$ or back to $\mathrm{pk}_B$ after the refund timeout.

$$
\operatorname{HashLockEscrow}(\mathrm{pk}_B,\, \mathrm{pk}_S,\, h_t,\, \text{timeout},\, \text{price},\, \mathrm{pkh}_{\text{change}})
$$

### Why the relay stays blind and sales stay unlinkable

Public listings omit static BCH payout and escrow keys. Each offer derives a
fresh $\mathrm{pk}_S$ and seals the payout address (either a fresh address
derived from a watch-only HD `xpub`/`tpub` in Anonymous mode, or a standard BCH
address in Transparent mode) inside the buyer's ML-KEM-768 envelope, and the
buyer's funding notice and seller's claim notice are encrypted end-to-end as
well. The storefront never sees $e$, $h_t$, or on-chain transaction IDs.
Buyers can fund from CashFusion UTXOs and sellers can consolidate fresh xpub
payouts with CashFusion; only a buyer-filed dispute reveals the creator-signed
offer linking an escrow back to a listing.

## Settlement — two outcomes, enforced by Bitcoin Cash

Once BCH is locked in the contract, finishing the trade depends only on the
script rules, not on the seller or storefront cooperating.

### Seller claims · buyer unlocks

1. **The claim publishes $t$ on-chain** — To spend the escrow, the seller's
   claim transaction must include a valid signature $\sigma_S$ and the
   preimage $t$ satisfying $\operatorname{SHA256}(t) = h_t$, while the contract
   verifies the full price is met and routes any surplus change back to
   $\mathrm{pkh}_{\text{change}}$.
2. **Unwrap $K_{\text{master}}$ and decrypt locally** — The buyer's browser
   reads $t$ from the claim transaction, unwraps $K_{\text{master}}$ from $e$,
   checks it against $h_{\text{master}}$, downloads the encrypted files, and
   decrypts them in authenticated 1 MiB chunks.

$$
\begin{aligned}
&\operatorname{claim}(\sigma_S,\, t) \longrightarrow \text{seller paid} \\[0.35em]
&K_{\text{master}} = e \oplus \operatorname{SHA256}(\text{``hashwick:wrap:v1''} \parallel t)
\end{aligned}
$$

### Seller disappears · buyer refunds

1. **The timeout expires** — Instant purchases lock for 2 blocks after funding
   confirms (roughly 20 minutes). Manual purchases use the longer refund
   timeout shown before payment (for example, 1 to 7 days).
2. **Reclaim 100% of your BCH** — Once the BIP68 relative timelock expires,
   the refund key in your browser vault signs with $\sigma_B$ and broadcasts
   the refund transaction directly. No approval from the seller or storefront
   is required.

$$
\operatorname{refund}(\sigma_B) \text{ after timeout} \longrightarrow \text{buyer refunded}
$$

## Verified previews — random samples from the work itself

A confirmed Bitcoin Cash block, not the seller, picks samples from compatible
files: audio or video clips, masked image bands, book or comic pages, and text
excerpts.

- **Selection cannot be cherry-picked** — The listing commits to the files
  before its anchor block exists. That block's hash selects the samples
  fairly, never revealing a whole file and never cherry-picked.
- **Previews belong to the purchase** — The seller reveals only the selected
  slice keys with $\pi_{\text{sample}}$ proofs. Your browser verifies the
  selection, proofs, and file hashes locally before previewing inline.

## Cryptographic stack

The primitives behind each step.

| Spec | Primitive | Role |
| --- | --- | --- |
| FIPS 204 | **ML-DSA-65** | Post-quantum signatures for creator IDs, listings, revisions, and online heartbeats. |
| FIPS 203 | **ML-KEM-768** | Post-quantum key encapsulation sealing each offer exclusively to one buyer. |
| 128-bit PQ | **KKW Proofs** | Hash-based MPC-in-the-Head proofs tying escrow keys and revealed samples to the file's master key hash with no trusted setup. |
| BCH P2SH32 | **CashScript** | On-chain SHA-256 hash-lock claims, price and surplus-change covenants, BIP68 CSV refunds, and 0-conf DSProof checks. |
