import React, { useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Download,
  EyeOff,
  FileLock2,
  Hourglass,
  KeyRound,
  Lock,
  Mail,
  Radio,
  RotateCcw,
  ShieldCheck,
  Shuffle,
  UserCheck,
  Wallet,
  Zap,
} from 'lucide-react';

interface HowItWorksPageProps {
  onBackToAbout: () => void;
  onBackToMarket: () => void;
}

type FlowMode = 'instant' | 'manual';
type Actor = 'buyer' | 'seller' | 'indexer' | 'bch';

const ACTOR_STYLES: Record<Actor, { label: string; badge: string }> = {
  buyer: {
    label: 'Buyer browser',
    badge: 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]',
  },
  seller: {
    label: 'Seller device',
    badge: 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]',
  },
  indexer: {
    label: 'Blind relay',
    badge: 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]',
  },
  bch: {
    label: 'Bitcoin Cash',
    badge: 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]',
  },
};

interface FlowStepProps {
  number: string;
  actor: Actor;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
  formula?: string;
}

const FlowStep: React.FC<FlowStepProps> = ({
  number,
  actor,
  icon: Icon,
  title,
  body,
  formula,
}) => (
  <article className="relative pl-12 sm:pl-16 pb-8 last:pb-0">
    <div className="absolute left-5 sm:left-7 top-10 bottom-0 w-px bg-[var(--hw-border)]" />
    <div className="absolute left-0 top-0 h-10 w-10 sm:h-14 sm:w-14 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] flex items-center justify-center font-mono-code text-sm font-bold text-[var(--hw-accent)] shadow-sm">
      {number}
    </div>
    <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 shadow-sm">
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)]">
          <Icon className="h-4 w-4" />
        </span>
        <h3 className="text-base sm:text-lg font-bold tracking-[-0.015em] text-[var(--hw-ink)]">
          {title}
        </h3>
        <span className={`rounded-full px-2.5 py-1 text-sm font-medium ${ACTOR_STYLES[actor].badge}`}>
          {ACTOR_STYLES[actor].label}
        </span>
      </div>
      <p className="text-sm sm:text-base leading-relaxed text-[var(--hw-ink-muted)]">{body}</p>
      {formula && (
        <code className="mt-4 block overflow-x-auto rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-3 font-mono-code text-sm leading-relaxed text-[var(--hw-ink)]">
          {formula}
        </code>
      )}
    </div>
  </article>
);

const PhaseHeading: React.FC<{ eyebrow: string; title: string; description: string }> = ({
  eyebrow,
  title,
  description,
}) => (
  <div className="mb-6 space-y-1.5">
    <div className="font-mono-code text-sm font-semibold uppercase tracking-[0.1em] text-[var(--hw-accent)]">
      {eyebrow}
    </div>
    <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">{title}</h2>
    <p className="max-w-2xl text-sm sm:text-base leading-relaxed text-[var(--hw-ink-muted)]">
      {description}
    </p>
  </div>
);

