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
            A payment-for-decryption-key swap, settled on Bitcoin Cash. The storefront relays
            ciphertext and signatures, but never holds your BCH or the keys to your files.
          </p>
        </div>
      </header>

      {/* The entire protocol in one glance. */}
      <section className="grid grid-cols-1 md:grid-cols-3 overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)]">
        {[
          {
            icon: FileLock2,
            number: '01',
            title: 'Encrypt privately',
            body: 'The seller encrypts the file and signs the listing on their own device.',
          },
          {
            icon: Cpu,
            number: '02',
            title: 'Verify before paying',
            body: 'The buyer checks a sealed proof that the eventual on-chain secret unlocks the real file.',
          },
          {
            icon: Lock,
            number: '03',
            title: 'Claim or refund',
            body: 'The seller reveals the secret when claiming BCH. Otherwise, the buyer refunds after the timeout.',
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
          title="The listing never exposes its master key"
          description="Publishing requires only a seller device and a BCH wallet. A storefront or mirror can host the encrypted archive without being able to read it."
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
            <FileLock2 className="h-5 w-5 text-[var(--hw-warning)] mb-4" />
            <h3 className="text-base font-bold text-[var(--hw-ink)]">Encrypt and sign locally</h3>
            <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              A random <code className="font-mono-code">K_master</code> encrypts the archive in
              authenticated chunks. ML-DSA-65 signs the listing and its content hashes.
            </p>
            <code className="mt-4 block font-mono-code text-sm text-[var(--hw-ink)]">
              h_master = SHA256(K_master)
            </code>
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
            <ShieldCheck className="h-5 w-5 text-[var(--hw-verified)] mb-4" />
            <h3 className="text-base font-bold text-[var(--hw-ink)]">Anchor the public commitment</h3>
            <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Only ciphertext goes to storage. A small BCH transaction anchors the creator and
              listing hash, making revisions and provenance independently verifiable.
            </p>
            <code className="mt-4 block overflow-x-auto font-mono-code text-sm text-[var(--hw-ink)]">
              OP_RETURN “HWK1” &lt;creator&gt; &lt;listing_hash&gt;
            </code>
          </div>
        </div>
      </section>

      <section>
        <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-5 mb-7">
          <div className="space-y-1.5">
            <div className="font-mono-code text-sm font-semibold uppercase tracking-[0.1em] text-[var(--hw-accent)]">
              During checkout
            </div>
            <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
              One protocol, two fulfilment speeds
            </h2>
            <p className="max-w-2xl text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Availability changes how quickly the seller responds—not who controls the keys or escrow.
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
              {flowMode === 'instant' ? 'Seller client online.' : 'No seller client online.'}
            </strong>{' '}
            {flowMode === 'instant'
              ? 'Fresh signed presence lets a browser dashboard, seller server, or custom client return a sealed offer within 30 seconds. The escrow uses a fixed 2-block refund timeout.'
              : 'The encrypted request waits for any authenticated seller client. The buyer funds only after a valid offer arrives, using the longer refund timeout shown in the listing.'}
          </p>
        </div>

        <div>
          <FlowStep
            number="1"
            actor="buyer"
            icon={Mail}
            title="Create a private purchase request"
            body="The buyer generates a one-time ML-KEM-768 keypair. Only its public key goes into the storefront mailbox; no BCH has been locked and the seller never receives the buyer’s decryption secret."
            formula="(buyer_pk, buyer_sk) = ML-KEM-768.KeyGen()"
          />
          <FlowStep
            number="2"
            actor="seller"
            icon={flowMode === 'instant' ? Radio : UserCheck}
            title={flowMode === 'instant' ? 'Receive a sealed Instant offer' : 'Receive a sealed Manual offer'}
            body="An authenticated seller client chooses a fresh secret t and proves that it wraps the listing’s real master key. The proof and wrapped key are sealed directly to the buyer’s one-time public key."
            formula="envelope = ML-KEM-768.Seal(buyer_pk, { h_t, e, pi_wrap })"
          />
          <FlowStep
            number="3"
            actor="buyer"
            icon={Cpu}
            title="Verify the exchange locally"
            body="The buyer’s browser opens the envelope, checks the purchase mode and refund terms, and verifies the hash-based zero-knowledge proof in WASM. Payment cannot proceed on mismatched or invalid terms."
            formula="verify_kkw(h_t, h_master, e, pi_wrap) = true"
          />
          <FlowStep
            number="4"
            actor="bch"
            icon={Lock}
            title="Fund the exact reviewed escrow"
            body="The buyer reviews the unsigned transaction, then funds a deterministic P2SH32 HashLockEscrow from their own wallet. Their browser vault retains the independent refund key and recovery details."
            formula="HashLockEscrow(buyerPk, sellerPk, h_t, refundTimeoutBlocks)"
          />
        </div>

        <div className="mt-6 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex items-start gap-3">
          <EyeOff className="h-5 w-5 text-[var(--hw-verified)] shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-bold text-[var(--hw-ink)]">The relay stays blind throughout</h3>
            <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              The wrapped key travels only inside the buyer’s ML-KEM ciphertext. Even when the
              secret later appears on-chain, the storefront cannot reconstruct the master key from
              what it relayed.
            </p>
          </div>
        </div>
      </section>

      <section>
        <PhaseHeading
          eyebrow="Settlement"
          title="Two outcomes, enforced by the contract"
          description="The seller and buyer do not need to trust each other—or the storefront—to finish the exchange safely."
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
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">The claim reveals t on-chain</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    The escrow pays the seller only when the claim includes a valid signature and
                    the preimage matching <code className="font-mono-code">h_t</code>.
                  </p>
                </div>
              </li>
              <li className="flex gap-3">
                <Download className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                <div>
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">The browser derives and decrypts</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    The buyer extracts t from the claim, verifies the recovered master key, then
                    streams and authenticates the encrypted archive in 1 MiB chunks.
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
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">The agreed timeout expires</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    {flowMode === 'instant'
                      ? 'Instant purchases use 2 blocks from funding confirmation, approximately 20 minutes.'
                      : 'Manual purchases use the longer block timeout presented before payment, such as 48 hours.'}
                  </p>
                </div>
              </li>
              <li className="flex gap-3">
                <Wallet className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-warning)]" />
                <div>
                  <h4 className="text-sm font-bold text-[var(--hw-ink)]">The buyer refunds unilaterally</h4>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    The refund key in the buyer vault signs the recovery transaction. Neither the
                    seller nor Hashwick needs to approve it.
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
            <p className="mt-1 text-sm text-[var(--hw-ink-muted)]">The standards and contract behind each step.</p>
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
            ['ML-DSA-65', 'FIPS 204', 'Creator identities, signed listings, revisions, and presence.'],
            ['ML-KEM-768', 'FIPS 203', 'Buyer-specific sealed offers that keep the relay blind.'],
            ['KKW · pi_wrap', '128-bit PQ', 'Hash-based zero-knowledge proof with no trusted setup.'],
            ['CashScript', 'BCH P2SH32', 'Hash-lock settlement, CSV refunds, and DSProof checks.'],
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
