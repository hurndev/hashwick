/// <reference types="vite/client" />

interface Nip07UnsignedEvent {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

interface Nip07SignedEvent extends Nip07UnsignedEvent {
  id: string;
  pubkey: string;
  sig: string;
}

interface Window {
  nostr?: {
    getPublicKey?: () => Promise<string>;
    signEvent?: (event: Nip07UnsignedEvent) => Promise<Nip07SignedEvent>;
  };
}
