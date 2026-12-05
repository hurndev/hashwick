import React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  GitBranch,
  Globe,
  KeyRound,
  Lock,
  Radio,
  RotateCcw,
  ShieldCheck,
  Upload,
  Zap,
} from 'lucide-react';

interface AboutPageProps {
  onOpenHowItWorks: () => void;
  onOpenPublish: () => void;
  onBack: () => void;
}

export const AboutPage: React.FC<AboutPageProps> = ({
  onOpenHowItWorks,
  onOpenPublish,
  onBack,
}) => {
  return (
    <div className="max-w-3xl mx-auto space-y-12">
      {/* Back + Mission Hero */}
      <div className="space-y-6 pb-8 border-b border-[var(--hw-border)]">
        <button
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>

        <div className="space-y-4">
          <h1 className="font-wordmark text-3xl sm:text-4xl font-bold tracking-[-0.03em] leading-tight text-[var(--hw-ink)]">
            Direct digital commerce, without middlemen.
          </h1>
          <p className="text-base sm:text-lg leading-relaxed text-[var(--hw-ink-muted)]">
            Creators shouldn&apos;t have to hand over 10–30% of every sale or trust a marketplace
            with their files. Hashwick replaces custodial platforms with an open, post-quantum
            cryptographic swap on Bitcoin Cash.
          </p>
        </div>
      </div>

      {/* Core Principles */}
      <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Lock className="h-5 w-5 text-[var(--hw-verified)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Private &amp; Atomic</h2>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            Secured end-to-end with cryptography—only the buyer can access the file, and the seller
            is guaranteed to get paid.
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Zap className="h-5 w-5 text-[var(--hw-accent)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">0% Sales Cut</h2>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            Payments go straight from the buyer&apos;s escrow to the creator&apos;s cold wallet.
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Radio className="h-5 w-5 text-[var(--hw-accent)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Instant or Manual</h2>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            Approve orders manually whenever you open the app, or run a lightweight server for
            automatic instant delivery while online.
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Globe className="h-5 w-5 text-[var(--hw-verified)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Open &amp; Permissionless</h2>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            Built on an open protocol—anyone can sell, buy, or launch their own storefront with no
            accounts or gatekeepers.
          </p>
        </div>
      </section>

      {/* Plain-English How It Works */}
      <section className="space-y-5">
        <h2 className="font-wordmark text-xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">
          How a purchase works
        </h2>

        <div className="space-y-3">
          {[
            {
              icon: Upload,
              step: '1',
              title: 'Creator encrypts & adds a listing',
              body: 'The file is encrypted locally on the creator’s device, signed with their post-quantum identity, and anchored on Bitcoin Cash. The decryption key never leaves the creator’s device.',
            },
            {
              icon: ShieldCheck,
              step: '2',
              title: 'Buyer requests a sealed proof (0 BCH locked)',
              body: 'Your browser sends a one-time post-quantum key (ML-KEM-768). If any authenticated seller client is online, it seals a zero-knowledge proof to your key within the Instant deadline; otherwise the request waits for the seller’s next Manual response.',
            },
            {
              icon: KeyRound,
              step: '3',
              title: 'Atomic swap on Bitcoin Cash',
              body: 'After verifying the proof and downloading the encrypted file, you lock BCH into a temporary escrow contract. To collect payment, the seller reveals the secret preimage on-chain—immediately decrypting your file locally.',
            },
            {
              icon: RotateCcw,
              step: '4',
              title: 'Automatic refund if unclaimed',
              body: 'If an escrow goes unclaimed, the Bitcoin Cash timelock expires and your browser key reclaims 100% of your BCH without needing seller cooperation.',
            },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.step}
                className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex items-start gap-4"
              >
                <div className="h-9 w-9 rounded-xl bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] flex items-center justify-center shrink-0 text-[var(--hw-accent)]">
                  <Icon className="h-4 w-4" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm sm:text-base font-bold text-[var(--hw-ink)]">
                    {item.step}. {item.title}
                  </h3>
                  <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">{item.body}</p>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Link to Deep-Dive Visual Flowchart Page */}
      <section className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-6 sm:p-7 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-sm font-mono-code uppercase tracking-wider text-[var(--hw-accent)] font-semibold">
            <GitBranch className="h-3.5 w-3.5" />
            Under the hood
          </div>
          <h2 className="text-lg font-bold text-[var(--hw-ink)]">
            Explore the Protocol Flowchart
          </h2>
          <p className="text-sm text-[var(--hw-ink-muted)]">
            See how the blind post-quantum mailbox, automatic or manual fulfillment, zero-knowledge
            proof, and Bitcoin Cash escrow work together.
          </p>
        </div>

        <button
          onClick={onOpenHowItWorks}
          className="inline-flex items-center justify-center gap-2 rounded-xl px-5 py-3 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer shrink-0"
        >
          View Flowchart
          <ArrowRight className="h-4 w-4" />
        </button>
      </section>

      {/* Simple bottom actions */}
      <div className="flex flex-wrap items-center gap-3 pt-2">
        <button
          onClick={onBack}
          className="rounded-xl px-5 py-2.5 text-sm font-semibold border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
        >
          Browse Marketplace
        </button>
        <button
          onClick={onOpenPublish}
          className="rounded-xl px-5 py-2.5 text-sm font-semibold text-[var(--hw-accent)] hover:underline cursor-pointer"
        >
          Add listing →
        </button>
      </div>
    </div>
  );
};
