import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeKaspaAddress } from '@hashwick/contracts/browser';
import {
  chainNetworkBadgeLabel,
  chainTicker,
  chainUnit,
  getChainStorefrontUrl,
  getExplorerTxUrl,
  getInstantRefundTimeoutBlocks,
  hoursToRefundBlocks,
  isValidChainAddress,
  refundBlocksToHours,
  setActiveChain,
} from './chainConfig';
import { formatBlocksRemaining, formatRefundWindow } from './format';
import {
  detectKaspaWallets,
  kaspaWalletConnector,
} from './kaspaWalletConnector';
import { computeEscrowAddressLive } from './liveApi';

const KASPATEST_ESCROW =
  'kaspatest:pq7d23qdwgr05j9q33kr8p7c3frf6zdey90c0t6ju9x23n2f690puycwf3f5q';
const KASPA_MAINNET_ADDRESS = encodeKaspaAddress('mainnet', 0, new Uint8Array(32).fill(7));

describe('chainConfig helpers', () => {
  beforeEach(() => {
    setActiveChain('bch', 'chipnet');
  });

  it('reports tickers, names, and network badges per chain', () => {
    expect(chainTicker('kaspa')).toBe('KAS');
    expect(chainTicker('bch')).toBe('BCH');
    expect(chainNetworkBadgeLabel('kaspa', 'mainnet')).toBe('Kaspa Mainnet');
    expect(chainNetworkBadgeLabel('kaspa', 'testnet-10')).toBe('KAS Testnet-10');
    expect(chainNetworkBadgeLabel('bch', 'mainnet')).toBe('BCH Mainnet');
    expect(chainNetworkBadgeLabel('bch', 'chipnet')).toBe('BCH Chipnet');
  });

  it('uses testnet units on testnets and real units on mainnet', () => {
    expect(chainUnit('bch', 'chipnet')).toBe('tBCH');
    expect(chainUnit('bch', 'mainnet')).toBe('BCH');
    expect(chainUnit('kaspa', 'testnet-10')).toBe('tKAS');
    expect(chainUnit('kaspa', 'mainnet')).toBe('KAS');
  });

  it('uses chain-native instant refund timeouts', () => {
    expect(getInstantRefundTimeoutBlocks('kaspa')).toBe(12_000);
    expect(getInstantRefundTimeoutBlocks('bch')).toBe(2);
  });

  it('converts hours to DAA scores and blocks', () => {
    expect(hoursToRefundBlocks(24, 'kaspa')).toBe(864_000);
    expect(hoursToRefundBlocks(1, 'kaspa')).toBe(36_000);
    expect(hoursToRefundBlocks(24, 'bch')).toBe(144);
    expect(refundBlocksToHours(864_000, 'kaspa')).toBe(24);
    expect(refundBlocksToHours(144, 'bch')).toBe(24);
    expect(refundBlocksToHours(1, 'kaspa')).toBe(1);
  });

  it('builds the correct explorer URLs', () => {
    const txid = 'ab'.repeat(32);
    expect(getExplorerTxUrl(txid, 'kaspa', 'testnet-10')).toBe(
      `https://explorer-tn10.kaspa.org/txs/${txid}`,
    );
    expect(getExplorerTxUrl(txid, 'kaspa', 'mainnet')).toBe(
      `https://explorer.kaspa.org/txs/${txid}`,
    );
    expect(getExplorerTxUrl(txid, 'bch', 'chipnet')).toBe(
      `https://chipnet.chaingraph.cash/tx/${txid}`,
    );
    expect(getExplorerTxUrl(txid, 'bch', 'mainnet')).toBe(
      `https://blockchair.com/bitcoin-cash/transaction/${txid}`,
    );
  });

  it('validates chain-appropriate addresses', () => {
    expect(isValidChainAddress(KASPATEST_ESCROW, 'kaspa', 'testnet-10')).toBe(true);
    expect(isValidChainAddress(KASPATEST_ESCROW, 'kaspa', 'mainnet')).toBe(false);
    expect(
      isValidChainAddress('bchtest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', 'bch', 'chipnet'),
    ).toBe(true);
    expect(isValidChainAddress(KASPATEST_ESCROW, 'bch', 'chipnet')).toBe(false);
  });
});

describe('chain-aware refund formatting', () => {
  it('keeps BCH formatting unchanged', () => {
    expect(formatRefundWindow(2)).toBe('2 blocks (~20 min)');
    expect(formatRefundWindow(144)).toBe('1 day');
    expect(formatRefundWindow(7)).toBe('7 blocks');
    expect(formatBlocksRemaining(-3)).toBe('0 blocks');
    expect(formatBlocksRemaining(3)).toBe('3 blocks');
  });

  it('formats Kaspa DAA scores as human time', () => {
    expect(formatRefundWindow(12_000, 'kaspa')).toBe('~20 min');
    expect(formatRefundWindow(864_000, 'kaspa')).toBe('1 day');
    expect(formatRefundWindow(1_728_000, 'kaspa')).toBe('2 days');
    expect(formatRefundWindow(2_592_000, 'kaspa')).toBe('3 days');
    expect(formatRefundWindow(6_048_000, 'kaspa')).toBe('1 week');
    expect(formatRefundWindow(12_096_000, 'kaspa')).toBe('2 weeks');
    expect(formatRefundWindow(25_920_000, 'kaspa')).toBe('1 month');
    expect(formatRefundWindow(36_000, 'kaspa')).toBe('1 hour');
  });

  it('formats remaining Kaspa DAA scores as countdown time', () => {
    expect(formatBlocksRemaining(0, 'kaspa')).toBe('0s');
    expect(formatBlocksRemaining(300, 'kaspa')).toBe('~30s');
    expect(formatBlocksRemaining(12_000, 'kaspa')).toBe('~20 min');
    expect(formatBlocksRemaining(864_000, 'kaspa')).toBe('~1440 min');
  });
});

