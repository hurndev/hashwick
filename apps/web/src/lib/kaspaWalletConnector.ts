// Browser-extension connectors for Kaspa wallets (KasWare & Kastle).
//
// Kaspa has no WalletConnect standard yet, so Hashwick talks directly to the injected extension
// provider. Buyers who use mobile/desktop Kaspa wallets can still scan the payment QR without
// connecting anything; these connectors are an optional same-device convenience.

import { isValidKaspaAddress, type KaspaNetwork } from '@hashwick/contracts/browser';
import type { ConnectedWalletState } from './walletConnector';

const PROTOCOL_STORAGE_KEY = 'hashwick.kaspa.walletProtocol';

type KaspaWalletProtocol = 'kasware' | 'kastle';

interface KaswareProvider {
  requestAccounts?: () => Promise<string[] | string | undefined>;
  getAccounts?: () => Promise<string[] | string | undefined>;
  getNetwork?: () => Promise<string | { network?: string } | undefined>;
  switchNetwork?: (network: string | { network: string }) => Promise<unknown>;
  sendKaspa?: (
    toAddress: string,
    amountSompi: number,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  disconnect?: (origin?: string) => Promise<unknown> | unknown;
}

interface KastleProvider {
  connect?: () => Promise<unknown>;
  getAccount?: () =>
    | Promise<string | { address?: string } | undefined>
    | string
    | { address?: string }
    | undefined;
  getNetwork?: () => Promise<string | { network?: string } | undefined>;
  switchNetwork?: (network: string | { network: string }) => Promise<unknown>;
  sendKaspa?: (
    toAddress: string,
    amountSompi: number,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  disconnect?: () => Promise<unknown> | unknown;
}

declare global {
  interface Window {
    kasware?: KaswareProvider;
    kastle?: KastleProvider;
  }
}

export interface KaspaWalletAvailability {
  kasware: boolean;
  kastle: boolean;
}

/** Report which Kaspa browser extensions are currently injected. */
export function detectKaspaWallets(): KaspaWalletAvailability {
  if (typeof window === 'undefined') return { kasware: false, kastle: false };
  return {
    kasware: Boolean(window.kasware?.requestAccounts),
    kastle: Boolean(window.kastle?.connect),
  };
}

function kaspaNetworkId(network: KaspaNetwork): string {
  return network === 'mainnet' ? 'kaspa_mainnet' : 'kaspa_testnet_10';
}

function addressPrefix(network: KaspaNetwork): string {
  return network === 'mainnet' ? 'kaspa:' : 'kaspatest:';
}

function assertAddressForNetwork(address: string, network: KaspaNetwork, walletName: string): void {
  if (!isValidKaspaAddress(address, network)) {
    const expected = addressPrefix(network);
    throw new Error(
      `${walletName} is connected to a different Kaspa network. Switch the wallet to ${
        network === 'mainnet' ? 'Mainnet' : 'Testnet-10'
      } (addresses start with ${expected}) and try again.`,
    );
  }
}

function normalizeAccounts(
  result: string[] | string | undefined | null,
): string | null {
  if (!result) return null;
  if (typeof result === 'string') return result.trim() || null;
  if (Array.isArray(result)) return result.find((entry) => typeof entry === 'string')?.trim() || null;
  return null;
}

function normalizeTxId(result: unknown): string | null {
  if (!result) return null;
  // Wallets wrap or prefix the broadcast id in various shapes; extract the 64-hex id from any
  // string so a quirky return value still resolves to the transaction.
  const extractHexId = (value: string): string | null => {
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.match(/[0-9a-f]{64}/i)?.[0].toLowerCase() ?? trimmed;
  };
  if (typeof result === 'string') return extractHexId(result);
  if (typeof result === 'object') {
    const record = result as Record<string, unknown>;
    for (const key of ['id', 'txid', 'transactionId', 'transaction_id', 'hash']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return extractHexId(value);
    }
  }
  return null;
}

function friendlyKaspaWalletError(err: unknown, action: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.toLowerCase();
  if (
    message.includes('cancel') ||
    message.includes('reject') ||
    message.includes('denied') ||
    message.includes('user disapproved')
  ) {
    return new Error(`You rejected the ${action} request in your Kaspa wallet. Nothing was sent.`);
  }
  if (
    message.includes('insufficient') ||
    message.includes('not enough') ||
    message.includes('balance')
  ) {
    return new Error('Your Kaspa wallet does not have enough spendable KAS for this payment.');
  }
  if (message.includes('network') && (message.includes('mismatch') || message.includes('different'))) {
    return new Error('Your Kaspa wallet is on a different network. Switch networks and try again.');
  }
  if (
    message.includes('websocket') ||
    message.includes('rpc server') ||
    message.includes('not connected')
  ) {
    return new Error(
      `Your Kaspa wallet lost connection to its Kaspa node, so the ${action} could not be sent. Reload the wallet extension (or reconnect the wallet) and try again. If the wallet shows the payment as already sent, let it finish and resume publishing instead of paying twice.`,
    );
  }
  return new Error(raw || `Kaspa wallet failed while ${action}.`);
}

class KaspaWalletConnector {
  private state: ConnectedWalletState | null = null;
  private listeners = new Set<(state: ConnectedWalletState | null) => void>();

