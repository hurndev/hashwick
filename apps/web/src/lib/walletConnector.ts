// Unified BCH dApp Wallet Connector supporting both:
// 1. WizardConnect (Riften Labs, Nostr NIP-17 encrypted relay — zero centralized API key)
// 2. WalletConnect v2 (wc2-bch-bcr — Cashonize, Paytaca, Zapit, etc.)
//
// Buyers remain 100% QR-first (optional connect for same-device / repeat purchases).
// Sellers use Connect Wallet to sign OP_RETURN listing anchor txs & provide their payout address.

import {
  buildUnsignedAnchorWcTx,
  buildUnsignedFundWcTx,
  computeTxId,
  hashUnsignedWcTransaction,
  pubkeyToCashAddress,
  verifyAndDecodeUnsignedWcTx,
  type BrowserBchNetwork,
  type BrowserEscrowParams,
  type BrowserUtxo,
} from '@hashwick/contracts/browser';
import { binToHex, hexToBin, stringify as libauthStringify } from '@bitauth/libauth';
import { DappConnectionManager } from '@wizardconnect/dapp';
import { initiateDappRelay, PATH_RECEIVE, type DappRelayResult, type PathName } from '@wizardconnect/core';
import type SignClientType from '@walletconnect/sign-client';
import { chainUnit, type HashwickChain, type HashwickNetwork } from './chainConfig';
import { INDEXER_URL } from './liveApi';

export type WalletProtocol = 'wizardconnect' | 'wc2' | 'kasware' | 'kastle';

export interface ConnectedWalletState {
  protocol: WalletProtocol;
  /** Settlement chain of the connected wallet. Defaults to BCH for legacy callers. */
  chain?: HashwickChain;
  network: HashwickNetwork;
  address: string;
  walletName: string;
}

export interface WalletTransactionReview {
  /** SHA-256 of the exact serialized unsigned BCH transaction being sent to the wallet. */
  unsignedTxHash: string;
  inputs: Array<{
    txid: string;
    vout: number;
    satoshis: number;
    address: string;
  }>;
  outputs: Array<{
    kind: 'escrow' | 'change' | 'fee' | 'data';
    label: string;
    description: string;
    satoshis: number;
    address?: string;
    dataDetail?: string;
  }>;
  feeSats: number;
  contract?: {
    name: string;
    summary: string;
    rules: string[];
    /** Exact CashScript source embedded in the compiled artifact verified against the P2SH32 output. */
    source: string;
    /** Double-SHA256 P2SH32 script hash verified byte-for-byte against the output locking bytecode. */
    scriptHashHex: string;
  };
}

export interface PreparedWalletTransaction {
  wcTx: ReturnType<typeof buildUnsignedFundWcTx>;
  inputPaths: [number, PathName, number][];
  unsignedTxHash: string;
  review: WalletTransactionReview;
  /** Optional on-chain anchor fallback if the wallet broadcasts but the relay WebSocket drops. */
  anchorWatch?: {
    addresses: string[];
    listingSha256Hex: string;
    excludeTxids: string[];
  };
}

/** Wallet signed successfully, but the signed transaction still needs a network retry. */
export class WalletBroadcastError extends Error {
  constructor(
    message: string,
    readonly signedTransaction: string,
    readonly txid: string,
  ) {
    super(message);
    this.name = 'WalletBroadcastError';
  }
}

const WC_PROJECT_ID_STORAGE_KEY = 'hashwick.wc.projectId';

