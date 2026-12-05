export type Category = 'All' | 'Music' | 'Books & Zines' | 'Software' | 'Datasets' | 'Audio & Samples';

export type FulfillmentKind = 'instant' | 'next-block' | 'manual';

export interface FulfillmentInfo {
  kind: FulfillmentKind;
  badgeLabel: string;
  headline: string;
  explanation: string;
  typicalWait: string;
  refundAfterLabel: string;
  refundTimeoutBlocks: number;
  usesServer: boolean;
}

export type CoverVariant =
  | 'amber-telemetry'
  | 'sovereign-notes'
  | 'taktik-synth'
  | 'maritime-ais'
  | 'concrete-tape'
  | 'mono-grid'
  | 'vellum-type'
  | 'substation-nocturnes';

export type PreviewTrack = {
  title: string;
  duration: string;
  freePreview?: boolean;
};

export interface SignedMediaSource {
  url: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
}

export type FreePreviewKind = 'audio' | 'pdf' | 'other';

export interface FreePreviewMedia {
  title: string;
  kind: FreePreviewKind;
  source: SignedMediaSource;
}

export interface Listing {
  id: string;
  title: string;
  subtitle: string;
  category: Exclude<Category, 'All'>;
  creatorName: string;
  creatorId: string; // Bech32m hash of ML-DSA-65 pubkey
  verifiedDomain: string | null;
  priceBch: number;
  priceUsd: number;
  fileSize: string;
  formatSummary: string;
  fulfillment: FulfillmentInfo;
  featured?: boolean;
  publishedAt: string;
  coverVariant: CoverVariant;
  description: string;
  contents: string[];
  defectReportCount?: number;
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  cover?: SignedMediaSource | null;
  previewMedia?: FreePreviewMedia[];
  previewTracks?: PreviewTrack[];
  previewExcerpt?: string;
  protocol: {
    ciphertextHash: string;
    masterKeyCommitment: string;
    ipfsCid: string;
    anchorTxId: string;
    daemonEndpoint: string | null;
    pqSignatureAlg: 'ML-DSA-65';
    zkProofSystem: 'SHA256-STARK (FRI)';
    escrowScript: 'OP_SHA256 + CSV';
  };
}

export const STOREFRONT_INFO = {
  name: 'Hashwick Flagship',
  network: 'BCH Chipnet Preview',
  salesCutPercent: 0,
  listingFeeBch: 0.0025,
  listingFeeUsd: 1.0,
  feeAddress: 'bchtest:qpzw72zqs7ysy23q0q6qy9prmtxhg0fg5g9ugfex0f',
  indexerPolicy: 'Moderated · Non-refundable submission fee · Open protocol',
};

