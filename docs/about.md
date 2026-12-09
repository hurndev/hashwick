# About Hashwick (BCH storefront)

This document mirrors the web app's About page for the Bitcoin Cash storefront
(`chain = 'bch'`, network Chipnet). Formulas are shown as LaTeX, rendered by
KaTeX in the web app.

## Direct digital commerce, without middlemen.

Creators shouldn't have to hand over 10–30% of every sale or trust a marketplace
with their files, and buyers shouldn't have to send crypto and hope the seller
delivers. Hashwick replaces custodial middlemen with an open, atomic swap on
Bitcoin Cash.

## Core principles

- **Private & Atomic** — Payment and file decryption happen atomically. Only
  the buyer gets the key, the seller cannot take funds without releasing it,
  and unclaimed orders refund automatically.
- **Verified Previews** — Random samples are selected by the blockchain itself,
  proving the encrypted file is real before anyone pays without giving the
  whole file away.
- **Zero Custody** — Storefronts never hold funds, plaintext files, or
  decryption keys. Both buyers and creators transact directly from their own
  devices and wallets.
- **Open & Permissionless** — Built on an open protocol, so anyone can sell,
  buy, or launch their own storefront with no accounts or gatekeepers.

## How a purchase works

1. **Creator encrypts & adds a listing** — The file is encrypted locally on the
   creator's device, signed with their post-quantum identity, and anchored on
   Bitcoin Cash. The decryption key never leaves the creator's device.
2. **Buyer requests a sealed proof (0 BCH locked)** — Your browser sends a
   one-time post-quantum key (ML-KEM-768). If any authenticated seller client
   is online, it seals a zero-knowledge proof to your key within the Instant
   deadline; otherwise the request waits for the seller's next Manual response.
3. **Atomic swap on Bitcoin Cash** — After verifying the proof, you lock BCH
   into a temporary escrow contract. To collect payment, the seller reveals the
   secret preimage on-chain, and your browser downloads the encrypted files,
   verifies their hashes, and decrypts them locally.
4. **Automatic refund if unclaimed** — If an escrow goes unclaimed, the Bitcoin
   Cash timelock expires and your browser key reclaims 100% of your BCH without
   needing seller cooperation.

## Know what you're buying before you pay

Hashwick can randomly sample the actual files for sale (audio and video clips,
masked image bands, book or comic pages, and text excerpts), including across
multi-file releases. A confirmed Bitcoin Cash block hash makes the selection,
so the seller cannot showcase only the best parts.

Your browser verifies that every random sample and free preview belongs to the
exact package for sale and displays it inline without ever revealing a whole
file, so you get a more representative preview with less need to trust the
seller.

## Common questions

**Why use Hashwick instead of sending crypto directly to a creator?**

With a direct crypto payment, every buyer has to trust that the seller stays
online, won't ghost them, and hasn't left an abandoned listing up that swallows
funds. Hashwick removes that per-sale delivery trust: a seller cannot claim
your BCH without releasing the exact decryption key for the listed file, and
unclaimed escrows refund automatically. Because payment and key release happen
together on-chain, there is no dispute over whether the key was actually
delivered.

**Does Hashwick guarantee the file contains what is advertised?**

No cryptographic swap can judge artistic quality or inspect arbitrary contents
before decryption, so you still look to creator reputation, verified domains,
free previews, random samples, and signed buyer defect reports for the file
itself. What Hashwick guarantees is that every buyer receives the exact same
key to the exact same committed file, so a seller cannot selectively scam
individual buyers, serve a tampered copy to one person, or take payment without
delivering.

**Do I need an account?**

No. Your BCH wallet authorizes payments, while your browser vault holds the
keys needed for purchases, refunds, or seller fulfilment. There is no Hashwick
password or custodial account balance.

**What am I actually buying?**

A DRM-free digital file from the creator. Once downloaded, it is yours to keep
and use under the creator's stated license. Hashwick cannot remotely revoke
access, add tracking, or lock the file to one device.

**Can Hashwick or the storefront read my purchase?**

No. The file is encrypted before upload, and the offer containing its wrapped
key is sealed specifically to your browser's one-time key. The storefront
relays ciphertext but never receives the plaintext master key.

**What happens if the seller is offline?**

New purchases use Manual delivery until an authenticated seller client comes
online. You can wait without funding, or fund a valid offer with the displayed
refund timeout. If the seller never claims, your browser can recover the BCH
after that timeout.

**Who can issue a refund?**

You do not need anyone's approval. After the escrow's agreed timeout, the
refund key in your buyer vault can sign and broadcast the refund yourself.
Before funding, you can simply cancel the request.

**What if I refresh or lose my browser data?**

A refresh is fine: active purchases are restored from the local buyer vault.
For device loss or cleared browser data, download an encrypted backup file
protected by your password, or save individual receipt files. Files you already
downloaded and decrypted are not affected.

**What fees am I paying?**

Buyers pay the listed price plus the normal BCH network fee. Hashwick takes 0%
of sales. A storefront may charge sellers a separately disclosed listing
submission fee and ordinary network fee when anchoring a new listing.

**Can a seller swap the file after I pay?**

Not undetectably. The signed listing commits to the encrypted archive and
master key, and the zero-knowledge proof ties the seller's eventual on-chain
secret to that same key. Your browser verifies these commitments before payment
and authenticates every decrypted chunk.

**Does "post-quantum" mean Bitcoin Cash signatures are post-quantum?**

No. Creator identity, signatures, key exchange, and the proof system use
post-quantum cryptography. The final BCH spend still uses Bitcoin Cash's
existing signature rules. That L1 assumption is separate and should not be
confused with the application-layer PQ protections.

**Who keeps the file available, and can a storefront delist it?**

The encrypted archive lives on the indexer or the mirrors included in the
signed listing, so long-term availability depends on those hosts. A storefront
can moderate or delist content, but it cannot decrypt your purchase or change
the signed protocol record. Open mirrors and other storefronts can use the
same public data.

**Is Instant delivery completely risk-free?**

No system should promise that. Instant uses a short 2-block refund timeout and
seller-side 0-conf checks, including Double-Spend Proofs and confirmed-parent
checks. Higher-value Next Block purchases wait for a confirmation. The escrow
and ZK circuit also need independent security review before mainnet use.

## Under the hood

**Explore the Protocol Flowchart** — See how the blind post-quantum mailbox,
automatic or manual fulfillment, zero-knowledge proof, and Bitcoin Cash escrow
work together. (In the web app this card links to the How It Works page.)

## Get in touch

- **Join the Discord** — `discord.gg/Zx2Jt2kevz`
- **Email the developer** — `hurndev@proton.me`