export function getSavedWcProjectId(): string {
  const envId = (import.meta as unknown as { env?: Record<string, string> }).env
    ?.VITE_WC_PROJECT_ID;
  if (envId?.trim()) return envId.trim();
  try {
    return window.localStorage.getItem(WC_PROJECT_ID_STORAGE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function saveWcProjectId(projectId: string): void {
  try {
    const clean = projectId.trim();
    if (clean) {
      window.localStorage.setItem(WC_PROJECT_ID_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(WC_PROJECT_ID_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

async function fetchAddressUtxos(address: string): Promise<BrowserUtxo[]> {
  const res = await fetch(`${INDEXER_URL}/api/chain/utxos?address=${encodeURIComponent(address)}`);
  if (!res.ok) {
    throw new Error(`Could not fetch UTXOs for ${address} (${res.status})`);
  }
  const data = (await res.json()) as { utxos?: BrowserUtxo[] };
  return data.utxos ?? [];
}

async function broadcastRawTx(rawTxHex: string): Promise<string> {
  const res = await fetch(`${INDEXER_URL}/api/chain/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rawTxHex }),
  });
  const data = (await res.json()) as { txid?: string; error?: string };
  if (!res.ok || !data.txid) {
    throw new Error(data.error ?? `Transaction broadcast failed (${res.status})`);
  }
  return data.txid;
}

async function findBroadcastAnchor(watch: {
  addresses: string[];
  listingSha256Hex: string;
  excludeTxids: string[];
}): Promise<{ txid: string; rawTxHex: string } | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/chain/find-anchor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(watch),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      found?: boolean;
      txid?: string;
      rawTxHex?: string;
    };
    if (data.found && data.txid && data.rawTxHex) {
      return { txid: data.txid, rawTxHex: data.rawTxHex };
    }
    return null;
  } catch {
    return null;
  }
}

export function isAlreadyBroadcastError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  return /already (known|broadcast|have|in block chain)|txn-already-known/i.test(raw);
}

function isUserRejectionError(err: unknown): boolean {
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    message.includes('you rejected') ||
    message.includes('cancelled') ||
    message.includes('canceled') ||
    message.includes('user rejected') ||
    message.includes('user disapproved') ||
    message.includes('rejected the request')
  );
}

function friendlyWalletError(err: unknown, action: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.toLowerCase();
  if (
    message.includes('cancelled') ||
    message.includes('canceled') ||
    message.includes('user rejected') ||
    message.includes('user disapproved') ||
    message.includes('rejected the request')
  ) {
    return new Error(`You rejected the ${action} request in your wallet. Nothing was broadcast.`);
  }
  if (message.includes('session_expire') || message.includes('session deleted')) {
    return new Error('Your wallet session expired. Reconnect the wallet and try again.');
  }
  if (message.includes('disconnect')) {
    return new Error('The wallet disconnected before signing. Reconnect and try again.');
  }
  if (
    message.includes('insufficient') ||
    message.includes('not enough') ||
    message.includes('exceeds available')
  ) {
    return new Error(
      `Your wallet does not have enough spendable ${chainUnit('bch')} for this transaction and its network fee.`,
    );
  }
  if (message.includes('chain') && message.includes('mismatch')) {
    return new Error('The wallet is connected to a different BCH network. Reconnect on the matching network.');
  }
  if (message.includes('timeout')) {
    return new Error(`The wallet did not respond while ${action}. Reconnect and try again.`);
  }
  return new Error(raw || `Wallet failed while ${action}.`);
}

function walletBroadcastFailure(
  err: unknown,
  signedTransaction: string,
  txid: string,
): WalletBroadcastError {
  const raw = err instanceof Error ? err.message : String(err);
  // Some nodes report an already-known transaction as an error even though it is in mempool.
  if (/already (known|broadcast|have)|txn-already-known|mempool conflict/i.test(raw)) {
    return new WalletBroadcastError(
      'The transaction was already accepted by the BCH network.',
      signedTransaction,
      txid,
    );
  }
  return new WalletBroadcastError(
    `Your wallet signed the transaction, but broadcasting failed: ${raw}`,
    signedTransaction,
    txid,
  );
}

class BchWalletConnector {
  private state: ConnectedWalletState | null = null;
  private listeners = new Set<(state: ConnectedWalletState | null) => void>();

  // WizardConnect live session
  private wizardManager: DappConnectionManager | null = null;
  private wizardRelay: DappRelayResult | null = null;

  // WalletConnect v2 live session
  private wcClient: SignClientType | null = null;
  private wcSessionTopic: string | null = null;
  private wcVisibilityCleanup: (() => void) | null = null;

  /**
   * Re-open the WalletConnect v2 relay WebSocket if the browser closed it while backgrounded
   * (e.g., switching to Cashonize on mobile or another window).
   */
  private async ensureWcRelayerConnected(): Promise<void> {
    const relayer = (
      this.wcClient as unknown as {
        core?: {
          relayer?: {
            connected?: boolean;
            transportOpen?: () => Promise<void>;
            restartTransport?: () => Promise<void>;
          };
        };
      } | null
    )?.core?.relayer;
    if (!relayer || relayer.connected) return;
    try {
      if (typeof relayer.transportOpen === 'function') {
        await relayer.transportOpen();
        return;
      }
    } catch {
      // Fall through to full transport restart
    }
    try {
      if (typeof relayer.restartTransport === 'function') {
        await relayer.restartTransport();
      }
    } catch {
      // Best-effort; let the subsequent wallet request surface any real failure.
    }
  }

  private attachWcVisibilityReconnect(): void {
    this.wcVisibilityCleanup?.();
    this.wcVisibilityCleanup = null;
    if (typeof document === 'undefined') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && this.wcClient && this.wcSessionTopic) {
        void this.ensureWcRelayerConnected();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    this.wcVisibilityCleanup = () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }

  getState(): ConnectedWalletState | null {
    return this.state;
  }

  /**
   * The connected wallet's receive-path extended public key, when the wallet protocol shares one.
   * WizardConnect ships per-path xpubs; WalletConnect v2's `bch_*` methods do not expose any.
   * Only ever kept privately in the Seller Vault for watch-only per-sale address derivation.
   */
  getReceiveXpub(): string | null {
    const manager = this.wizardManager;
    if (!manager) return null;
    try {
      const receive = manager
        .getSessionPaths()
        .find((entry) => entry.name === PATH_RECEIVE);
      const xpub = receive?.xpub?.trim();
      return xpub || null;
    } catch {
      return null;
    }
  }

  subscribe(listener: (state: ConnectedWalletState | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(next: ConnectedWalletState | null): void {
    this.state = next;
    for (const fn of this.listeners) {
      try {
        fn(next);
      } catch {
        // ignore listener errors
      }
    }
  }

  /** Attempt silent session restore for WizardConnect on page load. */
  async tryRestoreSession(network: BrowserBchNetwork): Promise<ConnectedWalletState | null> {
    try {
      const mgr = new DappConnectionManager('Hashwick', undefined, {
        session: { key: 'hashwick-wizardconnect-session' },
      });
      const stored = mgr.loadStoredSession();
      if (!stored?.walletPublicKey || !stored.paths?.length) {
        return null;
      }
      mgr.restoreSessionPaths(stored.paths);
      const pubkey = mgr.getPubkey(0, 0n);
      if (!pubkey) return null;

      const relay = initiateDappRelay(
        (payload) => {
          mgr.updateConnection(payload.client, payload.status);
        },
        {
          existingCredentials: {
            privateKey: stored.privateKey,
            secret: stored.secret,
            walletPublicKey: stored.walletPublicKey,
          },
        },
      );
      mgr.attachRelay(relay);
      mgr.on('disconnect', () => {
        if (this.wizardManager === mgr) {
          this.setState(null);
        }
      });

      this.wizardManager = mgr;
      this.wizardRelay = relay;

      const address = pubkeyToCashAddress(pubkey, network);
      const next: ConnectedWalletState = {
        protocol: 'wizardconnect',
        network,
        address,
        walletName: stored.walletName || 'WizardConnect Wallet',
      };
      this.setState(next);
      return next;
    } catch {
      return null;
    }
  }

  /** Start a fresh WizardConnect pairing session. Returns QR URI and a Promise that resolves once paired. */
  startWizardConnect(network: BrowserBchNetwork): {
    qrUri: string;
    waitForConnection: Promise<ConnectedWalletState>;
    cancel: () => void;
  } {
    const mgr = new DappConnectionManager('Hashwick', undefined, {
      session: { key: 'hashwick-wizardconnect-session' },
    });

    let cancelled = false;
    let paired = false;
    let rejectWait: ((err: Error) => void) | null = null;

    const relay = initiateDappRelay((payload) => {
      mgr.updateConnection(payload.client, payload.status);
    });
    mgr.attachRelay(relay);

    const waitForConnection = new Promise<ConnectedWalletState>((resolve, reject) => {
      rejectWait = reject;

      mgr.once('walletready', (msg) => {
        if (cancelled) return;
        const pubkey = mgr.getPubkey(0, 0n);
        if (!pubkey) {
          reject(new Error('Connected wallet did not expose a receive xpub (path 0).'));
          return;
        }
        paired = true;
        // Clean up any previous session
        void this.disconnectInternal();
        this.wizardManager = mgr;
        this.wizardRelay = relay;

        mgr.on('disconnect', () => {
          if (this.wizardManager === mgr) {
            this.setState(null);
          }
        });

        const address = pubkeyToCashAddress(pubkey, network);
        const connected: ConnectedWalletState = {
          protocol: 'wizardconnect',
          network,
          address,
          walletName: msg.wallet_name || 'WizardConnect Wallet',
        };
        this.setState(connected);
        resolve(connected);
      });

      mgr.once('disconnect', (_reason, message) => {
        if (!cancelled) {
          reject(new Error(message || 'Wallet disconnected before pairing completed.'));
        }
      });
    });

    const cancel = () => {
      if (paired) return;
      cancelled = true;
      void mgr.destroy().finally(() => relay.cleanup());
      if (rejectWait) rejectWait(new Error('Connection cancelled'));
    };

    return {
      qrUri: relay.qrUri,
      waitForConnection,
      cancel,
    };
  }

  /** Start a WalletConnect v2 (wc2-bch-bcr) pairing session. */
  async startWalletConnect(
    network: BrowserBchNetwork,
    projectId: string,
  ): Promise<{
    qrUri: string;
    waitForConnection: Promise<ConnectedWalletState>;
    cancel: () => void;
  }> {
    const cleanId = projectId.trim();
    if (!cleanId) {
      throw new Error(
        'Enter a WalletConnect / Reown Project ID (free at cloud.reown.com), or use WizardConnect which needs no API key.',
      );
    }
    saveWcProjectId(cleanId);

    const { default: SignClient } = await import('@walletconnect/sign-client');
    const client = await SignClient.init({
      projectId: cleanId,
      metadata: {
        name: 'Hashwick',
        description: 'Peer-to-peer digital goods marketplace on Bitcoin Cash',
        url: typeof window !== 'undefined' ? window.location.origin : 'https://hashwick.org',
        icons:
          typeof window !== 'undefined'
            ? [`${window.location.origin}/hashwick-mark.svg`]
            : ['https://hashwick.org/hashwick-mark.svg'],
      },
    });

    const chainId = network === 'mainnet' ? 'bch:bitcoincash' : 'bch:bchtest';
    const { uri, approval } = await client.connect({
      requiredNamespaces: {
        bch: {
          chains: [chainId],
          methods: ['bch_getAddresses', 'bch_signTransaction', 'bch_signMessage'],
          events: ['addressesChanged'],
        },
      },
    });

    if (!uri) {
      throw new Error('WalletConnect failed to generate a pairing URI.');
    }

    let cancelled = false;
    let rejectConnection: ((err: Error) => void) | null = null;
    const waitForConnection = new Promise<ConnectedWalletState>((resolve, reject) => {
      rejectConnection = reject;
      void (async () => {
        let approvedTopic: string | null = null;
        try {
          const session = await approval();
          approvedTopic = session.topic;
          if (cancelled) {
            await client
              .disconnect({
                topic: session.topic,
                reason: { code: 6000, message: 'User closed pairing' },
              })
              .catch(() => undefined);
            throw new Error('Connection cancelled');
          }

          const addresses = (await client.request({
            topic: session.topic,
            chainId,
            request: {
              method: 'bch_getAddresses',
              params: {},
            },
          })) as string[];

          const address = addresses?.[0];
          if (!address) {
            throw new Error('Connected WalletConnect wallet returned no BCH address.');
          }

          await this.disconnectInternal();
          this.wcClient = client;
          this.wcSessionTopic = session.topic;
          this.attachWcVisibilityReconnect();

          client.on('session_delete', () => {
            if (this.wcSessionTopic === session.topic) {
              this.wcSessionTopic = null;
              this.wcVisibilityCleanup?.();
              this.wcVisibilityCleanup = null;
              this.setState(null);
            }
          });
          client.on('session_expire', () => {
            if (this.wcSessionTopic === session.topic) {
              this.wcSessionTopic = null;
              this.wcVisibilityCleanup?.();
              this.wcVisibilityCleanup = null;
              this.setState(null);
            }
          });

          const connected: ConnectedWalletState = {
            protocol: 'wc2',
            network,
            address,
            walletName: session.peer?.metadata?.name || 'WalletConnect BCH',
          };
          this.setState(connected);
          resolve(connected);
        } catch (err) {
          if (approvedTopic) {
            await client
              .disconnect({
                topic: approvedTopic,
                reason: { code: 6000, message: 'Pairing did not complete' },
              })
              .catch(() => undefined);
          }
          reject(friendlyWalletError(err, 'pairing the wallet'));
        }
      })();
    });

    return {
      qrUri: uri,
      waitForConnection,
      cancel: () => {
        cancelled = true;
        rejectConnection?.(new Error('Connection cancelled'));
      },
    };
  }

  private async disconnectInternal(): Promise<void> {
    if (this.wizardManager) {
      const mgr = this.wizardManager;
      const relay = this.wizardRelay;
      this.wizardManager = null;
      this.wizardRelay = null;
      try {
        mgr.clearStoredSession();
        await mgr.sendDisconnect('User disconnected');
      } catch {
        // ignore
      }
      await mgr.destroy().catch(() => {});
      relay?.cleanup();
    }

    this.wcVisibilityCleanup?.();
    this.wcVisibilityCleanup = null;
    if (this.wcClient && this.wcSessionTopic) {
      const client = this.wcClient;
      const topic = this.wcSessionTopic;
      this.wcClient = null;
      this.wcSessionTopic = null;
      try {
        await client.disconnect({
          topic,
          reason: { code: 6000, message: 'User disconnected' },
        });
      } catch {
        // ignore
      }
    }
  }

  async disconnect(): Promise<void> {
    await this.disconnectInternal();
    this.setState(null);
  }

  /** Find spendable UTXOs for the connected wallet (scans receive/change indices for WizardConnect HD wallets). */
  private async resolveWalletUtxos(): Promise<{
    utxos: Array<BrowserUtxo & { address: string; pathName?: PathName; pathIndex?: number }>;
    changeAddress: string;
  }> {
    if (!this.state) throw new Error('No BCH wallet connected.');

    if (this.state.protocol === 'wizardconnect' && this.wizardManager) {
      const network = this.state.network as BrowserBchNetwork;
      const found: Array<
        BrowserUtxo & { address: string; pathName?: PathName; pathIndex?: number }
      > = [];

      // Scan first 5 receive + 3 change addresses to locate spendable funds on HD wallets
      const checks: Array<{ pathName: PathName; childIndex: number; idx: number; address: string }> =
        [];
      for (let i = 0; i < 5; i++) {
        const pk = this.wizardManager.getPubkey(0, BigInt(i));
        if (pk) {
          checks.push({
            pathName: 'receive',
            childIndex: 0,
            idx: i,
            address: pubkeyToCashAddress(pk, network),
          });
        }
      }
      for (let i = 0; i < 3; i++) {
        const pk = this.wizardManager.getPubkey(1, BigInt(i));
        if (pk) {
          checks.push({
            pathName: 'change',
            childIndex: 1,
            idx: i,
            address: pubkeyToCashAddress(pk, network),
          });
        }
      }

      const results = await Promise.all(
        checks.map(async (c) => ({
          ...c,
          utxos: await fetchAddressUtxos(c.address).catch(() => []),
        })),
      );
      for (const r of results) {
        for (const u of r.utxos) {
          found.push({
            ...u,
            address: r.address,
            pathName: r.pathName,
            pathIndex: r.idx,
          });
        }
      }
      const changePk = this.wizardManager.getPubkey(1, 0n);
      const changeAddress = changePk ? pubkeyToCashAddress(changePk, network) : this.state.address;
      return { utxos: found, changeAddress };
    }

    const utxos = await fetchAddressUtxos(this.state.address);
    return {
      utxos: utxos.map((u) => ({ ...u, address: this.state!.address })),
      changeAddress: this.state.address,
    };
  }

  /** Sign and broadcast a `WcSignTransactionRequest` through whichever wallet protocol is active. */
  private async signAndBroadcastWcTx(
    wcTx: ReturnType<typeof buildUnsignedFundWcTx>,
    inputPaths: [number, PathName, number][],
    onSigned?: () => void,
  ): Promise<{ signedTransaction: string; txid: string }> {
    if (!this.state) throw new Error('No BCH wallet connected.');

    if (this.state.protocol === 'wizardconnect' && this.wizardManager) {
      // WizardConnect transmits JSON over Nostr NIP-17 and expects libauth extended JSON
      // (`<bigint: ...n>` and `<Uint8Array: 0x...>`) — identical to wc2-bch-bcr.
      const serializedTx = JSON.parse(libauthStringify(wcTx));
      let resp: Awaited<ReturnType<DappConnectionManager['signTransaction']>>;
      try {
        resp = await this.wizardManager.signTransaction({
          transaction: serializedTx,
          inputPaths,
        });
      } catch (err) {
        throw friendlyWalletError(err, 'signing the transaction');
      }
      if (resp.error || !resp.signedTransaction) {
        throw friendlyWalletError(resp.error || 'Wallet rejected transaction signing.', 'signing the transaction');
      }
      const txid = computeTxId(hexToBin(resp.signedTransaction));
      onSigned?.();
      // Ensure broadcast even if wallet left broadcast to dApp. If the wallet already
      // broadcast it (broadcast: true), treat "already known" responses as success.
      try {
        await broadcastRawTx(resp.signedTransaction);
      } catch (err) {
        if (!isAlreadyBroadcastError(err)) {
          throw walletBroadcastFailure(err, resp.signedTransaction, txid);
        }
      }
      return { signedTransaction: resp.signedTransaction, txid };
    }

    if (this.state.protocol === 'wc2' && this.wcClient && this.wcSessionTopic) {
      await this.ensureWcRelayerConnected();
      const chainId = this.state.network === 'mainnet' ? 'bch:bitcoincash' : 'bch:bchtest';
      const serializedParams = JSON.parse(libauthStringify(wcTx));
      let resp: {
        signedTransaction?: string;
        signedTransactionHash?: string;
      } | undefined;
      try {
        resp = (await this.wcClient.request({
          topic: this.wcSessionTopic,
          chainId,
          request: {
            method: 'bch_signTransaction',
            params: serializedParams,
          },
        })) as { signedTransaction?: string; signedTransactionHash?: string } | undefined;
      } catch (err) {
        throw friendlyWalletError(err, 'signing the transaction');
      }

      if (!resp?.signedTransaction) {
        throw new Error('Wallet rejected transaction signing.');
      }
      // Compute the txid from the signed bytes rather than trusting the wallet's claimed hash:
      // the signed transaction is the artifact that actually goes on-chain.
      const txid = computeTxId(hexToBin(resp.signedTransaction));
      onSigned?.();
      // WalletConnect wallets with broadcast:true (like Cashonize) broadcast directly; if our
      // fallback broadcast sees "already known / in block chain", treat it as success.
      try {
        await broadcastRawTx(resp.signedTransaction);
      } catch (err) {
        if (!isAlreadyBroadcastError(err)) {
          throw walletBroadcastFailure(err, resp.signedTransaction, txid);
        }
      }
      return { signedTransaction: resp.signedTransaction, txid };
    }

    throw new Error('Wallet session is no longer active. Reconnect and try again.');
  }

  /** 1-tap Buyer Checkout: fund a HashLockEscrow P2SH32 address from the connected BCH wallet. */
  async prepareEscrowFundingWithConnectedWallet(params: {
    escrowAddress: string;
    amountSats: number;
    listingTitle: string;
    refundTimeoutBlocks: number;
    /** Full escrow contract parameters used to cryptographically verify the P2SH32 output. */
    escrowParams?: BrowserEscrowParams;
  }): Promise<PreparedWalletTransaction> {
    let utxos: Awaited<ReturnType<BchWalletConnector['resolveWalletUtxos']>>['utxos'];
    let changeAddress: string;
    try {
      ({ utxos, changeAddress } = await this.resolveWalletUtxos());
    } catch (err) {
      throw friendlyWalletError(err, 'reading your wallet balance');
    }
    if (utxos.length === 0) {
      throw new Error(
        'No spendable BCH coins were found for your wallet. Fund the connected address and try again.',
      );
    }

    let wcTx: ReturnType<typeof buildUnsignedFundWcTx>;
    try {
      wcTx = buildUnsignedFundWcTx({
        walletAddress: changeAddress,
        walletUtxos: utxos,
        escrowAddress: params.escrowAddress,
        amountSats: params.amountSats,
        listingTitle: params.listingTitle,
      });
    } catch (err) {
      const friendly = friendlyWalletError(err, 'preparing the escrow payment');
      throw new Error(
        friendly.message.includes('spendable BCH')
          ? friendly.message
          : 'Your wallet cannot fund this payment with its current spendable coins. Add BCH or use the BIP21 QR address.',
      );
    }

    const network = (this.state?.network ?? 'chipnet') as BrowserBchNetwork;
    const verified = verifyAndDecodeUnsignedWcTx(wcTx, {
      network,
      escrowParams: params.escrowParams ? { ...params.escrowParams, network } : undefined,
    });

    const inputPaths: [number, PathName, number][] = wcTx.transaction.inputs.map((inp, i) => {
      const txidHex = binToHex(inp.outpointTransactionHash);
      const match = utxos.find((u) => u.txid === txidHex && u.vout === inp.outpointIndex);
      return [i, match?.pathName ?? 'receive', match?.pathIndex ?? 0];
    });

    const escrowOutIndex = verified.verifiedContract?.outputIndex ?? 0;
    const review: WalletTransactionReview = {
      unsignedTxHash: verified.unsignedTxHash,
      inputs: verified.inputs.map((inp) => ({
        txid: inp.txid,
        vout: inp.vout,
        satoshis: inp.satoshis,
        address: inp.address ?? changeAddress,
      })),
      outputs: verified.outputs.map((output) =>
        output.index === escrowOutIndex
          ? {
              kind: 'escrow',
              label: verified.verifiedContract?.contractName ?? 'HashLockEscrow',
              description: 'Locked until the seller claims it or your refund becomes available',
              satoshis: output.satoshis,
              address: output.address ?? undefined,
            }
          : {
              kind: 'change',
              label: 'Change back to you',
              description: 'Unspent BCH returned to your wallet',
              satoshis: output.satoshis,
              address: output.address ?? undefined,
            },
      ),
      feeSats: verified.feeSats,
      ...(verified.verifiedContract
        ? {
            contract: {
              name: verified.verifiedContract.contractName,
              summary: `This locks ${(verified.outputs[escrowOutIndex].satoshis / 1e8).toFixed(8).replace(/\.?0+$/, '')} BCH for “${params.listingTitle}”; it is not sent directly to the seller.`,
              rules: [
                'The seller can claim the BCH only by revealing the secret that unlocks your download, and the contract enforces the agreed price and returns any overpayment to your change address.',
                `If the seller does not claim it, you can recover 100% of your BCH after ${params.refundTimeoutBlocks} blocks.`,
              ],
              source: verified.verifiedContract.source,
              scriptHashHex: verified.verifiedContract.scriptHashHex,
            },
          }
        : {}),
    };
    return { wcTx, inputPaths, unsignedTxHash: verified.unsignedTxHash, review };
  }

  async signPreparedWalletTransaction(
    prepared: PreparedWalletTransaction,
    onSigned?: () => void,
  ): Promise<{ txid: string; signedTransaction: string }> {
    const liveHash = hashUnsignedWcTransaction(prepared.wcTx);
    if (liveHash !== prepared.unsignedTxHash) {
      throw new Error(
        'Unsigned transaction changed after review and was blocked before signing. Please review again.',
      );
    }
    const anchorWatch = prepared.anchorWatch;
    if (!anchorWatch) {
      return this.signAndBroadcastWcTx(prepared.wcTx, prepared.inputPaths, onSigned);
    }

    // Race the wallet relay response against on-chain anchor detection so if the wallet
    // broadcasts the HWK1 OP_RETURN tx (broadcast: true) but the WalletConnect WebSocket drops
    // before delivering the reply, the listing/revision still completes automatically.
    return new Promise<{ txid: string; signedTransaction: string }>((resolve, reject) => {
      let settled = false;
      let pollTimeout: ReturnType<typeof setTimeout> | null = null;

      const finishResolve = (res: { txid: string; signedTransaction: string }) => {
        if (settled) return;
        settled = true;
        if (pollTimeout) clearTimeout(pollTimeout);
        resolve(res);
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        if (pollTimeout) clearTimeout(pollTimeout);
        reject(err);
      };

      const pollChain = async () => {
        if (settled) return;
        const found = await findBroadcastAnchor(anchorWatch);
        if (settled) return;
        if (found) {
          onSigned?.();
          finishResolve({ signedTransaction: found.rawTxHex, txid: found.txid });
          return;
        }
        pollTimeout = setTimeout(() => void pollChain(), 3_500);
      };
      pollTimeout = setTimeout(() => void pollChain(), 4_000);

      void this.signAndBroadcastWcTx(prepared.wcTx, prepared.inputPaths, onSigned).then(
        (res) => finishResolve(res),
        async (err) => {
          if (settled) return;
          if (isUserRejectionError(err)) {
            finishReject(err);
            return;
          }
          // Before surfacing a relay/WebSocket error, check once if the tx already landed on-chain.
          const found = await findBroadcastAnchor(anchorWatch);
          if (found) {
            onSigned?.();
            finishResolve({ signedTransaction: found.rawTxHex, txid: found.txid });
            return;
          }
          finishReject(err);
        },
      );
    });
  }

  /** Retry broadcasting a wallet-signed transaction without asking the wallet to sign again. */
  async broadcastSignedTransaction(rawTxHex: string): Promise<{ txid: string }> {
    try {
      const txid = await broadcastRawTx(rawTxHex);
      return { txid };
    } catch (err) {
      if (isAlreadyBroadcastError(err)) {
        return { txid: computeTxId(hexToBin(rawTxHex.trim())) };
      }
      throw friendlyWalletError(err, 'broadcasting the signed transaction');
    }
  }

  /** 1-tap Buyer Checkout: fund a HashLockEscrow P2SH32 address from a connected BCH wallet. */
  async fundEscrowWithConnectedWallet(params: {
    escrowAddress: string;
    amountSats: number;
    listingTitle: string;
    refundTimeoutBlocks: number;
    onSigned?: () => void;
  }): Promise<{ txid: string; signedTransaction: string }> {
    const prepared = await this.prepareEscrowFundingWithConnectedWallet(params);
    return this.signPreparedWalletTransaction(prepared, params.onSigned);
  }

  /** Direct payment straight to a creator's payoutAddress (no escrow contract). */
  async sendDirectPaymentWithConnectedWallet(params: {
    recipientAddress: string;
    amountSats: number;
    memoLabel: string;
  }): Promise<{ txid: string; signedTransaction: string }> {
    let utxos: Awaited<ReturnType<BchWalletConnector['resolveWalletUtxos']>>['utxos'];
    let changeAddress: string;
    try {
      ({ utxos, changeAddress } = await this.resolveWalletUtxos());
    } catch (err) {
      throw friendlyWalletError(err, 'reading your wallet balance');
    }
    if (utxos.length === 0) {
      throw new Error(
        'No spendable BCH coins were found for your wallet. Fund the connected address or scan the QR code.',
      );
    }

    const wcTx = buildUnsignedFundWcTx({
      walletAddress: changeAddress,
      walletUtxos: utxos,
      escrowAddress: params.recipientAddress,
      amountSats: params.amountSats,
      listingTitle: params.memoLabel,
    });
    wcTx.userPrompt = `Tip ${params.memoLabel} (${(params.amountSats / 1e8).toFixed(6)} BCH)`;

    const inputPaths: [number, PathName, number][] = wcTx.transaction.inputs.map((inp, i) => {
      const txidHex = binToHex(inp.outpointTransactionHash);
      const match = utxos.find((u) => u.txid === txidHex && u.vout === inp.outpointIndex);
      return [i, match?.pathName ?? 'receive', match?.pathIndex ?? 0];
    });

    return this.signAndBroadcastWcTx(wcTx, inputPaths);
  }

  /** Prepare an `OP_RETURN "HWK1"` listing anchor (+ optional storefront fee) with a verified breakdown. */
  async prepareAnchorWithConnectedWallet(params: {
    creatorIdPrefixHex: string;
    listingSha256Hex: string;
    listingTitle: string;
    storefrontFeeAddress?: string | null;
    storefrontFeeSats?: number;
  }): Promise<PreparedWalletTransaction> {
    let utxos: Awaited<ReturnType<BchWalletConnector['resolveWalletUtxos']>>['utxos'];
    let changeAddress: string;
    try {
      ({ utxos, changeAddress } = await this.resolveWalletUtxos());
    } catch (err) {
      throw friendlyWalletError(err, 'reading your wallet balance');
    }
    if (utxos.length === 0) {
      throw new Error(
        'No spendable BCH coins were found for your wallet. Fund the connected address before anchoring a listing.',
      );
    }

    let wcTx: ReturnType<typeof buildUnsignedAnchorWcTx>;
    try {
      wcTx = buildUnsignedAnchorWcTx({
        walletAddress: changeAddress,
        walletUtxos: utxos,
        creatorIdPrefixHex: params.creatorIdPrefixHex,
        listingSha256Hex: params.listingSha256Hex,
        listingTitle: params.listingTitle,
        storefrontFeeAddress: params.storefrontFeeAddress,
        storefrontFeeSats: params.storefrontFeeSats,
      });
    } catch (err) {
      const friendly = friendlyWalletError(err, 'preparing the listing anchor');
      throw new Error(
        friendly.message.includes('spendable BCH')
          ? friendly.message
          : 'Your wallet cannot pay the listing anchor and network fee with its current spendable coins.',
      );
    }

    const network = (this.state?.network ?? 'chipnet') as BrowserBchNetwork;
    const verified = verifyAndDecodeUnsignedWcTx(wcTx, {
      network,
      expectedAnchor: {
        creatorIdPrefixHex: params.creatorIdPrefixHex,
        listingSha256Hex: params.listingSha256Hex,
      },
    });

    const inputPaths: [number, PathName, number][] = wcTx.transaction.inputs.map((inp, i) => {
      const txidHex = binToHex(inp.outpointTransactionHash);
      const match = utxos.find((u) => u.txid === txidHex && u.vout === inp.outpointIndex);
      return [i, match?.pathName ?? 'receive', match?.pathIndex ?? 0];
    });

    const feeAddressNorm = params.storefrontFeeAddress?.toLowerCase() ?? null;
    const review: WalletTransactionReview = {
      unsignedTxHash: verified.unsignedTxHash,
      inputs: verified.inputs.map((inp) => ({
        txid: inp.txid,
        vout: inp.vout,
        satoshis: inp.satoshis,
        address: inp.address ?? changeAddress,
      })),
      outputs: verified.outputs.map((output) => {
        if (output.opReturn) {
          const a = output.opReturn.anchor;
          return {
            kind: 'data',
            label: 'On-chain listing anchor (OP_RETURN)',
            description: `Commits “${params.listingTitle}” to Bitcoin Cash (0 BCH spent)`,
            satoshis: output.satoshis,
            dataDetail: a
              ? `${a.magic} · listing ${a.listingSha256Hex.slice(0, 12)}…${a.listingSha256Hex.slice(-8)}`
              : output.opReturn.rawHex,
          };
        }
        const isStorefrontFee =
          Boolean(feeAddressNorm) &&
          output.address?.toLowerCase() === feeAddressNorm &&
          output.address?.toLowerCase() !== changeAddress.toLowerCase();
        if (isStorefrontFee) {
          return {
            kind: 'fee',
            label: 'Storefront submission fee',
            description: 'One-time anti-spam listing fee paid to the storefront operator',
            satoshis: output.satoshis,
            address: output.address ?? undefined,
          };
        }
        return {
          kind: 'change',
          label: 'Change back to you',
          description: 'Unspent BCH returned to your wallet',
          satoshis: output.satoshis,
          address: output.address ?? undefined,
        };
      }),
      feeSats: verified.feeSats,
    };

    const watchAddresses = [
      changeAddress,
      ...(params.storefrontFeeAddress ? [params.storefrontFeeAddress] : []),
    ];
    const excludeTxids = [...new Set(utxos.map((u) => u.txid.toLowerCase()))];

    return {
      wcTx,
      inputPaths,
      unsignedTxHash: verified.unsignedTxHash,
      review,
      anchorWatch: {
        addresses: watchAddresses,
        listingSha256Hex: params.listingSha256Hex.toLowerCase(),
        excludeTxids,
      },
    };
  }

  /** Seller Publish: sign & broadcast `OP_RETURN "HWK1"` anchor + storefront fee from connected BCH wallet. */
  async anchorListingWithConnectedWallet(params: {
    creatorIdPrefixHex: string;
    listingSha256Hex: string;
    listingTitle: string;
    storefrontFeeAddress?: string | null;
    storefrontFeeSats?: number;
  }): Promise<{ txid: string; signedTransaction: string }> {
    const prepared = await this.prepareAnchorWithConnectedWallet(params);
    return this.signPreparedWalletTransaction(prepared);
  }
}

export const bchWalletConnector = new BchWalletConnector();
