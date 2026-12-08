import React, { useState } from 'react';
import { chainName, chainTicker, type HashwickChain } from '../lib/chainConfig';
import { BlockMath, InlineMath } from './MathExpr';
import {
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
  Shuffle,
  UserCheck,
  Wallet,
  Zap,
} from 'lucide-react';

interface HowItWorksPageProps {
  chain?: HashwickChain;
  onBackToAbout: () => void;
}

type FlowMode = 'instant' | 'manual';
type Actor = 'buyer' | 'seller' | 'indexer' | 'chain';

function getActorStyle(actor: Actor, networkLabel: string): { label: string; badge: string } {
  switch (actor) {
    case 'buyer':
      return {
        label: 'Buyer browser',
        badge: 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]',
      };
    case 'seller':
      return {
        label: 'Seller device',
        badge: 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]',
      };
    case 'indexer':
      return {
        label: 'Blind relay',
        badge: 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]',
      };
    case 'chain':
      return {
        label: networkLabel,
        badge: 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]',
      };
  }
}

interface FlowStepProps {
  number: string;
  actor: Actor;
  chainLabel: string;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: React.ReactNode;
  formula?: string;
}

const FlowStep: React.FC<FlowStepProps> = ({
  number,
  actor,
  chainLabel,
  icon: Icon,
  title,
  body,
  formula,
}) => {
  const actorStyle = getActorStyle(actor, chainLabel);
  return (
    <article className="relative pl-12 sm:pl-16 pb-8 last:pb-0">
      <div className="absolute left-5 sm:left-7 top-10 bottom-0 w-px bg-[var(--hw-border)]" />
      <div className="absolute left-0 top-0 h-10 w-10 sm:h-14 sm:w-14 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] flex items-center justify-center font-mono-code text-base font-bold text-[var(--hw-accent)] shadow-sm">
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
          <span className={`rounded-full px-2.5 py-1 text-base font-medium ${actorStyle.badge}`}>
            {actorStyle.label}
          </span>
        </div>
        <div className="space-y-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">{body}</div>
        {formula && <BlockMath tex={formula} className="mt-4" />}
      </div>
    </article>
  );
};

const PhaseHeading: React.FC<{ eyebrow: string; title: string; description: string }> = ({
  eyebrow,
  title,
  description,
}) => (
  <div className="mb-6 space-y-1.5">
    <div className="font-mono-code text-base font-semibold uppercase tracking-[0.1em] text-[var(--hw-accent)]">
      {eyebrow}
    </div>
    <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">{title}</h2>
    <p className="max-w-2xl text-base leading-relaxed text-[var(--hw-ink-muted)]">
      {description}
    </p>
  </div>
);