export const HowItWorksPage: React.FC<HowItWorksPageProps> = ({
  onBackToAbout,
  onBackToMarket,
}) => {
  const [flowMode, setFlowMode] = useState<FlowMode>('instant');

  return (
    <div className="max-w-5xl mx-auto space-y-14">
      <header className="space-y-7 pb-8 border-b border-[var(--hw-border)]">
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={onBackToAbout}
            className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            About
          </button>
          <button
            onClick={onBackToMarket}
            className="rounded-xl px-3.5 py-2 text-sm font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
          >
            Marketplace
          </button>
        </div>
        <div className="max-w-3xl space-y-4">
          <div className="inline-flex items-center gap-2 font-mono-code text-sm font-semibold uppercase tracking-[0.12em] text-[var(--hw-accent)]">
            <ShieldCheck className="h-4 w-4" />
            Protocol guide
          </div>
          <h1 className="font-wordmark text-3xl sm:text-4xl font-bold leading-[1.15] tracking-[-0.035em] text-[var(--hw-ink)]">
            How Hashwick works under the hood
          </h1>
          <p className="text-base sm:text-lg leading-relaxed text-[var(--hw-ink-muted)]">
            Hashwick swaps Bitcoin Cash directly for a file&apos;s decryption key on-chain.
            Storefronts relay encrypted data and signatures, but never hold funds or see plaintext
            keys.
          </p>
        </div>
      </header>

      {/* The entire protocol in one glance. */}
      <section className="grid grid-cols-1 md:grid-cols-3 overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)]">
        {[
          {
            icon: FileLock2,
            number: '01',
            title: 'Encrypt locally',
            body: 'The seller encrypts the file on their own device and signs the listing metadata and file hashes.',
          },
          {
            icon: Cpu,
            number: '02',
            title: 'Verify before paying',
            body: 'Before locking any BCH, the buyer verifies a zero-knowledge proof tying the seller’s hash-lock to the file’s real key.',
          },
          {
            icon: Lock,
            number: '03',
            title: 'Claim or refund',
            body: 'Claiming the BCH forces the seller to publish the secret on-chain, decrypting the file. If they don’t claim in time, the buyer reclaims their BCH.',
          },
        ].map((item, index) => (
          <div
            key={item.number}
            className={`p-5 sm:p-6 ${index > 0 ? 'border-t md:border-t-0 md:border-l border-[var(--hw-border)]' : ''}`}
          >
            <div className="flex items-center justify-between mb-5">
              <item.icon className="h-5 w-5 text-[var(--hw-accent)]" />
              <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">{item.number}</span>
            </div>
            <h2 className="text-base font-bold text-[var(--hw-ink)]">{item.title}</h2>
            <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">{item.body}</p>
          </div>
        ))}
      </section>

      <section>
        <PhaseHeading
          eyebrow="Before checkout"
          title="The master key never leaves the seller’s device"
          description="Publishing only requires a seller device and a BCH wallet. Any storefront or mirror can host the encrypted file without being able to read it."
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
            <FileLock2 className="h-5 w-5 text-[var(--hw-warning)] mb-4" />
            <h3 className="text-base font-bold text-[var(--hw-ink)]">Encrypt and sign locally</h3>
            <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              The seller&apos;s device generates a random 256-bit{' '}
              <code className="font-mono-code">K_master</code> and encrypts the file in 1 MiB
              AES-256-GCM chunks. It then signs the listing, file hash, and{' '}
              <code className="font-mono-code">h_master</code> using the creator&apos;s ML-DSA-65
              identity key.
            </p>
            <code className="mt-4 block font-mono-code text-sm text-[var(--hw-ink)]">
              h_master = SHA256(K_master)
            </code>
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
            <ShieldCheck className="h-5 w-5 text-[var(--hw-verified)] mb-4" />
            <h3 className="text-base font-bold text-[var(--hw-ink)]">Anchor the listing on-chain</h3>
            <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Only encrypted bytes are uploaded to storage. A small BCH transaction writes the
              creator ID and listing hash to <code className="font-mono-code">OP_RETURN</code>, so
              anyone can verify the listing and later metadata updates directly against the
              blockchain.
            </p>
            <code className="mt-4 block overflow-x-auto font-mono-code text-sm text-[var(--hw-ink)]">
              OP_RETURN &quot;HWK1&quot; &lt;creator&gt; &lt;listing_hash&gt;
            </code>
          </div>
        </div>
      </section>

      <section className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/25 p-5 sm:p-6">
        <div className="flex items-start gap-3 mb-5">
          <Shuffle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--hw-verified)]" />
          <div className="space-y-1.5">
            <h2 className="text-xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">Random samples from the work itself</h2>
            <p className="max-w-3xl text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              A confirmed BCH block—not the seller—chooses samples from the committed files: book pages, comic panels, or slices of documents, audio, video, and other formats.
            </p>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4">
            <h3 className="text-sm font-bold text-[var(--hw-ink)]">Selection cannot be cherry-picked</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              The listing commits to the work before its anchor block is known. That block&apos;s hash then selects the samples, preventing the seller from cherry-picking a misleading preview.
            </p>
          </div>
          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4">
            <h3 className="text-sm font-bold text-[var(--hw-ink)]">Previews belong to the purchase</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              The seller reveals only the selected slice keys with <code className="font-mono-code">pi_sample</code> proofs. Your browser recomputes the selection and verifies every proof and file hash locally, reducing trust in the seller without trusting the storefront.
            </p>
          </div>
        </div>
        <p className="mt-4 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
          Samples verify the parts they reveal; they cannot judge the quality of the remaining work. Multi-file downloads, flexible pricing, mirrors, and encrypted 12-word purchase backups use the same self-custodial model.
        </p>
      </section>

      <section>
        <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-5 mb-7">
          <div className="space-y-1.5">
            <div className="font-mono-code text-sm font-semibold uppercase tracking-[0.1em] text-[var(--hw-accent)]">
              During checkout
            </div>
            <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
              Same atomic swap, online or offline
            </h2>
            <p className="max-w-2xl text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Online sellers reply automatically within seconds; offline sellers reply whenever they
              next open their dashboard. The escrow rules and key custody stay identical in both
              modes.
            </p>
          </div>
          <div className="inline-flex self-start rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-1">
            <button
              onClick={() => setFlowMode('instant')}
              aria-pressed={flowMode === 'instant'}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                flowMode === 'instant'
                  ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                  : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
              }`}
            >
              <Zap className="h-4 w-4" />
              Instant
            </button>
            <button
              onClick={() => setFlowMode('manual')}
              aria-pressed={flowMode === 'manual'}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                flowMode === 'manual'
                  ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                  : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
              }`}
            >
              <UserCheck className="h-4 w-4" />
              Manual
            </button>
          </div>
        </div>

        <div className="mb-7 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/55 p-4 sm:p-5 flex items-start gap-3">
          {flowMode === 'instant' ? (
            <Radio className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
          ) : (
            <Hourglass className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-warning)]" />
          )}
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            <strong className="text-[var(--hw-ink)]">
              {flowMode === 'instant' ? 'Seller is online.' : 'Seller is offline.'}
            </strong>{' '}
            {flowMode === 'instant'
              ? 'When a seller’s dashboard tab or server is broadcasting a signed online heartbeat, it replies with a sealed offer within 30 seconds. Instant escrows use a fixed 2-block refund timeout.'
              : 'The purchase request sits in the relay until the seller opens their dashboard or server and signs an offer. No BCH is locked until that offer arrives and passes verification, and the escrow uses the longer refund timeout set on the listing.'}
          </p>
        </div>

        <div>
          <FlowStep
            number="1"
            actor="buyer"
            icon={Mail}
            title="Send a one-time public key"
            body="The buyer’s browser generates a fresh ML-KEM-768 keypair and sends only the public key to the relay. No BCH is locked yet; this keypair simply gives the seller a private channel that only this buyer can decrypt."
            formula="(buyer_pk, buyer_sk) = ML-KEM-768.KeyGen()"
          />
          <FlowStep
            number="2"
            actor="seller"
            icon={flowMode === 'instant' ? Radio : UserCheck}
            title={flowMode === 'instant' ? 'Seller returns a sealed Instant offer' : 'Seller returns a sealed Manual offer'}
            body="The seller picks a random 256-bit secret t, derives h_t = SHA256(t) and the wrapped key e = K_master XOR SHA256('hashwick:wrap:v1' || t), and generates a zero-knowledge proof (pi_wrap) proving that t unwraps e into the listing’s real K_master. The offer is encrypted directly to buyer_pk."
            formula="envelope = ML-KEM-768.Seal(buyer_pk, { h_t, e, pi_wrap })"
          />
          <FlowStep
            number="3"
            actor="buyer"
            icon={Cpu}
            title="Verify the proof before paying"
            body="The buyer’s browser opens the envelope, checks that the price and refund timeout match the listing, and verifies pi_wrap locally in WASM. If the proof or terms do not match h_master, checkout stops before any wallet prompt appears."
            formula="verify_kkw(h_t, h_master, e, pi_wrap) == true"
          />
          <FlowStep
            number="4"
            actor="bch"
            icon={Lock}
            title="Lock BCH in the escrow contract"
            body="The buyer sends the listed amount from their BCH wallet (via QR code or connected wallet) to the deterministic P2SH32 HashLockEscrow address. The buyer’s local vault keeps the ephemeral refund keypair for this swap."
            formula="HashLockEscrow(buyerPk, sellerPk, h_t, refundTimeoutBlocks)"
          />
        </div>

        <div className="mt-6 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex items-start gap-3">
          <EyeOff className="h-5 w-5 text-[var(--hw-verified)] shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-bold text-[var(--hw-ink)]">
              Why the relay stays blind and sales stay unlinkable
            </h3>
            <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Public listings omit static BCH payout and escrow keys. Each offer derives a fresh{' '}
              <code className="font-mono-code">sellerPk</code> and a fresh watch-only HD{' '}
              <code className="font-mono-code">xpub</code> payout address inside the buyer&apos;s
              ML-KEM-768 envelope, and the buyer&apos;s funding notice and seller&apos;s claim
              notice are encrypted end-to-end as well. The storefront never sees{' '}
              <code className="font-mono-code">e</code>,{' '}
              <code className="font-mono-code">h_t</code>, or on-chain transaction IDs. Buyers can
              fund from CashFusion UTXOs and sellers can consolidate fresh xpub payouts with
              CashFusion; only a buyer-filed dispute reveals the creator-signed offer linking an
              escrow back to a listing.
            </p>
          </div>
        </div>
      </section>

      <section>
        <PhaseHeading
          eyebrow="Settlement"
          title="Two outcomes, enforced by Bitcoin Cash"
          description="Once BCH is locked in the contract, finishing the trade depends only on the script rules, not on the seller or storefront cooperating."
        />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <article className="rounded-2xl border border-[var(--hw-verified)]/35 bg-[var(--hw-verified-soft)]/30 p-5 sm:p-6">
            <div className="flex items-center gap-2 text-[var(--hw-verified)]">
              <CheckCircle2 className="h-5 w-5" />
              <h3 className="text-base font-bold">Seller claims · buyer unlocks</h3>
            </div>
            <ol className="mt-6 space-y-6">
              <li className="flex gap-3">
                <KeyRound className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                <div>
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">The claim publishes t on-chain</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    To spend the escrow, the seller&apos;s claim transaction must include a valid{' '}
                    <code className="font-mono-code">sellerSig</code> and the preimage{' '}
                    <code className="font-mono-code">t</code> satisfying{' '}
                    <code className="font-mono-code">SHA256(t) == h_t</code>.
                  </p>
                </div>
              </li>
              <li className="flex gap-3">
                <Download className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                <div>
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">Derive K_master and decrypt locally</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    The buyer&apos;s browser reads <code className="font-mono-code">t</code> from
                    the claim transaction, recovers{' '}
                    <code className="font-mono-code">K_master</code> from{' '}
                    <code className="font-mono-code">e</code>, checks it against{' '}
                    <code className="font-mono-code">h_master</code>, and decrypts the file in
                    authenticated 1 MiB chunks.
                  </p>
                </div>
              </li>
            </ol>
            <code className="mt-6 block rounded-xl border border-[var(--hw-verified)]/20 bg-[var(--hw-surface)] px-4 py-3 font-mono-code text-sm text-[var(--hw-ink)]">
              claim(sellerSig, t) → seller paid
            </code>
          </article>

          <article className="rounded-2xl border border-[var(--hw-warning)]/35 bg-[var(--hw-warning-soft)]/25 p-5 sm:p-6">
            <div className="flex items-center gap-2 text-[var(--hw-warning)]">
              <RotateCcw className="h-5 w-5" />
              <h3 className="text-base font-bold">Seller disappears · buyer refunds</h3>
            </div>
            <ol className="mt-6 space-y-6">
              <li className="flex gap-3">
                <Hourglass className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-warning)]" />
                <div>
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">The timeout expires</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    {flowMode === 'instant'
                      ? 'Instant purchases lock for 2 blocks after funding confirms (roughly 20 minutes).'
                      : 'Manual purchases use the longer block timeout shown before payment (for example, 1 to 7 days).'}
                  </p>
                </div>
              </li>
              <li className="flex gap-3">
                <Wallet className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-warning)]" />
                <div>
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">Reclaim 100% of your BCH</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    Once the BIP68 relative timelock expires, the refund key in your browser vault
                    signs and broadcasts the refund transaction directly. No approval from the
                    seller or storefront is required.
                  </p>
                </div>
              </li>
            </ol>
            <code className="mt-6 block rounded-xl border border-[var(--hw-warning)]/20 bg-[var(--hw-surface)] px-4 py-3 font-mono-code text-sm text-[var(--hw-ink)]">
              refund(buyerSig) after timeout
            </code>
          </article>
        </div>
      </section>

      <section className="pt-2 border-t border-[var(--hw-border)]">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 py-6">
          <div>
            <h2 className="text-lg font-bold text-[var(--hw-ink)]">Cryptographic stack</h2>
            <p className="mt-1 text-sm text-[var(--hw-ink-muted)]">The primitives behind each step.</p>
          </div>
          <button
            onClick={onBackToMarket}
            className="inline-flex items-center gap-2 self-start text-sm font-semibold text-[var(--hw-accent)] hover:underline cursor-pointer"
          >
            Browse the marketplace
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            ['ML-DSA-65', 'FIPS 204', 'Post-quantum signatures for creator IDs, listings, revisions, and online heartbeats.'],
            ['ML-KEM-768', 'FIPS 203', 'Post-quantum key encapsulation sealing each offer exclusively to one buyer.'],
            ['KKW · pi_wrap', '128-bit PQ', 'Hash-based MPC-in-the-Head proof tying t and e to h_master with no trusted setup.'],
            ['CashScript', 'BCH P2SH32', 'On-chain SHA-256 hash-lock claims, BIP68 CSV refunds, and 0-conf DSProof checks.'],
          ].map(([name, tag, description]) => (
            <div key={name} className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
              <div className="font-mono-code text-sm text-[var(--hw-accent)]">{tag}</div>
              <h3 className="mt-2 text-sm font-bold text-[var(--hw-ink)]">{name}</h3>
              <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">{description}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
