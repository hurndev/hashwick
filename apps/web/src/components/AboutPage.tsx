import React from 'react';
import {
  ArrowRight,
  ChevronDown,
  GitBranch,
  Globe,
  KeyRound,
  Lock,
  Radio,
  RotateCcw,
  ShieldCheck,
  Shuffle,
  Upload,
  Zap,
} from 'lucide-react';
import { BackButton } from './BackButton';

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
        <BackButton onClick={onBack} />

        <div className="space-y-4">
          <h1 className="font-wordmark text-3xl sm:text-4xl font-bold tracking-[-0.03em] leading-tight text-[var(--hw-ink)]">
            Direct digital commerce, without middlemen.
          </h1>
          <p className="text-base sm:text-lg leading-relaxed text-[var(--hw-ink-muted)]">
            Creators shouldn&apos;t have to hand over 10–30% of every sale or trust a marketplace
            with their files, and buyers shouldn&apos;t have to send crypto and hope the seller
            delivers. Hashwick replaces custodial middlemen with an open, atomic swap on Bitcoin
            Cash.
          </p>
        </div>
      </div>

      {/* Core Principles */}
      <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Lock className="h-5 w-5 text-[var(--hw-verified)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Private &amp; Atomic</h2>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            Payment and file decryption happen atomically. Only the buyer gets the key, the seller
            cannot take funds without releasing it, and unclaimed orders refund automatically.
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

      <section className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/25 p-5 sm:p-6 space-y-4">
        <div className="flex items-start gap-3">
          <Shuffle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--hw-verified)]" />
          <div className="space-y-1.5">
            <h2 className="text-lg font-bold text-[var(--hw-ink)]">Random previews, not cherry-picked ones</h2>
            <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              For EPUB books and CBZ comics, sellers can opt into random sampling. Once the listing confirms on Bitcoin Cash, that block&apos;s hash selects excerpts or pages from the committed file. The seller cannot choose only the best parts to show you.
            </p>
          </div>
        </div>
        <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
          Your browser checks the selection and cryptographic proofs locally, confirming that each preview belongs to the exact package you would buy. This reduces the trust needed in the seller; creator reputation and reviews still matter for everything outside the samples.
        </p>
        <p className="border-t border-[var(--hw-verified)]/20 pt-3 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
          Also included: multiple files and formats, fiat-pegged and pay-what-you-want pricing, free releases, hosting mirrors, and encrypted purchase backups protected by a 12-word recovery phrase.
        </p>
      </section>

      {/* Practical answers for first-time users and protocol-savvy readers. */}
      <section className="space-y-5">
        <div className="space-y-2">
          <h2 className="font-wordmark text-xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">
            Common questions
          </h2>
          <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
            The short answers about buying, selling, custody, and the cryptography underneath.
          </p>
        </div>
        <div className="overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)]">
          {[
            {
              question: 'Why use Hashwick instead of sending crypto directly to a creator?',
              answer:
                'With a direct crypto payment, every buyer has to trust that the seller stays online, won’t ghost them, and hasn’t left an abandoned listing up that swallows funds. Hashwick removes that per-sale delivery trust: a seller cannot claim your BCH without releasing the exact decryption key for the listed file, and unclaimed escrows refund automatically. Because payment and key release happen together on-chain, there is no dispute over whether the key was actually delivered.',
            },
            {
              question: 'Does Hashwick guarantee the file contains what is advertised?',
              answer:
                'No cryptographic swap can judge artistic quality or inspect arbitrary contents before decryption, so you still look to creator reputation, verified domains, previews, and signed buyer defect reports for the file itself. What Hashwick guarantees is that every buyer receives the exact same key to the exact same committed file, so a seller cannot selectively scam individual buyers, serve a tampered copy to one person, or take payment without delivering.',
            },
            {
              question: 'Do I need an account?',
              answer:
                'No. Your BCH wallet authorizes payments, while your browser vault holds the keys needed for purchases, refunds, or seller fulfilment. There is no Hashwick password or custodial account balance.',
            },
            {
              question: 'What am I actually buying?',
              answer:
                'A DRM-free digital file from the creator. Once downloaded, it is yours to keep and use under the creator’s stated license. Hashwick cannot remotely revoke access, add tracking, or lock the file to one device.',
            },
            {
              question: 'Can Hashwick or the storefront read my purchase?',
              answer:
                'No. The file is encrypted before upload, and the offer containing its wrapped key is sealed specifically to your browser’s one-time key. The storefront relays ciphertext but never receives the plaintext master key.',
            },
            {
              question: 'What happens if the seller is offline?',
              answer:
                'New purchases use Manual delivery until an authenticated seller client comes online. You can wait without funding, or fund a valid offer with the displayed refund timeout. If the seller never claims, your browser can recover the BCH after that timeout.',
            },
            {
              question: 'Who can issue a refund?',
              answer:
                'You do not need anyone’s approval. After the escrow’s agreed block timeout, the refund key in your buyer vault can sign and broadcast the refund yourself. Before funding, you can simply cancel the request.',
            },
            {
              question: 'What if I refresh or lose my browser data?',
              answer:
                'A refresh is fine: active purchases are restored from the local buyer vault. For device loss or cleared browser data, create a 12-word recovery phrase and back up your purchases, or save individual receipt files. Files you already downloaded and decrypted are not affected.',
            },
            {
              question: 'What fees am I paying?',
              answer:
                'Buyers pay the listed price plus the normal BCH network fee. Hashwick takes 0% of sales. A storefront may charge sellers a separately disclosed listing submission fee and ordinary network fee when anchoring a new listing.',
            },
            {
              question: 'Can a seller swap the file after I pay?',
              answer:
                'Not undetectably. The signed listing commits to the encrypted archive and master key, and the zero-knowledge proof ties the seller’s eventual on-chain secret to that same key. Your browser verifies these commitments before payment and authenticates every decrypted chunk.',
            },
            {
              question: 'Does “post-quantum” mean Bitcoin Cash signatures are post-quantum?',
              answer:
                'No. Creator identity, signatures, key exchange, and the proof system use post-quantum cryptography. The final BCH spend still uses Bitcoin Cash’s existing signature rules. That L1 assumption is separate and should not be confused with the application-layer PQ protections.',
            },
            {
              question: 'Who keeps the file available, and can a storefront delist it?',
              answer:
                'The encrypted archive lives on the indexer or the mirrors included in the signed listing, so long-term availability depends on those hosts. A storefront can moderate or delist content, but it cannot decrypt your purchase or change the signed protocol record. Open mirrors and other storefronts can use the same public data.',
            },
            {
              question: 'Is Instant delivery completely risk-free?',
              answer:
                'No system should promise that. Instant uses a short 2-block refund timeout and seller-side 0-conf checks, including Double-Spend Proofs and confirmed-parent checks. Higher-value Next Block purchases wait for a confirmation. The escrow and ZK circuit also need independent security review before mainnet use.',
            },
          ].map((item, index, items) => (
            <details
              key={item.question}
              className={`group ${index > 0 ? 'border-t border-[var(--hw-border)]' : ''} ${index === items.length - 1 ? '' : ''}`}
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 text-sm sm:text-base font-semibold text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]/55 transition-colors [&::-webkit-details-marker]:hidden">
                {item.question}
                <ChevronDown className="h-4 w-4 shrink-0 text-[var(--hw-ink-faint)] transition-transform group-open:rotate-180" />
              </summary>
              <p className="px-5 pb-5 pr-12 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                {item.answer}
              </p>
            </details>
          ))}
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