export const HowItWorksPage: React.FC<HowItWorksPageProps> = ({
  chain = 'bch',
  onBackToAbout,
}) => {
  const [flowMode, setFlowMode] = useState<FlowMode>('instant');
  const isKaspa = chain === 'kaspa';
  const networkName = chainName(chain);
  const ticker = chainTicker(chain);

  return (
    <div className="max-w-5xl mx-auto space-y-14">
      <header className="space-y-7 pb-8 border-b border-[var(--hw-border)]">
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={onBackToAbout}
            className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-base font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            About
          </button>
        </div>
        <div className="max-w-3xl space-y-4">
          <div className="inline-flex items-center gap-2 font-mono-code text-base font-semibold uppercase tracking-[0.12em] text-[var(--hw-accent)]">
            <ShieldCheck className="h-4 w-4" />
            Protocol guide
          </div>
          <h1 className="font-wordmark text-3xl sm:text-4xl font-bold leading-[1.15] tracking-[-0.035em] text-[var(--hw-ink)]">
            How Hashwick works under the hood
          </h1>
          <p className="text-base sm:text-lg leading-relaxed text-[var(--hw-ink-muted)]">
            Hashwick swaps {chainName(chain)} directly for a file&apos;s decryption key on-chain.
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
            body: `Before locking any ${ticker}, the buyer verifies a zero-knowledge proof tying the seller’s hash-lock to the file’s real key.`,
          },
          {
            icon: Lock,
            number: '03',
            title: 'Claim or refund',
            body: `Claiming the ${ticker} forces the seller to publish the secret on-chain, decrypting the file. If they don’t claim in time, the buyer reclaims their ${ticker}.`,
          },
        ].map((item, index) => (
          <div
            key={item.number}
            className={`p-5 sm:p-6 ${index > 0 ? 'border-t md:border-t-0 md:border-l border-[var(--hw-border)]' : ''}`}
          >
            <div className="flex items-center justify-between mb-5">
              <item.icon className="h-5 w-5 text-[var(--hw-accent)]" />
              <span className="font-mono-code text-base text-[var(--hw-ink-faint)]">{item.number}</span>
            </div>
            <h2 className="text-base font-bold text-[var(--hw-ink)]">{item.title}</h2>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">{item.body}</p>
          </div>
        ))}
      </section>

      <section>
        <PhaseHeading
          eyebrow="Before checkout"
          title="The master key never leaves the seller’s device"
          description={`Publishing only requires a seller device and a ${ticker} wallet. Any storefront or mirror can host the encrypted file without being able to read it.`}
        />
        <div className="mb-4 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
          <KeyRound className="h-5 w-5 text-[var(--hw-accent)] mb-4" />
          <h3 className="text-base font-bold text-[var(--hw-ink)]">Derive a creator identity</h3>
          <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
            A seller starts from a local 24-word recovery phrase. From that seed, their device
            deterministically derives a long-term ML-DSA-65 identity keypair{' '}
            <InlineMath tex="(\mathrm{pk}_C,\, \mathrm{sk}_C)" /> and hashes the public key into a
            compact Bech32m creator ID <InlineMath tex="\mathrm{id}_C" /> (
            <code className="font-mono-code">hwk1...</code>). The same phrase also derives a
            private root key for one-time per-sale claim keys{' '}
            <InlineMath tex="(\mathrm{pk}_S,\, \mathrm{sk}_S)" />, so restoring the phrase on any
            device recovers both identity and claim access.
          </p>
          <BlockMath
            tex="\begin{aligned} &(\mathrm{pk}_C,\, \mathrm{sk}_C) \leftarrow \operatorname{ML\text{-}DSA\text{-}65.KeyGen}(\text{seed}) \\[0.35em] &\mathrm{id}_C = \operatorname{Bech32m}\!\left(\text{``hwk''},\; \operatorname{SHA256}(\text{``hashwick:pk:ml-dsa-65:v1''} \parallel \mathrm{pk}_C)\right) \end{aligned}"
            className="mt-4"
          />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 flex flex-col justify-between">
            <div>
              <FileLock2 className="h-5 w-5 text-[var(--hw-warning)] mb-4" />
              <h3 className="text-base font-bold text-[var(--hw-ink)]">Encrypt and sign locally</h3>
              <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                The seller&apos;s device generates a random 256-bit key{' '}
                <InlineMath tex="K_{\text{master}}" /> and encrypts the file in 1 MiB AES-256-GCM
                chunks. It then signs the listing, file hash, and commitment{' '}
                <InlineMath tex="h_{\text{master}}" /> using the creator&apos;s ML-DSA-65 identity
                key.
              </p>
            </div>
            <BlockMath tex="h_{\text{master}} = \operatorname{SHA256}(K_{\text{master}})" className="mt-4" />
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 flex flex-col justify-between">
            {isKaspa ? (
              <>
                <div>
                  <ShieldCheck className="h-5 w-5 text-[var(--hw-verified)] mb-4" />
                  <h3 className="text-base font-bold text-[var(--hw-ink)]">Anchor the listing on-chain</h3>
                  <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                    Only encrypted bytes are uploaded to storage. The listing hash{' '}
                    <InlineMath tex="h_{\text{listing}}" /> is signed with the creator&apos;s
                    ML-DSA-65 key and anchored on Kaspa, so anyone can verify the listing record and
                    later metadata revisions against the creator&apos;s identity and on-chain
                    anchor.
                  </p>
                </div>
                <BlockMath
                  tex="\operatorname{ML\text{-}DSA\text{-}65}(\mathrm{sk}_C,\, h_{\text{listing}}) + \text{Kaspa anchor}"
                  className="mt-4"
                />
              </>
            ) : (
              <>
                <div>
                  <ShieldCheck className="h-5 w-5 text-[var(--hw-verified)] mb-4" />
                  <h3 className="text-base font-bold text-[var(--hw-ink)]">Anchor the listing on-chain</h3>
                  <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                    Only encrypted bytes are uploaded to storage. A small BCH transaction writes the
                    creator ID <InlineMath tex="\mathrm{id}_C" /> and listing hash{' '}
                    <InlineMath tex="h_{\text{listing}}" /> to{' '}
                    <code className="font-mono-code">OP_RETURN</code>, so anyone can verify the
                    listing and later metadata updates directly against the blockchain.
                  </p>
                </div>
                <BlockMath
                  tex="\operatorname{OP\_RETURN}\;\text{``HWK1''} \parallel \mathrm{id}_C \parallel h_{\text{listing}}"
                  className="mt-4"
                />
              </>
            )}
          </div>
        </div>
      </section>

      <section>
        <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-5 mb-7">
          <div className="space-y-1.5">
            <div className="font-mono-code text-base font-semibold uppercase tracking-[0.1em] text-[var(--hw-accent)]">
              During checkout
            </div>
            <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
              Same atomic swap, online or offline
            </h2>
            <p className="max-w-2xl text-base leading-relaxed text-[var(--hw-ink-muted)]">
              Online sellers reply automatically within seconds; offline sellers reply whenever they
              next open their dashboard. The escrow rules and key custody stay identical in both
              modes.
            </p>
          </div>
          <div className="inline-flex self-start rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-1">
            <button
              onClick={() => setFlowMode('instant')}
              aria-pressed={flowMode === 'instant'}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-base font-semibold transition-colors cursor-pointer ${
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
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-base font-semibold transition-colors cursor-pointer ${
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
          <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
            <strong className="text-[var(--hw-ink)]">
              {flowMode === 'instant' ? 'Seller is online.' : 'Seller is offline.'}
            </strong>{' '}
            {flowMode === 'instant'
              ? isKaspa
                ? 'When a seller’s dashboard tab or server is broadcasting a signed online heartbeat, it replies with a sealed offer within 30 seconds. Instant escrows use a fixed ~20-minute relative timelock.'
                : 'When a seller’s dashboard tab or server is broadcasting a signed online heartbeat, it replies with a sealed offer within 30 seconds. Instant escrows use a fixed 2-block refund timeout.'
              : `The purchase request sits in the relay until the seller opens their dashboard or server and signs an offer. No ${ticker} is locked until that offer arrives and passes verification, and the escrow uses the longer refund timeout set on the listing.`}
          </p>
        </div>

        <div>
          <FlowStep
            number="1"
            actor="buyer"
            chainLabel={networkName}
            icon={Mail}
            title="Open a private channel"
            body={
              <p>
                The buyer&apos;s browser generates a fresh one-time ML-KEM-768 keypair and sends
                only the public key <InlineMath tex="\mathrm{pk}_B" /> to the relay. No {ticker} is
                locked yet; this simply gives the seller a private channel that only this buyer can
                decrypt.
              </p>
            }
            formula="(\mathrm{pk}_B,\, \mathrm{sk}_B) \leftarrow \operatorname{ML\text{-}KEM\text{-}768.KeyGen}()"
          />
          <FlowStep
            number="2"
            actor="seller"
            chainLabel={networkName}
            icon={KeyRound}
            title="Wrap the file key for this sale only"
            body={
              <p>
                Locking the escrow directly to <InlineMath tex="K_{\text{master}}" /> would publish
                the file&apos;s key to the whole blockchain after the first purchase. Instead, the
                seller picks a random 256-bit secret <InlineMath tex="t" /> just for this sale,
                hashes it into the on-chain lock <InlineMath tex="h_t" />, and masks{' '}
                <InlineMath tex="K_{\text{master}}" /> into a wrapped key{' '}
                <InlineMath tex="e" /> that only <InlineMath tex="t" /> can open.
              </p>
            }
            formula="\begin{aligned} &t \leftarrow \{0,1\}^{256} \\[0.35em] &h_t = \operatorname{SHA256}(t) \\[0.35em] &e = K_{\text{master}} \oplus \operatorname{SHA256}(\text{``hashwick:wrap:v1''} \parallel t) \end{aligned}"
          />
          <FlowStep
            number="3"
            actor="seller"
            chainLabel={networkName}
            icon={flowMode === 'instant' ? Radio : UserCheck}
            title={
              flowMode === 'instant'
                ? 'Prove the wrap and seal the Instant offer'
                : 'Prove the wrap and seal the Manual offer'
            }
            body={
              <p>
                The seller derives a fresh per-sale claim keypair{' '}
                <InlineMath tex="(\mathrm{pk}_S,\, \mathrm{sk}_S)" /> from their seed for this
                order and generates a zero-knowledge proof <InlineMath tex="\pi_{\text{wrap}}" />{' '}
                showing that <InlineMath tex="t" /> behind <InlineMath tex="h_t" /> unwraps{' '}
                <InlineMath tex="e" /> into the listing&apos;s real{' '}
                <InlineMath tex="h_{\text{master}}" />. They sign the offer with{' '}
                <InlineMath tex="\mathrm{sk}_C" /> (privately binding{' '}
                <InlineMath tex="\mathrm{pk}_S" /> to <InlineMath tex="\mathrm{id}_C" />) and seal
                it to <InlineMath tex="\mathrm{pk}_B" /> so the relay cannot read any of it.
              </p>
            }
            formula="\begin{aligned} &(\mathrm{pk}_S,\, \mathrm{sk}_S) \leftarrow \operatorname{DeriveClaimKey}(\text{seed},\, \text{offer\_id}) \\[0.35em] &\pi_{\text{wrap}} \leftarrow \operatorname{Prove}_{\text{KKW}}(h_t,\, h_{\text{master}},\, e;\; t) \\[0.35em] &\text{offer} = \operatorname{Sign}_{\mathrm{sk}_C}(h_t,\, e,\, \pi_{\text{wrap}},\, \mathrm{pk}_S,\, \text{price},\, \text{timeout}) \\[0.35em] &\text{envelope} = \operatorname{ML\text{-}KEM\text{-}768.Seal}(\mathrm{pk}_B,\, \text{offer}) \end{aligned}"
          />
          <FlowStep
            number="4"
            actor="buyer"
            chainLabel={networkName}
            icon={Cpu}
            title="Verify the proof before paying"
            body={
              <p>
                The buyer&apos;s browser opens the envelope with{' '}
                <InlineMath tex="\mathrm{sk}_B" />, checks the creator signature against{' '}
                <InlineMath tex="\mathrm{id}_C" />, confirms the agreed price and refund timeout,
                and verifies <InlineMath tex="\pi_{\text{wrap}}" /> locally in WebAssembly. If the
                proof, signature, or terms do not match <InlineMath tex="h_{\text{master}}" />,
                checkout stops before any wallet prompt appears.
              </p>
            }
            formula="\operatorname{Verify}_{\text{KKW}}(h_t,\, h_{\text{master}},\, e,\, \pi_{\text{wrap}}) \stackrel{?}{=} \mathrm{true}"
          />
          <FlowStep
            number="5"
            actor="chain"
            chainLabel={networkName}
            icon={Lock}
            title={`Lock ${ticker} in the escrow contract`}
            body={
              isKaspa ? (
                <p>
                  The buyer sends the agreed amount from their Kaspa wallet (via QR code or
                  connected wallet) to the deterministic P2SH HTLC escrow address. The script pays the
                  seller&apos;s Schnorr key <InlineMath tex="\mathrm{pk}_S" /> only when they supply
                  the secret <InlineMath tex="t" /> matching <InlineMath tex="h_t" />, or refunds
                  the buyer&apos;s ephemeral key <InlineMath tex="\mathrm{pk}_B" /> after the
                  relative timelock expires.
                </p>
              ) : (
                <p>
                  The buyer sends the agreed amount from their BCH wallet (via QR code or connected
                  wallet) to the deterministic P2SH32 escrow address. The contract enforces the full
                  price on-chain, supports topping up across up to 4 UTXOs, returns any overpayment
                  to <InlineMath tex="\mathrm{pkh}_{\text{change}}" />, and unlocks to{' '}
                  <InlineMath tex="\mathrm{pk}_S" /> with <InlineMath tex="t" /> or back to{' '}
                  <InlineMath tex="\mathrm{pk}_B" /> after the refund timeout.
                </p>
              )
            }
            formula={
              isKaspa
                ? '\\operatorname{KaspaHTLC}(\\mathrm{pk}_B,\\, \\mathrm{pk}_S,\\, h_t,\\, \\text{timeout})'
                : '\\operatorname{HashLockEscrow}(\\mathrm{pk}_B,\\, \\mathrm{pk}_S,\\, h_t,\\, \\text{timeout},\\, \\text{price},\\, \\mathrm{pkh}_{\\text{change}})'
            }
          />
        </div>

        <div className="mt-6 rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 flex items-start gap-3">
          <EyeOff className="h-5 w-5 text-[var(--hw-verified)] shrink-0 mt-0.5" />
          <div>
            <h3 className="text-base font-bold text-[var(--hw-ink)]">
              Why the relay stays blind and sales stay unlinkable
            </h3>
            <p className="mt-1 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              Public listings omit static {ticker} payout and escrow keys. Each offer derives a fresh{' '}
              <InlineMath tex="\mathrm{pk}_S" /> and seals the payout address (either a fresh address
              derived from a watch-only HD <code className="font-mono-code">xpub</code>/
              <code className="font-mono-code">tpub</code> in Anonymous mode, or a standard {ticker}{' '}
              address in Transparent mode) inside the buyer&apos;s ML-KEM-768 envelope, and the
              buyer&apos;s funding notice and seller&apos;s claim notice are encrypted end-to-end as
              well. The storefront never sees <InlineMath tex="e" />, <InlineMath tex="h_t" />, or
              on-chain transaction IDs.{' '}
              {isKaspa
                ? 'Only a buyer-filed dispute reveals the creator-signed offer linking an escrow back to a listing.'
                : 'Buyers can fund from CashFusion UTXOs and sellers can consolidate fresh xpub payouts with CashFusion; only a buyer-filed dispute reveals the creator-signed offer linking an escrow back to a listing.'}
            </p>
          </div>
        </div>
      </section>

      <section>
        <PhaseHeading
          eyebrow="Settlement"
          title={`Two outcomes, enforced by ${networkName}`}
          description={`Once ${ticker} is locked in the contract, finishing the trade depends only on the script rules, not on the seller or storefront cooperating.`}
        />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <article className="rounded-2xl border border-[var(--hw-verified)]/35 bg-[var(--hw-verified-soft)]/30 p-5 sm:p-6 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2 text-[var(--hw-verified)]">
                <CheckCircle2 className="h-5 w-5" />
                <h3 className="text-base font-bold">Seller claims · buyer unlocks</h3>
              </div>
              <ol className="mt-6 space-y-6">
                <li className="flex gap-3">
                  <KeyRound className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                  <div>
                    <h4 className="text-base font-bold text-[var(--hw-ink)]">
                      The claim publishes <InlineMath tex="t" plain /> on-chain
                    </h4>
                    <p className="mt-1 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                      To spend the escrow, the seller&apos;s claim transaction must include a valid
                      signature <InlineMath tex="\sigma_S" /> and the preimage{' '}
                      <InlineMath tex="t" /> satisfying{' '}
                      <InlineMath tex="\operatorname{SHA256}(t) = h_t" />
                      {isKaspa ? (
                        '.'
                      ) : (
                        <>
                          , while the contract verifies the full price is met and routes any surplus
                          change back to <InlineMath tex="\mathrm{pkh}_{\text{change}}" />.
                        </>
                      )}
                    </p>
                  </div>
                </li>
                <li className="flex gap-3">
                  <Download className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                  <div>
                    <h4 className="text-base font-bold text-[var(--hw-ink)]">
                      Unwrap <InlineMath tex="K_{\text{master}}" plain /> and decrypt locally
                    </h4>
                    <p className="mt-1 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                      The buyer&apos;s browser reads <InlineMath tex="t" /> from the claim
                      transaction, unwraps <InlineMath tex="K_{\text{master}}" /> from{' '}
                      <InlineMath tex="e" />, checks it against{' '}
                      <InlineMath tex="h_{\text{master}}" />, downloads the encrypted files, and
                      decrypts them in authenticated 1 MiB chunks.
                    </p>
                  </div>
                </li>
              </ol>
            </div>
            <BlockMath
              tex="\begin{aligned} &\operatorname{claim}(\sigma_S,\, t) \longrightarrow \text{seller paid} \\[0.35em] &K_{\text{master}} = e \oplus \operatorname{SHA256}(\text{``hashwick:wrap:v1''} \parallel t) \end{aligned}"
              className="mt-6 border-[var(--hw-verified)]/20 bg-[var(--hw-surface)]"
            />
          </article>

          <article className="rounded-2xl border border-[var(--hw-warning)]/35 bg-[var(--hw-warning-soft)]/25 p-5 sm:p-6 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2 text-[var(--hw-warning)]">
                <RotateCcw className="h-5 w-5" />
                <h3 className="text-base font-bold">Seller disappears · buyer refunds</h3>
              </div>
              <ol className="mt-6 space-y-6">
                <li className="flex gap-3">
                  <Hourglass className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-warning)]" />
                  <div>
                    <h4 className="text-base font-bold text-[var(--hw-ink)]">The timeout expires</h4>
                    <p className="mt-1 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                      {flowMode === 'instant'
                        ? isKaspa
                          ? 'Instant purchases lock for roughly 20 minutes after funding confirms (~12,000 DAA score steps at 10 blocks/second).'
                          : 'Instant purchases lock for 2 blocks after funding confirms (roughly 20 minutes).'
                        : 'Manual purchases use the longer refund timeout shown before payment (for example, 1 to 7 days).'}
                    </p>
                  </div>
                </li>
                <li className="flex gap-3">
                  <Wallet className="h-5 w-5 shrink-0 mt-0.5 text-[var(--hw-warning)]" />
                  <div>
                    <h4 className="text-base font-bold text-[var(--hw-ink)]">Reclaim 100% of your {ticker}</h4>
                    <p className="mt-1 text-base leading-relaxed text-[var(--hw-ink-muted)]">
                      Once the {isKaspa ? 'relative sequence timelock' : 'BIP68 relative timelock'}{' '}
                      expires, the refund key in your browser vault signs with{' '}
                      <InlineMath tex="\sigma_B" /> and broadcasts the refund transaction directly.
                      No approval from the seller or storefront is required.
                    </p>
                  </div>
                </li>
              </ol>
            </div>
            <BlockMath
              tex="\operatorname{refund}(\sigma_B) \text{ after timeout} \longrightarrow \text{buyer refunded}"
              className="mt-6 border-[var(--hw-warning)]/20 bg-[var(--hw-surface)]"
            />
          </article>
        </div>
      </section>

      <section>
        <PhaseHeading
          eyebrow="Verified previews"
          title="Random samples from the work itself"
          description={`A confirmed ${networkName} block, not the seller, picks samples from compatible files: audio or video clips, masked image bands, book or comic pages, and text excerpts.`}
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
            <Shuffle className="h-5 w-5 text-[var(--hw-verified)] mb-4" />
            <h3 className="text-base font-bold text-[var(--hw-ink)]">
              Selection cannot be cherry-picked
            </h3>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              The listing commits to the files before its anchor block exists. That block&apos;s
              hash selects the samples fairly, never revealing a whole file and never cherry-picked.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6">
            <ShieldCheck className="h-5 w-5 text-[var(--hw-verified)] mb-4" />
            <h3 className="text-base font-bold text-[var(--hw-ink)]">
              Previews belong to the purchase
            </h3>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              The seller reveals only the selected slice keys with{' '}
              <InlineMath tex="\pi_{\text{sample}}" /> proofs. Your browser verifies the selection,
              proofs, and file hashes locally before previewing inline.
            </p>
          </div>
        </div>
      </section>

      <section className="pt-2 border-t border-[var(--hw-border)]">
        <div className="py-6">
          <h2 className="text-lg font-bold text-[var(--hw-ink)]">Cryptographic stack</h2>
          <p className="mt-1 text-base text-[var(--hw-ink-muted)]">The primitives behind each step.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
            <div className="font-mono-code text-base text-[var(--hw-accent)]">FIPS 204</div>
            <h3 className="mt-2 text-base font-bold text-[var(--hw-ink)]">ML-DSA-65</h3>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              Post-quantum signatures for creator IDs, listings, revisions, and online heartbeats.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
            <div className="font-mono-code text-base text-[var(--hw-accent)]">FIPS 203</div>
            <h3 className="mt-2 text-base font-bold text-[var(--hw-ink)]">ML-KEM-768</h3>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              Post-quantum key encapsulation sealing each offer exclusively to one buyer.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
            <div className="font-mono-code text-base text-[var(--hw-accent)]">128-bit PQ</div>
            <h3 className="mt-2 text-base font-bold text-[var(--hw-ink)]">KKW Proofs</h3>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              Hash-based MPC-in-the-Head proofs tying escrow keys and revealed samples to the
              file&apos;s master key hash with no trusted setup.
            </p>
          </div>
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5">
            <div className="font-mono-code text-base text-[var(--hw-accent)]">
              {isKaspa ? 'Kaspa P2SH' : 'BCH P2SH32'}
            </div>
            <h3 className="mt-2 text-base font-bold text-[var(--hw-ink)]">
              {isKaspa ? 'Kaspa HTLC' : 'CashScript'}
            </h3>
            <p className="mt-2 text-base leading-relaxed text-[var(--hw-ink-muted)]">
              {isKaspa
                ? 'On-chain SHA-256 hash-lock claims, Schnorr signatures, relative DAA-score CSV refunds, and fast ~10 BPS confirmations.'
                : 'On-chain SHA-256 hash-lock claims, price and surplus-change covenants, BIP68 CSV refunds, and 0-conf DSProof checks.'}
            </p>
          </div>
        </div>
      </section>
    </div>
  );
};
