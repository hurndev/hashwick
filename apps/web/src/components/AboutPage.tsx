import React from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  GitBranch,
  Globe,
  KeyRound,
  Lock,
  Mail,
  RotateCcw,
  ShieldCheck,
  Shuffle,
  Upload,
} from 'lucide-react';
import { chainName, chainTicker, type HashwickChain } from '../lib/chainConfig';
import { BackButton } from './BackButton';

const DISCORD_INVITE_URL = 'https://discord.gg/Zx2Jt2kevz';
const CONTACT_EMAIL = 'hurndev@proton.me';

/** Discord brand mark (Simple Icons path), tinted via `currentColor`. */
const DiscordIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.445.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.058a.082.082 0 0 0 .031.056 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.128 12.3 12.3 0 0 1-1.873.891.077.077 0 0 0-.041.107c.36.698.772 1.363 1.225 1.993a.076.076 0 0 0 .084.029 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.055c.5-5.177-.839-9.674-3.549-13.66a.061.061 0 0 0-.031-.029ZM8.02 15.331c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" />
  </svg>
);

interface AboutPageProps {
  chain?: HashwickChain;
  onOpenHowItWorks: () => void;
  onBack: () => void;
}

export const AboutPage: React.FC<AboutPageProps> = ({
  chain = 'bch',
  onOpenHowItWorks,
  onBack,
}) => {
  const isKaspa = chain === 'kaspa';
  const networkName = chainName(chain);
  const ticker = chainTicker(chain);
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
            delivers. Hashwick replaces custodial middlemen with an open, atomic swap on{' '}
            {networkName}.
          </p>
        </div>
      </div>

      {/* Core Principles */}
      <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Lock className="h-5 w-5 text-[var(--hw-verified)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Private &amp; Atomic</h2>
          <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
            Payment and file decryption happen atomically. Only the buyer gets the key, the seller
            cannot take funds without releasing it, and unclaimed orders refund automatically.
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Shuffle className="h-5 w-5 text-[var(--hw-accent)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Verified Previews</h2>
          <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
            Random samples are selected by the blockchain itself, proving the encrypted
            file is real before anyone pays without giving the whole file away.
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <ShieldCheck className="h-5 w-5 text-[var(--hw-accent)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Zero Custody</h2>
          <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
            Storefronts never hold funds, plaintext files, or decryption keys. Both buyers and
            creators transact directly from their own devices and wallets.
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-2">
          <Globe className="h-5 w-5 text-[var(--hw-verified)]" />
          <h2 className="text-base font-bold text-[var(--hw-ink)]">Open &amp; Permissionless</h2>
          <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
            Built on an open protocol, so anyone can sell, buy, or launch their own storefront with
            no accounts or gatekeepers.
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
              body: `The file is encrypted locally on the creator’s device, signed with their post-quantum identity, and anchored on ${networkName}. The decryption key never leaves the creator’s device.`,
            },
            {
              icon: ShieldCheck,
              step: '2',
              title: `Buyer requests a sealed proof (0 ${ticker} locked)`,
              body: 'Your browser sends a one-time post-quantum key (ML-KEM-768). If any authenticated seller client is online, it seals a zero-knowledge proof to your key within the Instant deadline; otherwise the request waits for the seller’s next Manual response.',
            },
            {
              icon: KeyRound,
              step: '3',
              title: `Atomic swap on ${networkName}`,
              body: `After verifying the proof, you lock ${ticker} into a temporary escrow contract. To collect payment, the seller reveals the secret preimage on-chain, and your browser downloads the encrypted files, verifies their hashes, and decrypts them locally.`,
            },
            {
              icon: RotateCcw,
              step: '4',
              title: 'Automatic refund if unclaimed',
              body: `If an escrow goes unclaimed, the ${networkName} timelock expires and your browser key reclaims 100% of your ${ticker} without needing seller cooperation.`,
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
                  <h3 className="text-base font-bold text-[var(--hw-ink)]">
                    {item.step}. {item.title}
                  </h3>
                  <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">{item.body}</p>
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
            <h2 className="text-lg font-bold text-[var(--hw-ink)]">Know what you&apos;re buying before you pay</h2>
            <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
              Hashwick can randomly sample the actual files for sale (audio and video clips, masked image bands, book or comic pages, and text excerpts), including across multi-file releases. A confirmed {networkName} block hash makes the selection, so the seller cannot showcase only the best parts.
            </p>
          </div>
        </div>
        <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
          Your browser verifies that every random sample and free preview belongs to the exact package for sale and displays it inline without ever revealing a whole file, so you get a more representative preview with less need to trust the seller.
        </p>
      </section>

      {/* Practical answers for first-time users and protocol-savvy readers. */}
      <section className="space-y-5">
        <h2 className="font-wordmark text-xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">
          Common questions
        </h2>
        <div className="overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)]">
          {[
            {
              question: 'Why use Hashwick instead of sending crypto directly to a creator?',
              answer:
                `With a direct crypto payment, every buyer has to trust that the seller stays online, won’t ghost them, and hasn’t left an abandoned listing up that swallows funds. Hashwick removes that per-sale delivery trust: a seller cannot claim your ${ticker} without releasing the exact decryption key for the listed file, and unclaimed escrows refund automatically. Because payment and key release happen together on-chain, there is no dispute over whether the key was actually delivered.`,
            },
            {
              question: 'Does Hashwick guarantee the file contains what is advertised?',
              answer:
                'No cryptographic swap can judge artistic quality or inspect arbitrary contents before decryption, so you still look to creator reputation, verified domains, free previews, random samples, and signed buyer defect reports for the file itself. What Hashwick guarantees is that every buyer receives the exact same key to the exact same committed file, so a seller cannot selectively scam individual buyers, serve a tampered copy to one person, or take payment without delivering.',
            },
            {
              question: 'Do I need an account?',
              answer:
                `No. Your ${ticker} wallet authorizes payments, while your browser vault holds the keys needed for purchases, refunds, or seller fulfilment. There is no Hashwick password or custodial account balance.`,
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
                `New purchases use Manual delivery until an authenticated seller client comes online. You can wait without funding, or fund a valid offer with the displayed refund timeout. If the seller never claims, your browser can recover the ${ticker} after that timeout.`,
            },
            {
              question: 'Who can issue a refund?',
              answer:
                'You do not need anyone’s approval. After the escrow’s agreed timeout, the refund key in your buyer vault can sign and broadcast the refund yourself. Before funding, you can simply cancel the request.',
            },
            {
              question: 'What if I refresh or lose my browser data?',
              answer:
                'A refresh is fine: active purchases are restored from the local buyer vault. For device loss or cleared browser data, download an encrypted backup file protected by your password, or save individual receipt files. Files you already downloaded and decrypted are not affected.',
            },
            {
              question: 'What fees am I paying?',
              answer:
                `Buyers pay the listed price plus the normal ${ticker} network fee. Hashwick takes 0% of sales. A storefront may charge sellers a separately disclosed listing submission fee and ordinary network fee when anchoring a new listing.`,
            },
            {
              question: 'Can a seller swap the file after I pay?',
              answer:
                'Not undetectably. The signed listing commits to the encrypted archive and master key, and the zero-knowledge proof ties the seller’s eventual on-chain secret to that same key. Your browser verifies these commitments before payment and authenticates every decrypted chunk.',
            },
            {
              question: `Does “post-quantum” mean ${networkName} signatures are post-quantum?`,
              answer:
                `No. Creator identity, signatures, key exchange, and the proof system use post-quantum cryptography. The final ${ticker} spend still uses ${networkName}’s existing signature rules. That L1 assumption is separate and should not be confused with the application-layer PQ protections.`,
            },
            {
              question: 'Who keeps the file available, and can a storefront delist it?',
              answer:
                'The encrypted archive lives on the indexer or the mirrors included in the signed listing, so long-term availability depends on those hosts. A storefront can moderate or delist content, but it cannot decrypt your purchase or change the signed protocol record. Open mirrors and other storefronts can use the same public data.',
            },
            {
              question: 'Is Instant delivery completely risk-free?',
              answer: isKaspa
                ? 'No system should promise that. Instant uses a short ~20-minute relative timelock and fast Kaspa confirmations (~10 blocks/second) before claiming. The escrow script and ZK circuit also need independent security review before mainnet use.'
                : 'No system should promise that. Instant uses a short 2-block refund timeout and seller-side 0-conf checks, including Double-Spend Proofs and confirmed-parent checks. Higher-value Next Block purchases wait for a confirmation. The escrow and ZK circuit also need independent security review before mainnet use.',
            },
          ].map((item, index, items) => (
            <details
              key={item.question}
              className={`group ${index > 0 ? 'border-t border-[var(--hw-border)]' : ''} ${index === items.length - 1 ? '' : ''}`}
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 text-base font-semibold text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]/55 transition-colors [&::-webkit-details-marker]:hidden">
                {item.question}
                <ChevronDown className="h-4 w-4 shrink-0 text-[var(--hw-ink-faint)] transition-transform group-open:rotate-180" />
              </summary>
              <p className="px-5 pt-2.5 pb-6 pr-12 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                {item.answer}
              </p>
            </details>
          ))}
        </div>
      </section>

      {/* Link to Deep-Dive Visual Flowchart Page */}
      <section className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-6 sm:p-7 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-base font-mono-code uppercase tracking-wider text-[var(--hw-accent)] font-semibold">
            <GitBranch className="h-3.5 w-3.5" />
            Under the hood
          </div>
          <h2 className="text-lg font-bold text-[var(--hw-ink)]">
            Explore the Protocol Flowchart
          </h2>
          <p className="text-base text-[var(--hw-ink-muted)]">
            See how the blind post-quantum mailbox, automatic or manual fulfillment, zero-knowledge
            proof, and {chainName(chain)} escrow work together.
          </p>
        </div>

        <button
          onClick={onOpenHowItWorks}
          className="inline-flex items-center justify-center gap-2 rounded-xl px-5 py-3 text-base font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer shrink-0"
        >
          View Flowchart
          <ArrowRight className="h-4 w-4" />
        </button>
      </section>

      {/* Community & Contact */}
      <section className="space-y-5">
        <h2 className="font-wordmark text-xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">
          Get in touch
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <a
            href={DISCORD_INVITE_URL}
            target="_blank"
            rel="noreferrer"
            className="group rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex flex-col gap-3 hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          >
            <div className="h-9 w-9 rounded-xl bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] flex items-center justify-center shrink-0 text-[var(--hw-accent)]">
              <DiscordIcon className="h-4 w-4" />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-base font-bold text-[var(--hw-ink)]">Join the Discord</h3>
              <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
                Chat with other users and the developer.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 text-sm font-bold text-[var(--hw-accent)] group-hover:underline">
              discord.gg/Zx2Jt2kevz
              <ArrowUpRight className="h-3.5 w-3.5" />
            </span>
          </a>

          <a
            href={`mailto:${CONTACT_EMAIL}`}
            className="group rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex flex-col gap-3 hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          >
            <div className="h-9 w-9 rounded-xl bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] flex items-center justify-center shrink-0 text-[var(--hw-verified)]">
              <Mail className="h-4 w-4" />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-base font-bold text-[var(--hw-ink)]">Email the developer</h3>
              <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
                Questions, feedback, or a listing issue — send an email directly.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 text-sm font-mono-code font-bold text-[var(--hw-verified)] group-hover:underline break-all">
              {CONTACT_EMAIL}
            </span>
          </a>
        </div>
      </section>
    </div>
  );
};
