import React, { useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  CheckCircle2,
  Cpu,
  Download,
  FileLock2,
  Hourglass,
  KeyRound,
  Lock,
  RotateCcw,
  Server,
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
type Actor = 'buyer' | 'seller' | 'bch';

const ACTOR_STYLES: Record<Actor, { label: string; badge: string; border: string }> = {
  buyer: {
    label: 'Buyer Browser',
    badge: 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]',
    border: 'border-[var(--hw-accent)]/35',
  },
  seller: {
    label: 'Seller',
    badge: 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]',
    border: 'border-[var(--hw-warning)]/35',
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
          className={`rounded-full px-2.5 py-0.5 font-mono-code text-[11px] font-semibold ${style.badge}`}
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
      <span className="my-1 rounded-full border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-0.5 font-mono-code text-[11px] text-[var(--hw-ink-muted)]">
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
            A visual walkthrough of how a buyer gets a guaranteed decryption key and a seller gets
            guaranteed Bitcoin Cash—with no trusted third party.
          </p>
        </div>

        {/* Legend + Fulfillment Mode Toggle */}
        <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {(['buyer', 'seller', 'bch'] as Actor[]).map((actor) => (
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
              Automated (0-conf)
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
              Manual (No Server)
            </button>
          </div>
        </div>
      </div>

      {/* PHASE 1: PUBLISH */}
      <section className="space-y-2">
        <div className="text-xs font-mono-code font-semibold uppercase tracking-[0.1em] text-[var(--hw-ink-faint)]">
          Phase 1 · Publish Once
        </div>

        <div className="grid grid-cols-1 md:grid-cols-11 gap-3 items-center">
          <div className="md:col-span-5">
            <FlowNode
              actor="seller"
              icon={FileLock2}
              title="Encrypt & Sign File"
              body="Seller encrypts the file with a random master key K_master, commits to its hash h_master, and signs the listing with ML-DSA-65."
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
              title="Anchor Listing on BCH"
              body="Encrypted file C is hosted on any HTTPS mirror. The listing hash is anchored on-chain so anyone can verify authenticity."
              formula='OP_RETURN "HWK1" <creator_id_20B> <listing_sha256>'
            />
          </div>
        </div>
      </section>

      <FlowArrow label="Buyer picks a release" />

      {/* PHASE 2: PROOF BEFORE PAYMENT */}
      <section className="space-y-2">
        <div className="text-xs font-mono-code font-semibold uppercase tracking-[0.1em] text-[var(--hw-ink-faint)]">
          Phase 2 · Zero-Knowledge Proof Before Payment
        </div>

        <div className="max-w-2xl mx-auto">
          {flowMode === 'instant' ? (
            <FlowNode
              actor="seller"
              icon={Server}
              title="Wrap Key & Prove Correctness"
              body="Seller picks a fresh random secret t, wraps K_master inside a one-time pad e, generates a 128-bit post-quantum ZK proof (pi_wrap), and seals it to the buyer via ML-KEM-768."
              formula='h_t = SHA256(t)   ·   e = K_master XOR SHA256("wrap" || t)'
            />
          ) : (
            <FlowNode
              actor="seller"
              icon={Hourglass}
              title="Reserve Pre-Signed Offer (Offline Seller)"
              body="No server needed: when publishing, the seller pre-generated single-use (h_t, e, pi_wrap) offers signed with ML-DSA-65. The buyer reserves one from the storefront."
              formula='h_t = SHA256(t_i)   ·   e = K_master XOR SHA256("wrap" || t_i)'
            />
          )}

          <FlowArrow label="Sealed offer (h_t, e, pi_wrap) + encrypted archive C" />

          <FlowNode
            actor="buyer"
            icon={Cpu}
            title="Verify Proof Locally in Browser WASM"
            body="Before paying anything, the buyer's browser verifies pi_wrap in ~180 ms. This mathematically guarantees that whoever reveals preimage t automatically hands over the true K_master for file C."
            formula="verify_kkw(h_t, h_master, e, pi_wrap) == true ✓"
          />
        </div>
      </section>

      <FlowArrow label="Proof verified — safe to pay" />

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
              title="3.5s BCH DSProof Safety Check"
              body="Seller daemon waits 3.5s for any Bitcoin Cash Double-Spend Proof and confirms parent inputs are mined. (If unconfirmed change was spent, it waits 1 block.)"
            />
          ) : (
            <FlowNode
              actor="seller"
              icon={UserCheck}
              title="Seller Opens Dashboard"
              body="Next time the seller comes online, they see the funded escrow in their Seller Dashboard and click Claim."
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
            body="Buyer's browser reads preimage t directly from the claim transaction, unwraps K_master, verifies h_master, and decrypts the file locally."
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
            body="If the seller is offline or refuses to claim, the BCH block height advances past the agreed timeout (e.g. 24h = 144 blocks, 72h = 432 blocks)."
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

          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4 text-xs text-[var(--hw-ink-muted)] leading-relaxed mt-3">
            <strong className="text-[var(--hw-ink)]">Why neither side can cheat:</strong> The seller
            cannot take your BCH without revealing <code className="font-mono-code">t</code>, and
            thanks to <code className="font-mono-code">pi_wrap</code>, revealing{' '}
            <code className="font-mono-code">t</code> is guaranteed to unlock the real decryption
            key.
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
              desc: 'Post-quantum lattice signatures for creator identities and listings.',
            },
            {
              name: 'ML-KEM-768',
              tag: 'FIPS 203',
              desc: 'Post-quantum key encapsulation sealing off-chain buyer/seller offers.',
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
                <span className="font-mono-code text-[11px] text-[var(--hw-accent)]">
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