  getState(): ConnectedWalletState | null {
    return this.state;
  }

  subscribe(listener: (state: ConnectedWalletState | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(next: ConnectedWalletState | null): void {
    this.state = next;
    if (next) {
      try {
        window.localStorage.setItem(PROTOCOL_STORAGE_KEY, next.protocol);
      } catch {
        // ignore storage errors
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch {
        // ignore listener errors
      }
    }
  }

  private async switchNetworkIfSupported(
    provider: {
      getNetwork?: () => Promise<unknown>;
      switchNetwork?: (n: string | { network: string }) => Promise<unknown>;
    },
    network: KaspaNetwork,
  ): Promise<boolean> {
    const target = kaspaNetworkId(network);
    if (!provider.getNetwork || !provider.switchNetwork) return false;
    try {
      const current = await provider.getNetwork();
      const name =
        typeof current === 'string'
          ? current
          : current && typeof current === 'object'
            ? String((current as { network?: string }).network ?? '')
            : '';
      if (name && name !== target) {
        await (provider.switchNetwork as (value: string) => Promise<unknown>)(target);
        return true;
      }
    } catch {
      // Some wallets throw on read-only network checks; the address prefix check below is authoritative.
    }
    return false;
  }

  /** Connect to KasWare and verify the account belongs to the requested network. */
  async connectKasware(network: KaspaNetwork): Promise<ConnectedWalletState> {
    const provider = typeof window === 'undefined' ? undefined : window.kasware;
    if (!provider?.requestAccounts) {
      throw new Error('KasWare is not installed in this browser.');
    }
    let address: string | null = null;
    try {
      address = normalizeAccounts(await provider.requestAccounts());
    } catch (err) {
      throw friendlyKaspaWalletError(err, 'connection');
    }
    if (!address) {
      throw new Error('KasWare did not return an account. Unlock the extension and try again.');
    }
    const switched = await this.switchNetworkIfSupported(provider, network);
    if (switched && provider.getAccounts) {
      try {
        address = normalizeAccounts(await provider.getAccounts()) ?? address;
      } catch {
        // Keep previously returned address for the authoritative network check below.
      }
    }
    assertAddressForNetwork(address, network, 'KasWare');
    const next: ConnectedWalletState = {
      protocol: 'kasware',
      chain: 'kaspa',
      network,
      address,
      walletName: 'KasWare',
    };
    this.setState(next);
    return next;
  }

  /** Connect to Kastle and verify the account belongs to the requested network. */
  async connectKastle(network: KaspaNetwork): Promise<ConnectedWalletState> {
    const provider = typeof window === 'undefined' ? undefined : window.kastle;
    if (!provider?.connect) {
      throw new Error('Kastle is not installed in this browser.');
    }
    try {
      await provider.connect();
    } catch (err) {
      throw friendlyKaspaWalletError(err, 'connection');
    }
    let account: string | { address?: string } | undefined;
    try {
      account = await provider.getAccount?.();
    } catch (err) {
      throw friendlyKaspaWalletError(err, 'reading your account');
    }
    let address =
      typeof account === 'string' ? account.trim() : account?.address?.trim() || '';
    if (!address) {
      throw new Error('Kastle did not return an account. Unlock the extension and try again.');
    }
    const switched = await this.switchNetworkIfSupported(provider, network);
    if (switched && provider.getAccount) {
      try {
        const refreshed = await provider.getAccount();
        const refreshedAddr =
          typeof refreshed === 'string' ? refreshed.trim() : refreshed?.address?.trim() || '';
        if (refreshedAddr) address = refreshedAddr;
      } catch {
        // Keep previously returned address for the authoritative network check below.
      }
    }
    assertAddressForNetwork(address, network, 'Kastle');
    const next: ConnectedWalletState = {
      protocol: 'kastle',
      chain: 'kaspa',
      network,
      address,
      walletName: 'Kastle',
    };
    this.setState(next);
    return next;
  }

  /**
   * Send KAS from the connected extension wallet. Returns the broadcast txid.
   * The extension itself prompts the user with the recipient address and amount.
   */
  async sendKaspa(toAddress: string, amountSompi: number): Promise<string> {
    if (!this.state) throw new Error('No Kaspa wallet connected.');
    if (!Number.isFinite(amountSompi) || amountSompi <= 0) {
      throw new Error('Enter a positive Kaspa amount.');
    }
    const provider = this.state.protocol === 'kastle' ? window.kastle : window.kasware;
    if (!provider?.sendKaspa) {
      throw new Error(
        `${this.state.protocol === 'kastle' ? 'Kastle' : 'KasWare'} cannot send KAS right now. Reconnect the wallet.`,
      );
    }
    let result: unknown;
    try {
      result = await provider.sendKaspa(toAddress, Math.round(amountSompi));
    } catch (err) {
      throw friendlyKaspaWalletError(err, 'payment');
    }
    const txid = normalizeTxId(result);
    if (!txid) {
      throw new Error('Your Kaspa wallet did not return a transaction id. Check the wallet activity.');
    }
    return txid;
  }

  /**
   * Silently restore a previously connected extension protocol on page load.
   * Never prompts the user: only uses read-only `getAccounts` / `getAccount`.
   */
  async tryRestoreSession(network: KaspaNetwork): Promise<ConnectedWalletState | null> {
    let protocol: KaspaWalletProtocol | null = null;
    try {
      const stored = window.localStorage.getItem(PROTOCOL_STORAGE_KEY);
      if (stored === 'kasware' || stored === 'kastle') protocol = stored;
    } catch {
      return null;
    }
    if (!protocol) return null;

    try {
      let address = '';
      if (protocol === 'kasware') {
        const provider = window.kasware;
        if (!provider?.getAccounts) return null;
        address = normalizeAccounts(await provider.getAccounts()) ?? '';
      } else {
        const provider = window.kastle;
        if (!provider?.getAccount) return null;
        const account = await provider.getAccount();
        address =
          typeof account === 'string' ? account.trim() : account?.address?.trim() || '';
      }
      if (!address || !isValidKaspaAddress(address, network)) return null;
      const next: ConnectedWalletState = {
        protocol,
        chain: 'kaspa',
        network,
        address,
        walletName: protocol === 'kasware' ? 'KasWare' : 'Kastle',
      };
      this.setState(next);
      return next;
    } catch {
      return null;
    }
  }

  async disconnect(): Promise<void> {
    const protocol = this.state?.protocol;
    try {
      if (protocol === 'kastle') {
        await window.kastle?.disconnect?.();
      } else if (protocol === 'kasware') {
        await window.kasware?.disconnect?.(window.location.origin);
      }
    } catch {
      // ignore disconnect errors
    }
    try {
      window.localStorage.removeItem(PROTOCOL_STORAGE_KEY);
    } catch {
      // ignore
    }
    this.setState(null);
  }
}

export const kaspaWalletConnector = new KaspaWalletConnector();