export const LISTINGS: Listing[] = [
  {
    id: 'amber-telemetry',
    title: 'Amber Telemetry',
    subtitle: 'Nine analog synth & tape-loop studies recorded straight to 1/4-inch reel.',
    category: 'Music',
    creatorName: 'Kestrel Tape Lab',
    creatorId: 'hwk1q8v4r7k2m9p3x6c5t8n2w4j7y9h3f6d8s2a4e',
    verifiedDomain: 'kestrel.audio',
    priceBch: 0.022,
    priceUsd: 8.8,
    fileSize: '348 MB',
    formatSummary: '24-bit FLAC + 320k MP3',
    fulfillment: {
      kind: 'instant',
      badgeLabel: 'Instant',
      headline: 'Automatic delivery · usually seconds',
      explanation:
        'An authenticated seller client is online now and fulfils automatically. Your decryption key unlocks seconds after the sealed offer and payment. If unclaimed, you can reclaim your BCH after 2 blocks.',
      typicalWait: '~5 seconds',
      refundAfterLabel: '2 blocks (~20 min)',
      refundTimeoutBlocks: 2,
      usesServer: true,
    },
    featured: true,
    publishedAt: '2026-11-28',
    coverVariant: 'amber-telemetry',
    description:
      'Recorded over two winter weeks in Gothenburg using a Revox B77, modular spring reverb, and field microphones placed outside a transformer yard. Delivered completely DRM-free with high-resolution sleeve notes and full stem pack.',
    contents: [
      '09 tracks in 24-bit / 48kHz FLAC',
      '09 tracks in 320 kbps MP3 (tagged)',
      '16-page digital liner notes & patch diagrams (PDF)',
      'SHA-256 manifest verified inside archive',
    ],
    previewTracks: [
      { title: '01. Cold Filament', duration: '04:18', freePreview: true },
      { title: '02. Relay Switching', duration: '03:52', freePreview: true },
      { title: '03. Amber Telemetry', duration: '06:09' },
      { title: '04. Sodium Vapor', duration: '05:14' },
      { title: '05. Quiet Busbar', duration: '04:41' },
    ],
    protocol: {
      ciphertextHash: '9f4a2e71c0b8d34e812a5c9f01e47b2a6d83c10f5e2b7a94d61c8e3a20b5f17c',
      masterKeyCommitment: '4c81e0b3a7f29d65c14e8b02f7a3d95c61e4b208d7f3a9c5e12b6408f9d3a71e',
      ipfsCid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      anchorTxId: '7b3e9f1a4c8d20e6a5f19b3c8d4e2a7f90c1b6e4d2a8f5c3e91b7d4a6c2e8f10',
      daemonEndpoint: 'https://daemon.kestrel.audio/hashwick/v1',
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'sovereign-protocols',
    title: 'Field Notes on Sovereign Protocols',
    subtitle: 'A practical handbook on peer-to-peer cryptography, local-first software, and post-quantum design.',
    category: 'Books & Zines',
    creatorName: 'Linnea Lindholm',
    creatorId: 'hwk1q3m7p2v9r5k8x4t6n1w3j8y2h5f9d7s4a6c2q',
    verifiedDomain: 'linnea.press',
    priceBch: 0.03,
    priceUsd: 12.0,
    fileSize: '14.2 MB',
    formatSummary: 'EPUB + Typeset PDF',
    fulfillment: {
      kind: 'manual',
      badgeLabel: 'Usually ~2h',
      headline: 'Manual delivery · usually within 2 hours',
      explanation:
        'This seller fulfills orders when they next open Hashwick rather than running a 24/7 server. Your payment stays safely locked in escrow—if they do not fill your order within 48 hours, 100% of your BCH returns to you automatically.',
      typicalWait: '~2 hours',
      refundAfterLabel: '48 hours',
      refundTimeoutBlocks: 288,
      usesServer: false,
    },
    publishedAt: '2026-11-24',
    coverVariant: 'sovereign-notes',
    description:
      '264 pages covering zero-knowledge contingent payments, hash-based post-quantum signatures, censorship-resistant publishing, and why most decentralized apps fail at UX. Includes all diagrams in vector SVG.',
    contents: [
      'Typeset 6×9" print-quality PDF (264 pages)',
      'Reflowable DRM-free EPUB 3',
      'Companion code snippets & protocol test vectors (.zip)',
    ],
    previewExcerpt:
      'Chapter 1 — The Myth of the Trusted Middleman:\n\nEvery marketplace eventually faces the same gravity: once a platform holds custody of payments and identity, it stops serving creators and starts taxing access. Atomic settlement flips the default. When payment and decryption key release are bound into a single on-chain state transition, the storefront becomes what it always should have been—a replaceable window, never a tollbooth.',
    protocol: {
      ciphertextHash: '2a7d91c4e8b0f35a61c9e24d7b0a5f83c6e1d940a2b7f58c3e91d4a6b0f82c5e',
      masterKeyCommitment: '8e3f6b19d4c2a705f8e1b93c6d4a207f5e8c1b94d3a6f208e7c5b194d2a6f803',
      ipfsCid: 'bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly',
      anchorTxId: '1c9e4a7f2b8d60e3a5c1f94b2d7e8a03c6f1b4d9e2a7c580f3b6d1e9a4c7f208',
      daemonEndpoint: null,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'taktik-synth',
    title: 'Taktik — Offline Step Sequencer',
    subtitle: 'Zero-telemetry desktop synthesizer and polyrhythmic sequencer built in Rust.',
    category: 'Software',
    creatorName: 'Nordic DSP',
    creatorId: 'hwk1q5x9t3n7w2j4y8h6f1d9s5a3c7e2m8p4v6r9k',
    verifiedDomain: 'nordic-dsp.dev',
    priceBch: 0.06,
    priceUsd: 24.0,
    fileSize: '62.4 MB',
    formatSummary: 'Linux / macOS / Win + Source',
    fulfillment: {
      kind: 'instant',
      badgeLabel: 'Instant',
      headline: 'Automatic delivery · usually seconds',
      explanation:
        'An authenticated seller client is online now and fulfils automatically. If the funded escrow is unclaimed, you can reclaim your BCH after 2 blocks.',
      typicalWait: '~5 seconds',
      refundAfterLabel: '2 blocks (~20 min)',
      refundTimeoutBlocks: 2,
      usesServer: true,
    },
    publishedAt: '2026-11-21',
    coverVariant: 'taktik-synth',
    description:
      'A fast, distraction-free 8-track FM + subtractive groovebox with MIDI clock sync, micro-timing, and CLAP/VST3 plugin builds. No license server, no account, no phone-home—includes full MIT-licensed Rust source tarball.',
    contents: [
      'Signed binaries for Linux (x86_64/arm64), macOS, Windows',
      'CLAP & VST3 plugin builds',
      'Full Rust source code archive + reproducible build script',
      '120 factory presets & Euclidean pattern banks',
    ],
    previewExcerpt:
      'v1.4.2 Release Notes:\n• Added per-step probability & Euclidean fill generator\n• Reduced audio thread jitter to < 0.08ms under ALSA/PipeWire\n• Deterministic build hash matches published Cargo.lock\n• Zero network sockets opened by binary (verified via seccomp profile)',
    protocol: {
      ciphertextHash: '6d1e8a4f9c2b7053e8a1d4f6c9b2075e3a8d1f4c7b902e6a5d8f1c3b7a04e92d',
      masterKeyCommitment: '3b9c5e1a7f4d2086c9e3a1b5f7d2048c6e9a1b3f5d7028c4e6a9b1f3d5072c8e',
      ipfsCid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m',
      anchorTxId: '9a2d6f8c1e4b7035a9c2f6d8e1b4073a5c8f2d6e9b1047a3c6f8d2e5b9014a7c',
      daemonEndpoint: 'https://release.nordic-dsp.dev/hashwick',
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'maritime-ais-q3',
    title: 'Global Maritime AIS Snapshot (Q3 2026)',
    subtitle: 'Cleaned, deduplicated vessel telemetry across 180 coastal receivers in Apache Parquet.',
    category: 'Datasets',
    creatorName: 'Pelagic Open Data',
    creatorId: 'hwk1q9w2j6y4h8f3d7s1a5c9e4m2p8v6r3k7x1t5n',
    verifiedDomain: 'pelagicdata.org',
    priceBch: 0.35,
    priceUsd: 140.0,
    fileSize: '1.42 GB',
    formatSummary: 'Apache Parquet + DuckDB SQL',
    fulfillment: {
      kind: 'next-block',
      badgeLabel: '~10 min',
      headline: 'Automated delivery (~10 min · next block)',
      explanation:
        'This seller runs an automated Hashwick server and waits for 1 Bitcoin Cash block confirmation (~10 min) due to the item value. Auto-refund after 24 hours if unfulfilled.',
      typicalWait: '~10 minutes',
      refundAfterLabel: '24 hours',
      refundTimeoutBlocks: 144,
      usesServer: true,
    },
    publishedAt: '2026-11-18',
    coverVariant: 'maritime-ais',
    description:
      '92 million cleaned AIS position reports covering North Atlantic, Baltic, and Pacific shipping corridors from July–September 2026. Partitioned by day and H3 spatial index for instant DuckDB querying.',
    contents: [
      '92 partitioned Parquet files (zstd compressed)',
      'Vessel registry lookup table & port geofences (GeoJSON)',
      'DuckDB starter notebook & data quality audit report',
    ],
    previewExcerpt:
      'Schema Preview (positions_2026_q3.parquet):\n• mmsi          UINT32   (hashed vessel identifier)\n• ts_utc        TIMESTAMP\n• lat / lon     DOUBLE   (WGS84, outlier-filtered)\n• sog_knots     FLOAT    (speed over ground)\n• h3_res6       UINT64   (spatial partition key)\n\nRow count: 92,418,304  |  Null coords: 0.00%',
    protocol: {
      ciphertextHash: 'e4b2c79a1f6d8035b9e2a4c7f1d8053b6e9a2c4f7d1083b5e8a2c6f9d1047b3e',
      masterKeyCommitment: '5f1a8c3e9d2b7046a1f5c8e3d9b2074a6c1f8e3d5b9027a4c6f1e8d3b5092a7c',
      ipfsCid: 'bafybeiemxf5abjwjbikoz4mc3a3dla6ual3jsgpdr4cjr3oz3evfyavhwq',
      anchorTxId: '4e8a1c6f9d2b5037e4a8c1f6d9b2053e7a4c8f1d6b9023e5a8c4f1d7b9026e3a',
      daemonEndpoint: 'https://exchange.pelagicdata.org/v1',
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'concrete-and-tape',
    title: 'Concrete & Tape — 240 Foley Loops',
    subtitle: 'Mechanical relays, subway hydraulics, brushed steel, and cassette hiss sampled at 48kHz.',
    category: 'Audio & Samples',
    creatorName: 'Sora Kurosawa',
    creatorId: 'hwk1q2h6f9d4s8a1c5e7m3p9v2r6k4x8t1n5w7j3y',
    verifiedDomain: 'sorak.sound',
    priceBch: 0.038,
    priceUsd: 15.2,
    fileSize: '812 MB',
    formatSummary: '48kHz / 24-bit WAV (CC0)',
    fulfillment: {
      kind: 'instant',
      badgeLabel: 'Instant',
      headline: 'Automatic delivery · usually seconds',
      explanation:
        'An authenticated seller client is online now and fulfils automatically. If the funded escrow is unclaimed, you can reclaim your BCH after 2 blocks.',
      typicalWait: '~5 seconds',
      refundAfterLabel: '2 blocks (~20 min)',
      refundTimeoutBlocks: 2,
      usesServer: true,
    },
    publishedAt: '2026-11-15',
    coverVariant: 'concrete-tape',
    description:
      '240 royalty-free acoustic percussion one-shots, industrial ambiences, and tempo-synced rhythmic textures captured across Osaka train depots and workshops. Cleared under CC0 for commercial music, films, and games.',
    contents: [
      '140 tempo-labeled loops (90–132 BPM, WAV)',
      '100 mechanical one-shot percussion hits',
      'SFZ & DecentSampler instrument mappings',
    ],
    previewTracks: [
      { title: 'Preview: Depot Hydraulics (118 BPM)', duration: '00:42', freePreview: true },
      { title: 'Preview: Brushed Steel Percussion Kit', duration: '00:36', freePreview: true },
    ],
    protocol: {
      ciphertextHash: 'c8f1a4d7b2e90536c8a1f4d7e2b9035c6a8f1d4e7b2095c3a6f8d1e4b7029c5a',
      masterKeyCommitment: '7d2e9b4a1c6f8035d7e2b9a4c1f6083d5e7b2a9c4f1068d3e5b7a2c9f4016d8e',
      ipfsCid: 'bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354',
      anchorTxId: '2f6c9a1d4e8b3075f2c6a9d1e4b8037f5c2a6d9e1b4087f3c5a2d6e9b1048f7c',
      daemonEndpoint: 'https://shop.sorak.sound/hw',
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'mono-grid-04',
    title: 'Mono Grid: Issue 04',
    subtitle: 'Independent brutalist typography & architecture risograph zine (digital edition + print plates).',
    category: 'Books & Zines',
    creatorName: 'Presswork Collective',
    creatorId: 'hwk1q7s3a9c1e5m8p2v4r6k9x3t7n1w5j8y2h4f6d',
    verifiedDomain: null,
    priceBch: 0.015,
    priceUsd: 6.0,
    fileSize: '46.8 MB',
    formatSummary: 'PDF + Two-Tone Riso Plates',
    fulfillment: {
      kind: 'manual',
      badgeLabel: 'Usually ~6h',
      headline: 'Manual delivery · usually within 6 hours',
      explanation:
        'This seller fulfills orders manually when they next open Hashwick (no always-on server). Your BCH stays locked in escrow and returns to you automatically if the order is not filled within 72 hours.',
      typicalWait: '~6 hours',
      refundAfterLabel: '72 hours',
      refundTimeoutBlocks: 432,
      usesServer: false,
    },
    publishedAt: '2026-11-12',
    coverVariant: 'mono-grid',
    description:
      'Issue 04 explores municipal concrete infrastructure, Swiss timetable grids, and experimental monospace typefaces. Published directly under a native post-quantum creator key with print-ready two-tone separation layers.',
    contents: [
      'Screen-optimized spreads PDF (56 pages)',
      'Print-ready 300 DPI two-color Risograph separation plates',
      'Open-source specimen font (MonoGrid-Display.otf)',
    ],
    previewExcerpt:
      'Colophon — Issue 04:\nSet in MonoGrid 9/13pt on an 8-column Swiss baseline. Every spread is designed to survive photocopying, Risograph misregistration, and long-term archival PDF viewing without proprietary font DRM.',
    protocol: {
      ciphertextHash: '1a5d8f2c7b9e4036a1d5f8c2b7e9043a6d1f5c8b2e7094a3d6f1c5b8e2079a4d',
      masterKeyCommitment: '9b4e1c7a3f6d2085b9e4c1a7f3d6028b5e9c4a1f7d3062b8e5c9a4f1d7036b2e',
      ipfsCid: 'bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
      anchorTxId: '6c1f4a8d2e9b7053c6f1a4d8e2b9075c3f6a1d4e8b2097c5f3a6d1e4b8029c7f',
      daemonEndpoint: null,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'vellum-typesetter',
    title: 'Vellum — Local Markdown Typesetter',
    subtitle: 'Turn plain Markdown into publication-grade books, zines, and technical papers offline.',
    category: 'Software',
    creatorName: 'Maren Voss',
    creatorId: 'hwk1q4e8m2p6v1r9k3x7t5n2w8j4y6h1f9d3s7a5c',
    verifiedDomain: 'vellum.tools',
    priceBch: 0.045,
    priceUsd: 18.0,
    fileSize: '28.5 MB',
    formatSummary: 'CLI + Desktop App (All OS)',
    fulfillment: {
      kind: 'instant',
      badgeLabel: 'Instant',
      headline: 'Automatic delivery · usually seconds',
      explanation:
        'An authenticated seller client is online now and fulfils automatically. If the funded escrow is unclaimed, you can reclaim your BCH after 2 blocks.',
      typicalWait: '~5 seconds',
      refundAfterLabel: '2 blocks (~20 min)',
      refundTimeoutBlocks: 2,
      usesServer: true,
    },
    publishedAt: '2026-11-08',
    coverVariant: 'vellum-type',
    description:
      'A single-binary book layout engine with optical margin alignment, automatic footnotes, and 12 hand-tuned editorial book templates. Works 100% offline with zero subscriptions.',
    contents: [
      'macOS, Linux, and Windows installers + CLI binary',
      '12 editorial book & technical paper templates',
      'Offline documentation & sample manuscript',
    ],
    previewExcerpt:
      '$ vellum build manuscript.md --template swiss-octavo -o book.pdf\n✓ Parsed 14 chapters (84,210 words)\n✓ Balanced 248 spreads with optical kerning\n✓ Wrote book.pdf (3.8 MB) in 420ms',
    protocol: {
      ciphertextHash: '8b3c6f1d9a4e2075b8c3f6d1a9e4027b5c8f3d6a1e9042b7c5f8d3a6e1094b2c',
      masterKeyCommitment: '2d7f4a9c1e6b8035d2f7a4c9e1b6083d5f2a7c4e9b1068d3f5a2c7e4b9016d8f',
      ipfsCid: 'bafybeigvgzoolc3drupxhlevdp2ugqcrbcsqfmcek2zxiw5wctk3xjpjwy',
      anchorTxId: '3a7e1c9f4b2d8065a3e7c1f9b4d2086a5e3c7f1b9d4028a6e5c3f7b1d9042a8e',
      daemonEndpoint: 'https://pay.vellum.tools/hashwick',
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
  {
    id: 'substation-nocturnes',
    title: 'Substation Nocturnes (Live at Hall 4)',
    subtitle: 'Continuous 54-minute dub-techno & cello performance captured on binaural microphones.',
    category: 'Music',
    creatorName: 'Dusk Meridian',
    creatorId: 'hwk1q6p1v5r8k2x4t9n3w7j1y5h8f2d4s9a3c6e1m',
    verifiedDomain: 'duskmeridian.band',
    priceBch: 0.025,
    priceUsd: 10.0,
    fileSize: '410 MB',
    formatSummary: '24-bit FLAC + Binaural Mix',
    fulfillment: {
      kind: 'manual',
      badgeLabel: 'Usually ~12h',
      headline: 'Manual delivery · usually within 12 hours',
      explanation:
        'This artist checks Hashwick once or twice a day to release keys rather than running a 24/7 server. Your payment stays in escrow and automatically refunds 100% if unfulfilled after 72 hours.',
      typicalWait: '~12 hours',
      refundAfterLabel: '72 hours',
      refundTimeoutBlocks: 432,
      usesServer: false,
    },
    publishedAt: '2026-11-03',
    coverVariant: 'substation-nocturnes',
    description:
      'Recorded live inside a decommissioned power substation in Leipzig. Includes both the direct desk master and the unedited binaural room recording designed for open-back headphones.',
    contents: [
      'Full 54-minute continuous set + split cue tracks (FLAC)',
      'Binaural headphone edition (24-bit / 48kHz FLAC)',
      'Photographic contact sheet from Hall 4 (PDF)',
    ],
    previewTracks: [
      { title: 'Movement I — Transformer Hum', duration: '11:24', freePreview: true },
      { title: 'Movement II — Wet Concrete', duration: '14:08' },
      { title: 'Movement III — Bow & Sub-Bass', duration: '16:40' },
      { title: 'Movement IV — Last Train', duration: '12:15' },
    ],
    protocol: {
      ciphertextHash: '5c9e2a7f1b4d8036c5e9a2f7b1d4083c6e5a9f2b7d1048c3e6a5f9b2d7014c8e',
      masterKeyCommitment: '6a1d8f3c9b5e2047a6d1f8c3b9e5024a7d6f1c8b3e9052a4d7f6c1b8e3095a2d',
      ipfsCid: 'bafybeibml5uieyxa5tufngvg7fgwbkwvlsuntwbxgtskoqynbt7wlchmfm',
      anchorTxId: '8d4b2f9a1c6e7035d8b4f2a9c1e6073d5b8f4a2c9e1067d3b5f8a4c2e9016d7b',
      daemonEndpoint: null,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  },
];