describe('kaspaWalletConnector', () => {
  beforeEach(() => {
    setActiveChain('kaspa', 'testnet-10');
    delete window.kasware;
    delete window.kastle;
  });

  afterEach(async () => {
    await kaspaWalletConnector.disconnect();
  });

  it('detects installed extensions', () => {
    expect(detectKaspaWallets()).toEqual({ kasware: false, kastle: false });
    window.kasware = { requestAccounts: async () => [KASPATEST_ESCROW] };
    expect(detectKaspaWallets()).toEqual({ kasware: true, kastle: false });
  });

  it('connects KasWare and exposes the canonical wallet state', async () => {
    window.kasware = {
      requestAccounts: async () => [KASPATEST_ESCROW],
      sendKaspa: async () => ({ txid: 'cd'.repeat(32) }),
      disconnect: async () => undefined,
    };

    const state = await kaspaWalletConnector.connectKasware('testnet-10');
    expect(state).toMatchObject({
      protocol: 'kasware',
      chain: 'kaspa',
      network: 'testnet-10',
      address: KASPATEST_ESCROW,
      walletName: 'KasWare',
    });
    expect(await kaspaWalletConnector.sendKaspa(KASPATEST_ESCROW, 12_345)).toBe(
      'cd'.repeat(32),
    );
    expect(kaspaWalletConnector.getState()?.address).toBe(KASPATEST_ESCROW);

    await kaspaWalletConnector.disconnect();
    expect(kaspaWalletConnector.getState()).toBeNull();
  });

  it('connects Kastle and normalizes an object account', async () => {
    window.kastle = {
      connect: async () => true,
      getAccount: async () => ({ address: KASPATEST_ESCROW }),
      sendKaspa: async () => ({ id: 'ef'.repeat(32) }),
    };

    const state = await kaspaWalletConnector.connectKastle('testnet-10');
    expect(state.protocol).toBe('kastle');
    expect(state.walletName).toBe('Kastle');
    expect(await kaspaWalletConnector.sendKaspa(KASPATEST_ESCROW, 1_000)).toBe(
      'ef'.repeat(32),
    );
  });

  it('rejects an address on the wrong Kaspa network', async () => {
    window.kasware = {
      requestAccounts: async () => [KASPA_MAINNET_ADDRESS],
    };
    await expect(kaspaWalletConnector.connectKasware('testnet-10')).rejects.toThrow(
      /different Kaspa network/i,
    );
    expect(kaspaWalletConnector.getState()).toBeNull();
  });

  it('maps wallet node-connection failures to an actionable message', async () => {
    window.kasware = {
      requestAccounts: async () => [KASPATEST_ESCROW],
      sendKaspa: async () => {
        throw new Error('RPC Server (remote error) -> WebSocket -> WebSocket is not connected');
      },
    };

    await kaspaWalletConnector.connectKasware('testnet-10');
    await expect(
      kaspaWalletConnector.sendKaspa(KASPATEST_ESCROW, 1_000),
    ).rejects.toThrow(/lost connection to its Kaspa node/i);
  });
});

describe('computeEscrowAddressLive on Kaspa', () => {
  it('derives the canonical P2SH escrow address deterministically in-browser', async () => {
    setActiveChain('kaspa', 'testnet-10');
    const params = {
      buyerPubkeyHex: '11'.repeat(32),
      sellerPubkeyHex: '22'.repeat(32),
      hashLockHex: '33'.repeat(32),
      refundTimeoutBlocks: 12_000,
    };
    const first = await computeEscrowAddressLive(params);
    const second = await computeEscrowAddressLive(params);
    expect(first.escrowAddress).toBe(KASPATEST_ESCROW);
    expect(second.escrowAddress).toBe(first.escrowAddress);
    expect(first.buyerPubkeyHex).toBe(params.buyerPubkeyHex);
  });

  it('resolves canonical BCH and Kaspa storefront URLs for production and local dev', () => {
    expect(
      getChainStorefrontUrl('bch', { protocol: 'https:', hostname: 'kas.hashwick.org', port: '' }),
    ).toBe('https://hashwick.org');
    expect(
      getChainStorefrontUrl('kaspa', { protocol: 'https:', hostname: 'hashwick.org', port: '' }),
    ).toBe('https://kas.hashwick.org');
    expect(
      getChainStorefrontUrl('bch', { protocol: 'http:', hostname: '127.0.0.1', port: '5174' }),
    ).toBe('http://127.0.0.1:5173');
    expect(
      getChainStorefrontUrl('kaspa', { protocol: 'http:', hostname: '127.0.0.1', port: '5173' }),
    ).toBe('http://127.0.0.1:5174');
    expect(
      getChainStorefrontUrl('kaspa', { protocol: 'http:', hostname: 'localhost', port: '4173' }),
    ).toBe('http://localhost:4183');
    expect(
      getChainStorefrontUrl('bch', { protocol: 'http:', hostname: 'localhost', port: '4183' }),
    ).toBe('http://localhost:4173');
  });
});
