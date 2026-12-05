import React, { useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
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

const ACTOR_STYLES: Record<Actor, { label: string; badge: string; border: string }> = {
  buyer: {
    label: 'Buyer Browser',
    badge: 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]',
    border: 'border-[var(--hw-accent)]/35',
  },
  seller: {
    label: 'Seller Device',
    badge: 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]',
    border: 'border-[var(--hw-warning)]/35',
  },
  indexer: {
    label: 'Blind Storefront',
    badge: 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]',
    border: 'border-[var(--hw-border-strong)]',
  },
  bch: {
    label: 'Bitcoin Cash L1',
    badge: 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]',
    border: 'border-[var(--hw-verified)]/40',
  },
};

interface FlowNodeProps {
  actor: Actor;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
  formula?: string;
}

const FlowNode: React.FC<FlowNodeProps> = ({ actor, icon: Icon, title, body, formula }) => {
  const style = ACTOR_STYLES[actor];
  return (
    <div
      className={`rounded-2xl border ${style.border} bg-[var(--hw-surface)] p-5 space-y-2.5 shadow-sm`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-xl bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] flex items-center justify-center shrink-0 text-[var(--hw-ink)]">
            <Icon className="h-4 w-4" />
          </div>
          <h3 className="text-sm sm:text-base font-bold text-[var(--hw-ink)]">{title}</h3>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 font-mono-code text-xs font-semibold ${style.badge}`}
        >
          {style.label}
        </span>
      </div>
      <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">{body}</p>
      {formula && (
        <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3 py-2 font-mono-code text-xs text-[var(--hw-ink)] overflow-x-auto">
          {formula}
        </div>
      )}
    </div>
  );
};

const FlowArrow: React.FC<{ label?: string }> = ({ label }) => (
  <div className="flex flex-col items-center py-1.5 select-none">
    <div className="h-5 w-px bg-[var(--hw-border-strong)]" />
    {label && (
      <span className="my-1 rounded-full border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-0.5 font-mono-code text-xs text-[var(--hw-ink-muted)]">
        {label}
      </span>
    )}
    <ArrowDown className="h-4 w-4 text-[var(--hw-ink-faint)] -mt-0.5" />
  </div>
);

export const HowItWorksPage: React.FC<HowItWorksPageProps> = ({
  onBackToAbout,
  onBackToMarket,
}) => {
  const [flowMode, setFlowMode] = useState<FlowMode>('instant');

  return (
    <div className="max-w-4xl mx-auto space-y-10">
      {/* Top Bar + Title */}
      <div className="space-y-4 pb-6 border-b border-[var(--hw-border)]">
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

        <div className="space-y-2">
          <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.03em] text-[var(--hw-ink)]">
            How Hashwick Works Under the Hood
          </h1>
          <p className="text-sm sm:text-base text-[var(--hw-ink-muted)]">
            Every listing uses one unified protocol with zero port forwarding. The storefront acts
            only as a blind relay—it can never decrypt files or steal keys, even after a sale.
          </p>
        </div>

        {/* Legend + Dynamic Presence Toggle */}
        <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {(['buyer', 'seller', 'indexer', 'bch'] as Actor[]).map((actor) => (
              <span
                key={actor}
                className={`rounded-full px-3 py-1 font-mono-code text-xs font-semibold ${ACTOR_STYLES[actor].badge}`}
              >
                {ACTOR_STYLES[actor].label}
              </span>
            ))}
          </div>

          <div className="inline-flex rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-1 self-start">
            <button
              onClick={() => setFlowMode('instant')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                flowMode === 'instant'
                  ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                  : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
              }`}
            >
              <Zap className="h-3.5 w-3.5" />
              Server Online (Instant)
            </button>
            <button
              onClick={() => setFlowMode('manual')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                flowMode === 'manual'
                  ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                  : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
              }`}
            >
              <UserCheck className="h-3.5 w-3.5" />
              Server Offline (Manual)
            </button>
          </div>
        </div>
      </div>

      {/* PHASE 1: PUBLISH */}
      <section className="space-y-2">
        <div className="text-xs font-mono-code font-semibold uppercase tracking-[0.1em] text-[var(--hw-ink-faint)]">
          Phase 1 · Publish Once (No Server Required)
        </div>

        <div className="grid grid-cols-1 md:grid-cols-11 gap-3 items-center">
          <div className="md:col-span-5">
            <FlowNode
              actor="seller"
              icon={FileLock2}
              title="Encrypt Locally & Keep Key Private"
              body="Seller encrypts the file with a random master key K_master, commits to its hash h_master, and signs the listing with ML-DSA-65. K_master never leaves the seller's device."
              formula="C = AES-256-GCM(file, K_master)   ·   h_master = SHA256(K_master)"
            />
          </div>

          <div className="md:col-span-1 flex justify-center">
            <ArrowDown className="h-4 w-4 text-[var(--hw-ink-faint)] md:-rotate-90" />
          </div>

          <div className="md:col-span-5">
            <FlowNode
              actor="bch"
              icon={ShieldCheck}
              title="Upload Opaque Blob & Anchor on BCH"
              body="Only the encrypted ciphertext C is uploaded to the storefront (or any HTTPS mirror). The listing hash is anchored on Bitcoin Cash so anyone can verify authenticity."
              formula='OP_RETURN "HWK1" <creator_id_20B> <listing_sha256>'
            />
          </div>
        </div>
      </section>

      <FlowArrow label="Same listing flips Instant ↔ Manual automatically via signed heartbeats" />

      {/* PHASE 2: BLIND PQ-SEALED MAILBOX */}
      <section className="space-y-2">
        <div className="text-xs font-mono-code font-semibold uppercase tracking-[0.1em] text-[var(--hw-ink-faint)]">
          Phase 2 · Blind Post-Quantum Sealed Offer (Before Payment)
        </div>

        <div className="max-w-2xl mx-auto">
          <FlowNode
            actor="buyer"
            icon={Mail}
            title="Send One-Time ML-KEM-768 Public Key (0 BCH Locked)"
            body="Buyer's browser generates a fresh ephemeral ML-KEM-768 keypair and drops the public key into the storefront's blind mailbox. No BCH is locked yet."
            formula="(buyer_pk, buyer_sk) = ML-KEM-768.KeyGen()   →   POST /api/requests"
          />

          <FlowArrow
            label={
              flowMode === 'instant'
                ? 'Outbound SSE pushes request to seller server (no port forwarding!)'
                : 'Request waits in mailbox until seller opens Seller Dashboard'
            }
          />

          {flowMode === 'instant' ? (
            <FlowNode
              actor="seller"
              icon={Radio}
              title="Outbound Server Seals Offer in <1s"
              body="Seller's lightweight server connects outbound-only (no router port forwarding, no public IP). It picks a fresh secret t, proves e wraps K_master with 128-bit PQ ZK (pi_wrap), and seals the offer strictly to buyer_pk."
              formula='envelope = ML-KEM-768.Seal(buyer_pk, { h_t, e, pi_wrap })'
            />
          ) : (
            <FlowNode
              actor="seller"
              icon={UserCheck}
              title="Seller Approves & Seals Offer in Dashboard"
              body="When the seller opens Hashwick, they click Approve & Seal Offer. Their device picks a fresh secret t, generates pi_wrap, and seals (h_t, e, pi_wrap) strictly to buyer_pk before posting it to the mailbox."
              formula='envelope = ML-KEM-768.Seal(buyer_pk, { h_t, e, pi_wrap })'
            />
          )}

          {/* Blind Indexer Callout */}
          <div className="my-3 rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)]/70 p-4 flex items-start gap-3">
            <EyeOff className="h-5 w-5 text-[var(--hw-verified)] shrink-0 mt-0.5" />
            <div className="space-y-1 text-sm">
              <div className="font-bold text-[var(--hw-ink)]">
                Why the storefront can never read your files
              </div>
              <p className="text-[var(--hw-ink-muted)] leading-relaxed">
                The wrapped key <code className="font-mono-code text-[var(--hw-ink)]">e</code> only
                travels inside the buyer&apos;s{' '}
                <code className="font-mono-code text-[var(--hw-ink)]">ML-KEM-768</code> ciphertext.
                Even after preimage{' '}
                <code className="font-mono-code text-[var(--hw-ink)]">t</code> becomes public on
                Bitcoin Cash, the storefront never saw{' '}
                <code className="font-mono-code text-[var(--hw-ink)]">e</code>—so it can never
                derive <code className="font-mono-code text-[var(--hw-ink)]">K_master</code>.
              </p>
            </div>
          </div>

          <FlowArrow label="Opaque sealed envelope + encrypted archive C downloaded before paying" />

          <FlowNode
            actor="buyer"
            icon={Cpu}
            title="Unseal & Verify ZK Proof Locally in WASM"
            body="Buyer decrypts the envelope with buyer_sk, verifies the 128-bit PQ proof pi_wrap in ~180 ms, and downloads encrypted file C before sending a single satoshi."
            formula="verify_kkw(h_t, h_master, e, pi_wrap) == true ✓"
          />
        </div>
      </section>

      <FlowArrow label="Proof verified & encrypted file C held locally — safe to pay" />

      {/* PHASE 3: LOCK ESCROW */}
      <section className="space-y-2">
        <div className="text-xs font-mono-code font-semibold uppercase tracking-[0.1em] text-[var(--hw-ink-faint)]">
          Phase 3 · Lock BCH in Smart-Contract Escrow
        </div>

        <div className="max-w-2xl mx-auto">
          <FlowNode
            actor="buyer"
            icon={Lock}
            title="Fund P2SH32 HashLockEscrow"
            body="Buyer derives a local ephemeral refund key in their browser vault and sends BCH from any wallet to the deterministic P2SH32 escrow address."
            formula="HashLockEscrow(buyerPk, sellerPk, h_t, refundTimeoutBlocks)"
          />
        </div>
      </section>

      {/* VISUAL DECISION DIAMOND & SPLIT BRANCHES */}
      <div className="flex flex-col items-center pt-1">
        <div className="h-5 w-px bg-[var(--hw-border-strong)]" />
        <div className="rounded-2xl border-2 border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-5 py-2.5 text-center shadow-sm">
          <div className="font-mono-code text-xs font-bold uppercase tracking-wider text-[var(--hw-ink)]">
            Two Enforced Outcomes
          </div>
          <div className="text-xs text-[var(--hw-ink-muted)] mt-0.5">
            Bitcoin Cash enforces that exactly one path executes
          </div>
        </div>

        {/* Visual Split Connector (Desktop) */}
        <div className="hidden md:flex flex-col items-center w-full max-w-3xl">
          <div className="h-5 w-px bg-[var(--hw-border-strong)]" />
          <div className="w-1/2 h-px bg-[var(--hw-border-strong)]" />
          <div className="w-1/2 flex justify-between">
            <div className="flex flex-col items-center">
              <div className="h-5 w-px bg-[var(--hw-verified)]" />
              <ArrowDown className="h-4 w-4 text-[var(--hw-verified)] -mt-0.5" />
            </div>
            <div className="flex flex-col items-center">
              <div className="h-5 w-px bg-[var(--hw-warning)]" />
              <ArrowDown className="h-4 w-4 text-[var(--hw-warning)] -mt-0.5" />
            </div>
          </div>
        </div>
        <div className="md:hidden py-2">
          <ArrowDown className="h-4 w-4 text-[var(--hw-ink-faint)]" />
        </div>
      </div>

      {/* PHASE 4: SIDE-BY-SIDE BRANCHING OUTCOMES */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
        {/* LEFT BRANCH: HAPPY PATH */}
        <div className="rounded-2xl border border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)]/25 p-5 space-y-2">
          <div className="inline-flex items-center gap-2 text-xs font-mono-code font-bold uppercase tracking-wider text-[var(--hw-verified)] pb-1">
            <CheckCircle2 className="h-4 w-4" />
            Path A · Seller Claims Payment
          </div>

          {flowMode === 'instant' ? (
            <FlowNode
              actor="seller"
              icon={Zap}
              title="3.5s BCH DSProof Check (Auto)"
              body="Seller's outbound server receives the funded event, waits 3.5s for any BCH Double-Spend Proof, and confirms parent inputs are mined. (If unconfirmed change was spent, it waits 1 block automatically.)"
            />
          ) : (
            <FlowNode
              actor="seller"
              icon={UserCheck}
              title="Seller Claims in Dashboard"
              body="Next time the seller opens Hashwick (or turns their lightweight server back on), the funded escrow is claimed directly to cold storage."
            />
          )}

          <FlowArrow />

          <FlowNode
            actor="bch"
            icon={KeyRound}
            title="On-Chain claim(sellerSig, t)"
            body="The contract checks SHA256(t) == h_t and pays BCH straight to the seller's cold wallet. Publishing this tx reveals secret t on the blockchain."
            formula="require(sha256(preimage) == hashLock)"
          />

          <FlowArrow />

          <FlowNode
            actor="buyer"
            icon={Download}
            title="Extract t & Decrypt File"
            body="Buyer's browser reads preimage t from the claim transaction, combines it with their private unwrapped e, verifies h_master, and decrypts file C locally."
            formula='K_master = e XOR SHA256("wrap" || t)'
          />
        </div>

        {/* RIGHT BRANCH: REFUND PATH */}
        <div className="rounded-2xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)]/25 p-5 space-y-2">
          <div className="inline-flex items-center gap-2 text-xs font-mono-code font-bold uppercase tracking-wider text-[var(--hw-warning)] pb-1">
            <RotateCcw className="h-4 w-4" />
            Path B · Seller Never Claims
          </div>

          <FlowNode
            actor="bch"
            icon={Hourglass}
            title="Timelock Expires"
            body="If the seller goes offline and never claims, the BCH block height advances past the agreed timeout (e.g. 24h = 144 blocks, 48h = 288 blocks)."
            formula="require(this.age >= refundTimeoutBlocks)"
          />

          <FlowArrow />

          <FlowNode
            actor="buyer"
            icon={Wallet}
            title="Unilateral refund(buyerSig)"
            body="Using the ephemeral key saved in the browser vault (or JSON backup), the buyer broadcasts the refund transaction with zero cooperation from the seller."
            formula="100% of escrowed BCH → Buyer's refund address"
          />

          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4 text-sm text-[var(--hw-ink-muted)] leading-relaxed mt-3">
            <strong className="text-[var(--hw-ink)]">Why nobody can cheat:</strong> The seller
            cannot take BCH without revealing <code className="font-mono-code">t</code>,{' '}
            <code className="font-mono-code">pi_wrap</code> guarantees{' '}
            <code className="font-mono-code">t</code> unlocks the real file, and{' '}
            <code className="font-mono-code">ML-KEM-768</code> ensures the storefront never sees{' '}
            <code className="font-mono-code">e</code>.
          </div>
        </div>
      </section>

      {/* Compact Cryptographic Primitives Reference */}
      <section className="space-y-4 pt-4 border-t border-[var(--hw-border)]">
        <h2 className="text-xs font-mono-code font-semibold uppercase tracking-[0.1em] text-[var(--hw-ink-faint)]">
          Cryptographic Stack
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            {
              name: 'ML-DSA-65',
              tag: 'FIPS 204',
              desc: 'Post-quantum lattice signatures for creator identities, listings, and live heartbeats.',
            },
            {
              name: 'ML-KEM-768',
              tag: 'FIPS 203',
              desc: 'End-to-end post-quantum sealing so the storefront mailbox never sees wrapped keys.',
            },
            {
              name: 'KKW ZK (pi_wrap)',
              tag: '128-bit PQ',
              desc: 'Hash-based MPC-in-the-Head proof with zero trusted setup, verified in WASM.',
            },
            {
              name: 'CashScript + DSProof',
              tag: 'BCH P2SH32',
              desc: 'OP_SHA256 hash-lock escrow, BIP68 CSV refunds, and 0-conf double-spend alerts.',
            },
          ].map((item) => (
            <div
              key={item.name}
              className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-bold text-[var(--hw-ink)]">{item.name}</span>
                <span className="font-mono-code text-xs text-[var(--hw-accent)]">
                  {item.tag}
                </span>
              </div>
              <p className="text-xs leading-relaxed text-[var(--hw-ink-muted)]">{item.desc}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
